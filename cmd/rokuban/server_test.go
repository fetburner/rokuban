// ci-extra-deps: ./cmd/rokuban

package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"
	"golang.org/x/sync/errgroup"

	"github.com/fetburner/rokuban/internal/config"
	"github.com/fetburner/rokuban/internal/db/dbtest"
	"github.com/fetburner/rokuban/internal/encode"
	"github.com/fetburner/rokuban/internal/jobq"
	riveradaptertest "github.com/fetburner/rokuban/internal/jobq/riveradapter/testutil"
	"github.com/fetburner/rokuban/internal/jobs"
	"github.com/fetburner/rokuban/internal/mediapath"
	"github.com/fetburner/rokuban/internal/objstore"
	"github.com/fetburner/rokuban/internal/role/pglocker"
	"github.com/fetburner/rokuban/internal/testexec"
	"github.com/fetburner/rokuban/internal/testutil"
)

func writeServerTestConfig(t *testing.T, content string) string {
	t.Helper()
	storeName := "test-store"
	if strings.Contains(content, "storage:") && !strings.Contains(content, "stores:") {
		policy := "  stores:\n    test-store:\n      kind: fs\n  originals:\n    - store: test-store\n  derived: test-store\n"
		content = strings.Replace(content, "storage:\n", "storage:\n"+policy, 1)
	} else {
		lines := strings.Split(content, "\n")
		for i, line := range lines {
			if strings.TrimSpace(line) != "stores:" {
				continue
			}
			for _, candidate := range lines[i+1:] {
				trimmed := strings.TrimSpace(candidate)
				if trimmed == "" || strings.HasPrefix(trimmed, "#") {
					continue
				}
				if strings.HasPrefix(trimmed, "-") {
					break
				}
				if key, _, ok := strings.Cut(trimmed, ":"); ok {
					storeName = strings.Trim(key, "\"'")
				}
				break
			}
			break
		}
	}
	dir := t.TempDir()
	path := filepath.Join(dir, "config.yml")
	if err := os.WriteFile(path, []byte(content), 0644); err != nil {
		t.Fatal(err)
	}
	for _, line := range strings.Split(content, "\n") {
		field := strings.TrimSpace(line)
		if !strings.HasPrefix(field, "media_dir:") {
			continue
		}
		mediaDir := strings.Trim(strings.TrimSpace(strings.TrimPrefix(field, "media_dir:")), "\"'")
		rel, err := filepath.Rel(os.TempDir(), mediaDir)
		if err == nil && rel != "." && rel != ".." && !strings.HasPrefix(rel, ".."+string(filepath.Separator)) {
			if err := os.MkdirAll(mediaDir, 0755); err != nil {
				t.Fatalf("creating test media directory: %v", err)
			}
			if _, err := os.Stat(filepath.Join(mediaDir, ".rokuban-store")); os.IsNotExist(err) {
				if err := mediapath.WriteStoreMarker(mediaDir, storeName); err != nil {
					t.Fatalf("writing test media store marker: %v", err)
				}
			}
		}
		break
	}
	return path
}

// mirakcs: 1 要素の config は --sites 省略でそのサイトに束縛される
// （issue #183 の受け入れ基準 1。issue #444 で `mirakc:`（単数）糖衣を廃止したため、
// 単一サイト構成も `mirakcs:` 配列 1 要素で書く）。
func TestServerSiteBinding_SingleElementMirakcsRegistry_SitesOmitted(t *testing.T) {
	path := writeServerTestConfig(t, `
db:
  host: localhost
  user: rokuban
  password: secret
  database: rokuban
mirakcs:
  - site: home
    url: http://mirakc.local:40772
storage:
  media_dir: /mnt/media
`)
	cfg, err := config.Load(path)
	if err != nil {
		t.Fatalf("Load: %v", err)
	}

	cmd := newSitesTestCmd(t)
	bound, err := resolveSiteBinding(cmd, cfg.Registry())
	if err != nil {
		t.Fatalf("resolveSiteBinding: %v", err)
	}
	if len(bound) != 1 || bound[0].Site != "home" || bound[0].URL != "http://mirakc.local:40772" {
		t.Errorf("bound = %+v, want [{home http://mirakc.local:40772}]", bound)
	}
}

// mirakcs: 2 要素 + --sites tokyo は tokyo だけに束縛される
// （issue #183 の受け入れ基準 2）。
func TestServerSiteBinding_MirakcsRegistry_BindsToNamedSite(t *testing.T) {
	path := writeServerTestConfig(t, `
db:
  host: localhost
  user: rokuban
  password: secret
  database: rokuban
mirakcs:
  - site: tokyo
    url: http://mirakc-tokyo:40772
  - site: takamatsu
    url: http://mirakc-takamatsu:40772
storage:
  media_dir: /mnt/media
`)
	cfg, err := config.Load(path)
	if err != nil {
		t.Fatalf("Load: %v", err)
	}

	cmd := newSitesTestCmd(t)
	if err := cmd.Flags().Set(siteFlagName, "tokyo"); err != nil {
		t.Fatalf("Set: %v", err)
	}
	bound, err := resolveSiteBinding(cmd, cfg.Registry())
	if err != nil {
		t.Fatalf("resolveSiteBinding: %v", err)
	}
	if len(bound) != 1 || bound[0].Site != "tokyo" || bound[0].URL != "http://mirakc-tokyo:40772" {
		t.Errorf("bound = %+v, want [{tokyo http://mirakc-tokyo:40772}]", bound)
	}
}

// mirakcs: 2 要素 + --sites 省略は起動エラーになる（issue #183 の受け入れ基準 3）。
func TestServerSiteBinding_MirakcsRegistry_UnspecifiedSitesIsError(t *testing.T) {
	path := writeServerTestConfig(t, `
db:
  host: localhost
  user: rokuban
  password: secret
  database: rokuban
mirakcs:
  - site: tokyo
    url: http://mirakc-tokyo:40772
  - site: takamatsu
    url: http://mirakc-takamatsu:40772
storage:
  media_dir: /mnt/media
`)
	cfg, err := config.Load(path)
	if err != nil {
		t.Fatalf("Load: %v", err)
	}

	cmd := newSitesTestCmd(t)
	if _, err := resolveSiteBinding(cmd, cfg.Registry()); err == nil {
		t.Fatal("expected error, got nil")
	}
}

// `mirakc:`（単数）は issue #444 で廃止した糖衣。旧キーを書いた config は struct に
// 対応するフィールドが無いため、strict パースの未知キー検出で Load 自体が
// 起動エラーにする（issue #183 の受け入れ基準 4 の後継。当時の理由は相互排他
// だったが、糖衣の廃止後は unknown field が理由になる）。
func TestServerSiteBinding_LegacyMirakcKey_LoadFails(t *testing.T) {
	path := writeServerTestConfig(t, `
db:
  host: localhost
  user: rokuban
  password: secret
  database: rokuban
mirakc:
  url: http://mirakc.local:40772
mirakcs:
  - site: tokyo
    url: http://mirakc-tokyo:40772
storage:
  media_dir: /mnt/media
`)
	if _, err := config.Load(path); err == nil {
		t.Fatal("expected error, got nil")
	}
}

// runServerCmdForTest は server サブコマンドの RunE を実際に走らせる。
//
// **単体の resolve* / validate* を直接呼ぶテストでは RunE の配線が検証できない**
// （解決した値を渡し忘れて config を直接見ていても、resolveWorkerQueues の
// 単体テストは通り続ける。CLAUDE.md「壊す場所を、実際に壊れる経路の上に置く」）。
// DB を到達不能にしてあるので、起動検査を通った場合は
// 「connecting to database」で落ちる --- どこまで進んだかがエラーの種類で分かる。
func runServerCmdForTest(t *testing.T, configPath string, args ...string) error {
	t.Helper()
	return runServerCmdWithContext(t, context.Background(), configPath, args...)
}

// runServerCmdWithContext は ctx を RunE に渡して server サブコマンドを走らせる。
// ctx を cancel するとサーバーは SIGTERM と同じ経路で畳む。
func runServerCmdWithContext(t *testing.T, ctx context.Context, configPath string, args ...string) error {
	t.Helper()
	cmd := newServerCmd()
	// 本番では root の PersistentFlags から来る（cmd/rokuban/main.go）。
	cmd.Flags().String("config", configPath, "")
	cmd.SetArgs(args)
	cmd.SetOut(io.Discard)
	cmd.SetErr(io.Discard)
	cmd.SilenceUsage = true
	cmd.SilenceErrors = true
	return cmd.ExecuteContext(ctx)
}

// 到達不能な DB（localhost:1）+ 2 サイトのレジストリ。
const serverCmdTestConfig = `
db:
  host: 127.0.0.1
  port: 1
  user: rokuban
  password: secret
  database: rokuban
mirakcs:
  - site: tokyo
    url: http://mirakc-tokyo:40772
  - site: takamatsu
    url: http://mirakc-takamatsu:40772
storage:
  media_dir: /mnt/media
`

// **--queues が RunE の配線に載っていること。** 中央（0 サイト束縛）の worker は
// site 非依存キューに絞ったときだけ起動できる（validateSiteBinding）。
// その判定が config だけを見ていると、`--queues=encode` を渡しても
// 「全キュー購読の中央 worker」と見なされて起動できない --- KEDA の
// encode ScaledJob（`--sites=`）が起動すらしないという形で現れる。
//
// 両方向を見る: --queues=encode なら DB まで到達し、--queues 無しなら
// site 束縛の検査で（DB に触る前に）落ちる。
func TestServerCmd_QueuesFlagUnblocksCentralEncodeWorker(t *testing.T) {
	path := writeServerTestConfig(t, serverCmdTestConfig)

	err := runServerCmdForTest(t, path, "--roles", "worker", "--sites=", "--queues=encode")
	if err == nil {
		t.Fatal("到達不能な DB を指しているので error を期待したが nil だった")
	}
	if !strings.Contains(err.Error(), "connecting to database") {
		t.Errorf("err = %v, want to fail at the DB (= 起動検査を通ったこと)", err)
	}

	// 反対方向: --queues 無しの中央 worker は従来どおり起動エラー。
	err = runServerCmdForTest(t, path, "--roles", "worker", "--sites=")
	if err == nil {
		t.Fatal("expected error, got nil")
	}
	if !strings.Contains(err.Error(), "--sites") {
		t.Errorf("err = %v, want the site-binding error (DB に触る前に落ちること)", err)
	}
	if strings.Contains(err.Error(), "connecting to database") {
		t.Errorf("err = %v: DB まで進んでいる（site 束縛の検査が効いていない）", err)
	}
}

func TestServerCmd_WorkerRequiresScratchDir(t *testing.T) {
	configText := strings.Replace(serverCmdTestConfig, "media_dir: /mnt/media", "media_dir: /mnt/media\n  scratch_dir: \"\"", 1)
	path := writeServerTestConfig(t, configText)

	err := runServerCmdForTest(t, path, "--roles", "worker", "--sites=", "--queues=encode")
	if err == nil || !strings.Contains(err.Error(), "storage.scratch_dir") {
		t.Fatalf("worker startup error = %v, want storage.scratch_dir validation error", err)
	}
	if strings.Contains(err.Error(), "connecting to database") {
		t.Errorf("worker startup reached the database before rejecting the empty scratch root: %v", err)
	}

	err = runServerCmdForTest(t, path, "--roles", "api", "--sites", "tokyo")
	if err == nil || !strings.Contains(err.Error(), "connecting to database") {
		t.Errorf("api startup error = %v, want to pass scratch validation and reach the database", err)
	}

	err = runServerCmdForTest(t, path, "--roles", "streamer", "--sites", "tokyo")
	if err == nil || !strings.Contains(err.Error(), "connecting to database") {
		t.Errorf("streamer startup error = %v, want to pass scratch validation and reach the database", err)
	}
}

func TestServerCmd_IngestWorkerDefersStorageProbeWithoutStoreMarker(t *testing.T) {
	mediaDir := filepath.Join(t.TempDir(), "missing-media")
	configText := strings.Replace(serverCmdTestConfig, "media_dir: /mnt/media", "media_dir: "+mediaDir, 1)
	path := writeServerTestConfig(t, configText)
	if err := os.RemoveAll(mediaDir); err != nil {
		t.Fatalf("removing test media directory: %v", err)
	}

	err := runServerCmdForTest(t, path, "--roles", "worker", "--sites", "tokyo", "--queues=ingest")
	if err == nil {
		t.Fatal("unavailable database should fail after deferring the probe")
	}
	if !strings.Contains(err.Error(), "connecting to database") {
		t.Errorf("err = %v, want the marker check to defer the probe until ingest", err)
	}
	if strings.Contains(err.Error(), "validating ingest storage") {
		t.Errorf("err = %v: probe ran before the store marker was verified", err)
	}
}

// TestServerCmd_IngestWorkerProbeSucceedsWithReadOnlyMediaRoot は、media_dir の
// root が実行ユーザーで書けず sites/ 配下だけ書ける構成（fsGroup が root にしか
// 効かない CSI ドライバ。deploy/k8s/base/media-pvc.yaml の「未解決: マウントの
// 所有権」参照）でも起動できることを固定する。probe が media_dir の root へ
// 書く実装に戻すと、この構成では実際に ingest が書く場所には触れないのに
// probe だけが root への書き込み権限を要求し、fail-fast そのものが偽陽性で
// worker を CrashLoop させる。
func TestServerCmd_IngestWorkerProbeSucceedsWithReadOnlyMediaRoot(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("POSIX permission bits only")
	}
	mediaDir := t.TempDir()
	if err := mediapath.WriteStoreMarker(mediaDir, "test-store"); err != nil {
		t.Fatalf("writing test media store marker: %v", err)
	}
	if err := os.Mkdir(filepath.Join(mediaDir, "sites"), 0o755); err != nil {
		t.Fatalf("creating sites dir: %v", err)
	}
	if err := os.Chmod(mediaDir, 0o555); err != nil {
		t.Fatalf("making media_dir root read-only: %v", err)
	}
	t.Cleanup(func() { _ = os.Chmod(mediaDir, 0o755) })
	if probe := filepath.Join(mediaDir, "root-write-probe"); os.WriteFile(probe, []byte("x"), 0o644) == nil {
		_ = os.Remove(probe)
		t.Skip("running as a user that bypasses permission bits (e.g. root)")
	}

	configText := strings.Replace(serverCmdTestConfig, "media_dir: /mnt/media", "media_dir: "+mediaDir, 1)
	path := writeServerTestConfig(t, configText)

	err := runServerCmdForTest(t, path, "--roles", "worker", "--sites", "tokyo", "--queues=ingest")
	if err == nil {
		t.Fatal("到達不能な DB を指しているので error を期待したが nil だった")
	}
	if !strings.Contains(err.Error(), "connecting to database") {
		t.Errorf("err = %v, want the ingest storage probe to succeed (root read-only, sites/ writable) and fail at the DB instead", err)
	}
}

// worker は media_assets の原本 / encoded がすべて sites/{site}/ 前置を持つことを
// DB 接続直後に検査する。移行前の行を残したまま worker を動かすと、ingest 以外の
// ファイル処理も新旧の rel_path 契約を混在させるため、最初の仕事より前に拒否する。
func TestServerCmd_WorkerRejectsBareMediaAssetRelPath(t *testing.T) {
	pool := testutil.SetupDB(t)
	recordingID := dbtest.Recording(t, pool, func(fixtureParams *dbtest.RecordingParams) {
		fixtureParams.Site = "home"
		fixtureParams.NetworkID = 1
		fixtureParams.ServiceID = 1
		fixtureParams.EventID = 1
		fixtureParams.ServiceName = "test"
		fixtureParams.Channel = "1"
		fixtureParams.Title = "old path"
		fixtureParams.ProgramStartAt = time.Date(2026, 7, 30, 0, 0, 0, 0, time.UTC)
		fixtureParams.ProgramDurationMs = 60_000
	})

	assetID := dbtest.MediaAsset(t, pool, recordingID, func(fixtureParams *dbtest.MediaAssetParams) {
		fixtureParams.RelPath = "archive/old.m2ts"
	})
	if _, err := pool.Exec(context.Background(), `UPDATE media_asset_copies SET store = 'test-store' WHERE media_asset_id = $1`, assetID); err != nil {
		t.Fatalf("assigning fixture media store: %v", err)
	}

	path := writeWorkerTestConfig(t, "http://127.0.0.1:1")
	err := runServerCmdForTest(t, path, "--roles", "worker", "--sites=", "--queues=cleanup")
	if err == nil {
		t.Fatal("worker with a bare original rel_path should fail before starting")
	}
	if !strings.Contains(err.Error(), "validating media asset rel_path namespace") ||
		!strings.Contains(err.Error(), "archive/old.m2ts") {
		t.Errorf("err = %v, want the namespace validation and offending path", err)
	}
}

// 前置違反が無い DB では、同じ検査を通過して worker が通常どおり起動できる。
func TestServerCmd_WorkerStartsWhenMediaAssetRelPathsAreSitePrefixed(t *testing.T) {
	testutil.SetupDB(t)
	path := writeWorkerTestConfig(t, "http://127.0.0.1:1")
	if _, err := runServerCmdBounded(t, 10*time.Second, path,
		"--roles", "worker", "--sites=", "--queues=cleanup", "--once", "--once-idle-timeout=100ms"); err != nil {
		t.Fatalf("worker with site-prefixed media asset rel_paths: %v", err)
	}
}

// seedCutEncodedAsset は、プロファイル cutp のカット版（世代 1）の encoded を 1 件置く。
// media_asset_cuts の行は作らない（rescue 後の状態）。
func seedCutEncodedAsset(t *testing.T, pool *pgxpool.Pool) {
	t.Helper()
	recordingID := dbtest.Recording(t, pool, func(fixtureParams *dbtest.RecordingParams) {
		fixtureParams.Site = "home"
	})

	relPath, err := encode.EncodedRelPath("sites/home/a.m2ts", "cutp", "mp4", 1, true)
	if err != nil {
		t.Fatalf("EncodedRelPath: %v", err)
	}
	profile := "cutp"
	generation := int64(1)
	assetID := dbtest.DerivedMediaAsset(t, pool, recordingID, "encoded", func(p *dbtest.DerivedMediaAssetParams) {
		p.Profile = &profile
		p.Generation = generation
	})
	dbtest.MediaAssetCopy(t, pool, assetID, func(p *dbtest.MediaAssetCopyParams) {
		p.RelPath = relPath
		p.Generation = generation
	})
}

// writeCutProfileConfig は、プロファイル cutp を持つ worker テスト用の config を書く。
// listen は空きポートにする（待ち受けを始めたかを dial で確かめるため）。ffmpeg /
// ffprobe は存在検査（LookPath）だけを通す実在の実行ファイルにする。
func writeCutProfileConfig(t *testing.T, cut bool) (path, addr string) {
	t.Helper()
	path = writeWorkerTestConfig(t, "http://127.0.0.1:1", fmt.Sprintf(`encode:
  ffmpeg: /bin/sh
  ffprobe: /bin/sh
  profiles:
    - name: cutp
      container: mp4
      video_codec: libx264
      audio_codec: aac
      cut: %t`, cut))
	addr = fmt.Sprintf("127.0.0.1:%d", freePort(t))
	content, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	replaced := strings.Replace(string(content), `listen: "127.0.0.1:0"`, fmt.Sprintf("listen: %q", addr), 1)
	if replaced == string(content) {
		t.Fatal("test setup: server.listen not found in the worker test config")
	}
	if err := os.WriteFile(path, []byte(replaced), 0o644); err != nil {
		t.Fatal(err)
	}
	return path, addr
}

// 同じ名前のまま cut を反転させた設定を、watcher・streamer・notifier・worker・api の
// 各ロールが DB に繋いだ直後に拒むことを確かめる。合う設定で起動することは、
// encode worker と api だけで確かめる。
func TestServerCmd_RejectsEncodeProfileWithChangedMeaning(t *testing.T) {
	pool := testutil.SetupDB(t)
	seedCutEncodedAsset(t, pool)

	flipped, _ := writeCutProfileConfig(t, false)
	for _, args := range [][]string{
		{"--roles", "worker", "--sites=", "--queues=encode"},
		{"--roles", "api", "--sites", "home"},
		{"--roles", "watcher", "--sites", "home"},
		{"--roles", "streamer", "--sites", "home"},
		{"--roles", "notifier"},
	} {
		// 検査を通ってしまうとどのロールも待ち続けるので、時間で畳んで
		// 「拒まなかった」として落とす。
		runCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		err := runServerCmdWithContext(t, runCtx, flipped, args...)
		cancel()
		if err == nil || !strings.Contains(err.Error(), "validating encode profile meaning") ||
			!strings.Contains(err.Error(), `"cutp"`) || !strings.Contains(err.Error(), "new name") {
			t.Errorf("%v: err = %v, want the encode profile meaning error naming cutp", args, err)
		}
	}

	kept, addr := writeCutProfileConfig(t, true)
	if _, err := runServerCmdBounded(t, 10*time.Second, kept,
		"--roles", "worker", "--sites=", "--queues=encode", "--once", "--once-idle-timeout=100ms"); err != nil {
		t.Fatalf("encode worker with a matching cut profile: %v", err)
	}

	// api は、待ち受けを始めたことを dial で確かめてから畳む。
	ctx, cancel := context.WithCancel(context.Background())
	errCh := make(chan error, 1)
	go func() { errCh <- runServerCmdWithContext(t, ctx, kept, "--roles", "api", "--sites", "home") }()
	deadline := time.Now().Add(10 * time.Second)
	for {
		conn, err := net.DialTimeout("tcp", addr, 100*time.Millisecond)
		if err == nil {
			_ = conn.Close()
			break
		}
		select {
		case err := <-errCh:
			cancel()
			t.Fatalf("api with a matching cut profile exited before listening: %v", err)
		default:
		}
		if time.Now().After(deadline) {
			cancel()
			if err := <-errCh; err != nil {
				t.Logf("api shutdown after startup timeout: %v", err)
			}
			t.Fatal("api with a matching cut profile did not start listening within 10s")
		}
		time.Sleep(50 * time.Millisecond)
	}
	cancel()
	if err := <-errCh; err != nil {
		t.Errorf("api shutdown: %v", err)
	}
}

// 転送の後で転送元が配置の削除で消えた状態（同じ世代の UUID 名の active と、転送元の
// tombstone）でも、設定を変えなければ起動し、cut を反転させると拒む。
func TestServerCmd_AcceptsCutProfileAfterTransferSourceDeleted(t *testing.T) {
	pool := testutil.SetupDB(t)
	seedCutEncodedAsset(t, pool)
	testutil.MustExec(t, pool, "deleting the transfer source", `
UPDATE media_asset_copies SET state = 'deleted', deleted_at = now() WHERE rel_path LIKE '%_cutp.g1.mp4'`)
	// 転送先は転送元とは別の置き場に作る。起動時の検査が置き場で絞った読み手を渡されると、
	// この UUID 名のコピーを見落とすので、このテストはそれを拒む。
	testutil.MustExec(t, pool, "adding the transferred copy under a UUID name in another store", `
INSERT INTO media_asset_copies (media_asset_id, store, rel_path, generation, state)
SELECT media_asset_id, 'elsewhere', 'sites/home/550e8400-e29b-41d4-a716-446655440000.mp4', generation, 'active'
FROM media_asset_copies WHERE rel_path LIKE '%_cutp.g1.mp4'`)

	flipped, _ := writeCutProfileConfig(t, false)
	runCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	err := runServerCmdWithContext(t, runCtx, flipped, "--roles", "worker", "--sites=", "--queues=encode")
	cancel()
	if err == nil || !strings.Contains(err.Error(), "validating encode profile meaning") {
		t.Errorf("worker with cut flipped after the transfer: err = %v, want the encode profile meaning error", err)
	}

	kept, _ := writeCutProfileConfig(t, true)
	if _, err := runServerCmdBounded(t, 10*time.Second, kept,
		"--roles", "worker", "--sites=", "--queues=encode", "--once", "--once-idle-timeout=100ms"); err != nil {
		t.Fatalf("encode worker with the matching cut profile after the transfer: %v", err)
	}
}

// **検査は待ち受けより前に走る。** 後ろに置くと、検査が終わるまでの間に api が
// 要求を受け付け、食い違った設定で作り直し要求の行を書ける。
//
// 検査が読む表をテスト側の tx で ACCESS EXCLUSIVE に握り、検査をその場で止める。
// 止まっていることを pg_locks で確かめてから（検査に到達していない空虚な成功を
// 防ぐ）、その間に待ち受けのポートへ繋がらないことを見る。ロックを保持したまま
// キャンセルし、context.Canceled で戻ったことを確かめてからロックを解放する。
func TestServerCmd_EncodeProfileMeaningCheckRunsBeforeListening(t *testing.T) {
	pool := testutil.SetupDB(t)
	path, addr := writeCutProfileConfig(t, true)

	bg := context.Background()
	tx, err := pool.Begin(bg)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = tx.Rollback(bg) }()
	if _, err := tx.Exec(bg, `LOCK TABLE encoded_asset_rebuild_requests IN ACCESS EXCLUSIVE MODE`); err != nil {
		t.Fatalf("locking the evidence table: %v", err)
	}

	ctx, cancel := context.WithCancel(bg)
	defer cancel()
	errCh := make(chan error, 1)
	go func() { errCh <- runServerCmdWithContext(t, ctx, path, "--roles", "api", "--sites", "home") }()

	deadline := time.Now().Add(10 * time.Second)
	for {
		var waiting int
		if err := pool.QueryRow(bg, `SELECT count(*) FROM pg_locks l JOIN pg_class c ON c.oid = l.relation
			WHERE c.relname = 'encoded_asset_rebuild_requests' AND NOT l.granted
			  AND l.database = (SELECT oid FROM pg_database WHERE datname = current_database())`).Scan(&waiting); err != nil {
			t.Fatalf("reading pg_locks: %v", err)
		}
		if waiting > 0 {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("the api never reached the encode profile meaning check")
		}
		time.Sleep(20 * time.Millisecond)
	}

	listenDeadline := time.Now().Add(time.Second)
	for time.Now().Before(listenDeadline) {
		if conn, err := net.DialTimeout("tcp", addr, 100*time.Millisecond); err == nil {
			_ = conn.Close()
			t.Fatal("the api accepted a connection while the encode profile meaning check was still running")
		}
		time.Sleep(50 * time.Millisecond)
	}

	// 検査は ctx を渡した ListEncodedMeaningEvidence のエラーを wrap して返す。
	// 戻り値を受け取るまでロックを保持し、検査の完了とキャンセルの競争を防ぐ。
	cancel()
	select {
	case err := <-errCh:
		if !errors.Is(err, context.Canceled) {
			t.Errorf("api shutdown while holding the lock = %v, want context.Canceled", err)
		}
	case <-time.After(10 * time.Second):
		t.Fatal("canceling the api did not unblock the encode profile meaning check waiting on the lock within 10s")
	}
	if err := tx.Rollback(bg); err != nil {
		t.Fatalf("releasing the lock: %v", err)
	}
}

// **--soft-stop-timeout の検査が RunE の配線に載っていること**（ロール検査が
// DB より前に効く）。
//
// `resolveSoftStopTimeout` の単体テスト（queues_test.go）は「呼べば弾く」しか
// 主張しない。**戻り値のエラーを握り潰す変異はそれでも緑になる**（実測: RunE を
// `softStopTimeout, _ := resolveSoftStopTimeout(...)` にする変異は、この
// テストを足す前は cmd/rokuban 全体が緑のままだった）。そのとき
// `--roles watcher --soft-stop-timeout 5m` は黙って無視され、drain するつもりの
// Pod が drain しない。`--queues` / `--once` が同じ形のテストを持っているのに、
// このフラグだけ持っていなかった。
func TestServerCmd_SoftStopTimeoutRequiresWorkerRoleInRunE(t *testing.T) {
	path := writeServerTestConfig(t, serverCmdTestConfig)

	err := runServerCmdForTest(t, path,
		"--roles", "watcher", "--sites", "tokyo", "--soft-stop-timeout", "5m")
	if err == nil {
		t.Fatal("expected error, got nil")
	}
	if !strings.Contains(err.Error(), softStopTimeoutFlagName) {
		t.Errorf("err = %v, want the --%s role error", err, softStopTimeoutFlagName)
	}
	if strings.Contains(err.Error(), "connecting to database") {
		t.Errorf("err = %v: DB まで進んでいる（検査が効いていない）", err)
	}

	// 反対方向: worker ロールなら検査を通り、DB まで到達する。
	// worker が ingest を購読する場合は media_dir の起動 probe も通す必要がある。
	workerConfig := strings.Replace(serverCmdTestConfig,
		"media_dir: /mnt/media", "media_dir: "+t.TempDir(), 1)
	workerPath := writeServerTestConfig(t, workerConfig)
	err = runServerCmdForTest(t, workerPath,
		"--roles", "worker", "--sites", "tokyo", "--soft-stop-timeout", "5m")
	if err == nil {
		t.Fatal("到達不能な DB を指しているので error を期待したが nil だった")
	}
	if !strings.Contains(err.Error(), "connecting to database") {
		t.Errorf("err = %v, want to fail at the DB (= 起動検査を通ったこと)", err)
	}
}

// **--once が RunE の配線に載っていること**（ロール検査が DB より前に効く）。
func TestServerCmd_OnceRejectsExtraRoles(t *testing.T) {
	path := writeServerTestConfig(t, serverCmdTestConfig)

	err := runServerCmdForTest(t, path, "--roles", "worker,api", "--sites", "tokyo", "--once")
	if err == nil {
		t.Fatal("expected error, got nil")
	}
	if !strings.Contains(err.Error(), "--once") {
		t.Errorf("err = %v, want the --once role error", err)
	}
	if strings.Contains(err.Error(), "connecting to database") {
		t.Errorf("err = %v: DB まで進んでいる（--once のロール検査が効いていない）", err)
	}
}

// writeOnceModeConfig は 1 件消化モードのテスト用 config を書く（実 DB を指す）。
//
// user / password が空のときにダミーを埋めるのは、ローカルの
// ROKUBAN_TEST_DATABASE_URL が資格情報を持たない（trust 認証）ことがある一方で
// config.DBConfig が両方を required にしているため。CI の URL は
// `postgres://rokuban:rokuban@...` なのでこの分岐は通らない。
//
// **log.format はここで上書きしない。** 運用者が実際に読むのは既定の json
// （config.example.yml / k8s の overlay がどちらも format: json）。ここで
// text に固定すると、assertOnceOutcome の契約検査が製品が出さない符号化に
// 対してしか成立しなくなる。
func writeOnceModeConfig(t *testing.T, extra ...string) string {
	t.Helper()
	// 到達不能な mirakc（127.0.0.1:1）。1 件消化モードのテストは mirakc に
	// 触らないジョブを使うか、触って失敗することを主張するかのどちらかである。
	return writeWorkerTestConfig(t, "http://127.0.0.1:1", extra...)
}

// writeWorkerTestConfig は worker ロールのテスト用 config を書く（実 DB を指す）。
// mirakcURL を差し替えられるので、mirakc に触るジョブを実際に完走させられる。
func writeWorkerTestConfig(t *testing.T, mirakcURL string, extra ...string) string {
	return writeWorkerTestConfigAtMediaDir(t, mirakcURL, t.TempDir(), extra...)
}

func writeWorkerTestConfigAtMediaDir(t *testing.T, mirakcURL, mediaDir string, extra ...string) string {
	t.Helper()
	dbCfg := testutil.DatabaseConfig(t)
	user := dbCfg.User
	if user == "" {
		user = os.Getenv("USER")
	}
	password := dbCfg.Password
	if password == "" {
		password = "unused"
	}
	return writeServerTestConfig(t, fmt.Sprintf(`
server:
  listen: "127.0.0.1:0"
  allowed_hosts: []
db:
  host: %q
  port: %d
  user: %q
  password: %q
  database: %q
  sslmode: %q
mirakcs:
  - site: home
    url: %q
storage:
  media_dir: %q
worker:
  periodic_jobs: false
%s`, dbCfg.Host, dbCfg.Port, user, password, dbCfg.Database, dbCfg.SSLMode, mirakcURL, mediaDir,
		strings.Join(extra, "\n")))
}

// newFSAndS3APIServer は、FS の原本置き場 test-store と S3 の派生物置き場 s3-derived を持つ
// 設定で api ロールの HTTP サーバーを起動する。
func newFSAndS3APIServer(t *testing.T, ctx context.Context, pool *pgxpool.Pool) *httptest.Server {
	t.Helper()
	dbCfg := testutil.DatabaseConfig(t)
	user := dbCfg.User
	if user == "" {
		user = os.Getenv("USER")
	}
	password := dbCfg.Password
	if password == "" {
		password = "unused"
	}
	configPath := writeServerTestConfig(t, fmt.Sprintf(`
server:
  listen: "127.0.0.1:0"
  allowed_hosts: []
db:
  host: %q
  port: %d
  user: %q
  password: %q
  database: %q
  sslmode: %q
mirakcs:
  - site: default
    url: http://127.0.0.1:1
storage:
  media_dir: %q
  stores:
    test-store:
      kind: fs
    s3-derived:
      kind: s3
      bucket: rokuban-derived
  originals:
    - store: test-store
  derived: s3-derived
`, dbCfg.Host, dbCfg.Port, user, password, dbCfg.Database, dbCfg.SSLMode, t.TempDir()))
	cfg, err := config.Load(configPath)
	if err != nil {
		t.Fatalf("loading API configuration: %v", err)
	}
	storagePolicy, err := cfg.Storage.BuildStorePolicy()
	if err != nil {
		t.Fatalf("building storage policy: %v", err)
	}
	var eg errgroup.Group
	server, err := buildHTTPServer(ctx, cfg, storagePolicy, []string{"api"}, nil, nil, &dbHandle{pg: pool}, &eg, true, newRiverEnqueuer(t, pool), nil)
	if err != nil {
		t.Fatalf("building API HTTP server: %v", err)
	}
	httpServer := httptest.NewServer(server.Handler)
	t.Cleanup(httpServer.Close)
	return httpServer
}

// s3Endpoint が空なら AWS の既定の宛先になる。
func newFSAndS3StreamerServer(t *testing.T, ctx context.Context, pool *pgxpool.Pool, mediaDir, s3Endpoint string) *httptest.Server {
	t.Helper()
	dbCfg := testutil.DatabaseConfig(t)
	user := dbCfg.User
	if user == "" {
		user = os.Getenv("USER")
	}
	password := dbCfg.Password
	if password == "" {
		password = "unused"
	}
	configPath := writeServerTestConfig(t, fmt.Sprintf(`
server:
  listen: "127.0.0.1:0"
  allowed_hosts: []
db:
  host: %q
  port: %d
  user: %q
  password: %q
  database: %q
  sslmode: %q
mirakcs:
  - site: default
    url: http://127.0.0.1:1
storage:
  media_dir: %q
  stores:
    test-store:
      kind: fs
    zz-s3:
      kind: s3
      endpoint: %q
      bucket: rokuban-derived
  originals:
    - store: test-store
  derived: zz-s3
`, dbCfg.Host, dbCfg.Port, user, password, dbCfg.Database, dbCfg.SSLMode, mediaDir, s3Endpoint))
	cfg, err := config.Load(configPath)
	if err != nil {
		t.Fatalf("loading streamer configuration: %v", err)
	}
	storagePolicy, err := cfg.Storage.BuildStorePolicy()
	if err != nil {
		t.Fatalf("building storage policy: %v", err)
	}
	var eg errgroup.Group
	httpServer, err := buildHTTPServer(ctx, cfg, storagePolicy, []string{"streamer"}, nil,
		map[string]string{dbtest.StoreName: mediaDir}, &dbHandle{pg: pool}, &eg, true, nil, nil)
	if err != nil {
		t.Fatalf("building streamer HTTP server: %v", err)
	}
	server := httptest.NewServer(httpServer.Handler)
	t.Cleanup(server.Close)
	return server
}

func TestServerStreamsOldDerivedCopyFromMountedFSDuringS3Switch(t *testing.T) {
	pool := testutil.SetupDB(t)
	ctx := context.Background()
	const relPath = "2026/07/recording_h264.mp4"
	content := []byte("old filesystem derived payload")
	mediaDir := t.TempDir()
	fullPath := filepath.Join(mediaDir, filepath.FromSlash(relPath))
	if err := os.MkdirAll(filepath.Dir(fullPath), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(fullPath, content, 0o644); err != nil {
		t.Fatal(err)
	}
	recordingID := dbtest.Recording(t, pool, func(p *dbtest.RecordingParams) { p.Status = "finished" })
	profile := "h264"
	dbtest.MediaAsset(t, pool, recordingID, func(p *dbtest.MediaAssetParams) {
		p.Kind, p.Profile, p.RelPath, p.SizeBytes = "encoded", &profile, relPath, int64(len(content))
	})
	server := newFSAndS3StreamerServer(t, ctx, pool, mediaDir, "")

	response, err := http.Get(fmt.Sprintf("%s/api/media/recordings/%d/file?profile=h264", server.URL, recordingID))
	if err != nil {
		t.Fatalf("GET encoded media: %v", err)
	}
	defer func() { _ = response.Body.Close() }()
	body, err := io.ReadAll(response.Body)
	if err != nil {
		t.Fatalf("reading encoded media: %v", err)
	}
	if response.StatusCode != http.StatusOK {
		t.Fatalf("GET encoded media status = %d, want 200", response.StatusCode)
	}
	if !bytes.Equal(body, content) {
		t.Fatalf("encoded media body = %q, want %q", body, content)
	}
}

// 読める置き場が重なるとき、名前順で先に来る FS（test-store）より派生物の置き場の S3 コピーを選ぶ。
// newStreamerObjectStores と NewMediaForStreamer の配線が外れると、FS のコピーを 200 で配ってしまう。
func TestServerStreamsPreferredS3CopyWhenMountedFSCopyAlsoActive(t *testing.T) {
	// 署名 URL の生成に資格情報が要る。宛先は newFakeS3Bucket の HTTP サーバーで、外へは出ない。
	t.Setenv("AWS_ACCESS_KEY_ID", "test-access-key")
	t.Setenv("AWS_SECRET_ACCESS_KEY", "test-secret-key")
	t.Setenv("AWS_REGION", "us-east-1")
	pool := testutil.SetupDB(t)
	ctx := context.Background()
	const relPath = "2026/07/overlap_h264.mp4"
	mediaDir := t.TempDir()
	fullPath := filepath.Join(mediaDir, filepath.FromSlash(relPath))
	if err := os.MkdirAll(filepath.Dir(fullPath), 0o755); err != nil {
		t.Fatal(err)
	}
	payload := []byte("mounted filesystem payload")
	if err := os.WriteFile(fullPath, payload, 0o644); err != nil {
		t.Fatal(err)
	}
	recordingID := dbtest.Recording(t, pool, func(p *dbtest.RecordingParams) { p.Status = "finished" })
	profile := "h264"
	assetID := dbtest.MediaAsset(t, pool, recordingID, func(p *dbtest.MediaAssetParams) {
		p.Kind, p.Profile, p.RelPath, p.SizeBytes = "encoded", &profile, relPath, 1
	})
	if _, err := pool.Exec(ctx, `
INSERT INTO media_asset_copies (media_asset_id, store, rel_path, generation, state)
SELECT media_asset_id, 'zz-s3', rel_path, generation, 'active' FROM media_asset_copies WHERE media_asset_id = $1`, assetID); err != nil {
		t.Fatal(err)
	}
	bucket := newFakeS3Bucket(t, "rokuban-derived", relPath, int64(len(payload)))
	server := newFSAndS3StreamerServer(t, ctx, pool, mediaDir, bucket.URL)

	client := &http.Client{CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	response, err := client.Get(fmt.Sprintf("%s/api/media/recordings/%d/file?profile=h264", server.URL, recordingID))
	if err != nil {
		t.Fatalf("GET encoded media: %v", err)
	}
	defer func() { _ = response.Body.Close() }()
	if response.StatusCode != http.StatusFound {
		t.Fatalf("GET encoded media status = %d, want 302 to the S3 copy (the FS copy sorts first but must not be chosen)", response.StatusCode)
	}
	location, err := url.Parse(response.Header.Get("Location"))
	if err != nil {
		t.Fatalf("parsing Location %q: %v", response.Header.Get("Location"), err)
	}
	bucketURL, err := url.Parse(bucket.URL)
	if err != nil {
		t.Fatal(err)
	}
	if location.Host != bucketURL.Host || location.Path != "/rokuban-derived/"+relPath {
		t.Fatalf("Location = %q, want a presigned URL for bucket rokuban-derived key %s on %s", location, relPath, bucketURL.Host)
	}
}

// newFakeS3Bucket は bucket/key の HEAD だけに答える。署名 URL の生成の前に streamer が HEAD するため。
func newFakeS3Bucket(t *testing.T, bucket, key string, size int64) *httptest.Server {
	t.Helper()
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method == http.MethodHead && r.URL.Path == "/"+bucket+"/"+key {
			w.Header().Set("Content-Length", fmt.Sprint(size))
			w.WriteHeader(http.StatusOK)
			return
		}
		http.NotFound(w, r)
	}))
	t.Cleanup(server.Close)
	return server
}

func TestNewStreamerObjectStoresIncludesMountedFSAndAllS3(t *testing.T) {
	storage := config.StorageConfig{Stores: map[string]config.StoreConfig{
		"mounted-fs":   {Kind: "fs"},
		"unmounted-fs": {Kind: "fs"},
		"old-s3":       {Kind: "s3", Bucket: "old-derived"},
		"new-s3":       {Kind: "s3", Bucket: "new-derived"},
		"proxy-s3":     {Kind: "s3", Bucket: "proxy-derived", Delivery: "proxy"},
	}}
	objects, err := newStreamerObjectStores(context.Background(), storage, map[string]string{"mounted-fs": t.TempDir()})
	if err != nil {
		t.Fatalf("newStreamerObjectStores: %v", err)
	}
	if len(objects) != 4 {
		t.Fatalf("object store count = %d, want mounted FS plus three S3 stores", len(objects))
	}
	if _, ok := objects["mounted-fs"].(objstore.Local); !ok {
		t.Fatalf("mounted FS store has type %T, want objstore.Local", objects["mounted-fs"])
	}
	for _, name := range []string{"old-s3", "new-s3"} {
		if _, ok := objects[name].(objstore.SignedURL); !ok {
			t.Fatalf("S3 store %q has type %T, want objstore.SignedURL", name, objects[name])
		}
	}
	if _, ok := objects["proxy-s3"].(objstore.RangeReader); !ok {
		t.Fatalf("proxy S3 store type %T does not expose RangeReader", objects["proxy-s3"])
	}
	if _, ok := objects["proxy-s3"].(objstore.SignedURL); ok {
		t.Fatalf("proxy S3 store type %T exposes SignedURL", objects["proxy-s3"])
	}
	if _, ok := objects["unmounted-fs"]; ok {
		t.Fatal("unmounted FS store was registered for streamer")
	}
}

func TestCryptObjectStoreWiringKeepsCredentialsOutOfPolicyAndLogs(t *testing.T) {
	const password, salt = "test private password value", "test private salt value"
	const name = "encrypted-s3"
	ctx := t.Context()
	storage := config.StorageConfig{
		Stores:  map[string]config.StoreConfig{name: {Kind: "s3", Bucket: "encrypted", Crypt: true}},
		Derived: name,
	}
	var logs bytes.Buffer
	previous := slog.Default()
	slog.SetDefault(slog.New(slog.NewTextHandler(&logs, nil)))
	t.Cleanup(func() { slog.SetDefault(previous) })

	t.Setenv("ROKUBAN_CRYPT_ENCRYPTED_S3_PASSWORD", password)
	t.Setenv("ROKUBAN_CRYPT_ENCRYPTED_S3_SALT", "")
	_, missingSalt := newDerivedObjects(ctx, storage, nil)
	if missingSalt == nil || !strings.Contains(missingSalt.Error(), "ROKUBAN_CRYPT_ENCRYPTED_S3_SALT") {
		t.Fatalf("newDerivedObjects without salt = %v", missingSalt)
	}
	t.Setenv("ROKUBAN_CRYPT_ENCRYPTED_S3_SALT", salt)
	base, err := storage.PolicyFingerprint()
	if err != nil {
		t.Fatal(err)
	}
	writer, err := newDerivedObjects(ctx, storage, nil)
	if err != nil {
		t.Fatal(err)
	}
	t.Setenv("ROKUBAN_CRYPT_ENCRYPTED_S3_PASSWORD", "another private password value")
	t.Setenv("ROKUBAN_CRYPT_ENCRYPTED_S3_SALT", "another private salt value")
	readers, err := newStreamerObjectStores(ctx, storage, nil)
	if err != nil {
		t.Fatal(err)
	}
	after, err := storage.PolicyFingerprint()
	if err != nil || after != base {
		t.Fatalf("changing secret values changed the policy fingerprint: %v", err)
	}
	for _, objects := range []objstore.Store{writer, readers[name]} {
		if _, ok := objects.(objstore.Resumable); !ok {
			t.Fatalf("%T lacks Resumable", objects)
		}
		if _, ok := objects.(objstore.Reader); !ok {
			t.Fatalf("%T lacks Reader", objects)
		}
		if _, ok := objects.(objstore.RangeReader); !ok {
			t.Fatalf("%T lacks RangeReader", objects)
		}
		if _, ok := objects.(objstore.SignedURL); ok {
			t.Fatalf("%T provides SignedURL", objects)
		}
		if _, ok := objects.(objstore.Local); ok {
			t.Fatalf("%T provides Local", objects)
		}
	}
	for _, secret := range []string{password, salt, "another private password value", "another private salt value"} {
		if strings.Contains(logs.String(), secret) || strings.Contains(missingSalt.Error(), secret) {
			t.Fatal("crypt credential appeared in a log or error")
		}
	}
}

// TestNewObjectStoreRejectsUnsupportedKind は、newObjectStore が未対応の置き場種類にエラーを返すことを確かめる。
func TestNewObjectStoreRejectsUnsupportedKind(t *testing.T) {
	_, err := newObjectStore(context.Background(), "remote", config.StoreConfig{Kind: "gcs"}, "", false)
	if err == nil || err.Error() != `creating object store "remote": unsupported kind "gcs"` {
		t.Fatalf("newObjectStore() error = %v, want %q", err, `creating object store "remote": unsupported kind "gcs"`)
	}
}

func TestServerRecordingQueryShowsS3EncodedCopyAfterOriginalRemoval(t *testing.T) {
	pool := testutil.SetupDB(t)
	ctx := context.Background()
	recordingID := dbtest.Recording(t, pool)
	originalID := dbtest.MediaAsset(t, pool, recordingID, func(p *dbtest.MediaAssetParams) {
		p.RelPath = "server-s3-query/original.ts"
	})
	if _, err := pool.Exec(ctx, `UPDATE media_asset_copies SET state = 'deleted', deleted_at = now() WHERE media_asset_id = $1 AND store = $2`, originalID, dbtest.StoreName); err != nil {
		t.Fatalf("removing the original copy: %v", err)
	}
	profile := "h264"
	encodedID := dbtest.MediaAsset(t, pool, recordingID, func(p *dbtest.MediaAssetParams) {
		p.Kind = "encoded"
		p.Profile = &profile
		p.RelPath = "server-s3-query/encoded.mp4"
	})
	if _, err := pool.Exec(ctx, `UPDATE media_asset_copies SET store = 's3-derived' WHERE media_asset_id = $1 AND store = $2`, encodedID, dbtest.StoreName); err != nil {
		t.Fatalf("placing encoded copy in S3 derived store: %v", err)
	}

	httpServer := newFSAndS3APIServer(t, ctx, pool)

	response, err := http.Get(fmt.Sprintf("%s/api/recordings/%d", httpServer.URL, recordingID))
	if err != nil {
		t.Fatalf("GET recording detail: %v", err)
	}
	defer func() { _ = response.Body.Close() }()
	if response.StatusCode != http.StatusOK {
		t.Fatalf("GET recording detail status = %d, want 200", response.StatusCode)
	}
	var got struct {
		EncodedAssets []struct {
			Profile string `json:"profile"`
		} `json:"encodedAssets"`
	}
	if err := json.NewDecoder(response.Body).Decode(&got); err != nil {
		t.Fatalf("decoding recording detail: %v", err)
	}
	if len(got.EncodedAssets) != 1 || got.EncodedAssets[0].Profile != profile {
		t.Fatalf("recording encoded assets = %+v, want S3 profile %q after original removal", got.EncodedAssets, profile)
	}
}

// TestServerStoreBreakerResumeAcceptsS3Store は、FS と S3 の置き場を持つ設定で S3 置き場の
// delete_reconcile を /api/stores/{store}/breakers/{name}/resume で再開できることを確かめる。
// RouterConfig.StorageStoreNames に FS の置き場名だけを渡すと、この呼び出しは 400 になる。
func TestServerStoreBreakerResumeAcceptsS3Store(t *testing.T) {
	pool := testutil.SetupDB(t)
	ctx := context.Background()
	if _, err := pool.Exec(ctx, `INSERT INTO circuit_breakers (scope, name, pending, threshold, detail) VALUES ('s3-derived', 'delete_reconcile', 10, 20, '{}'::jsonb)`); err != nil {
		t.Fatalf("inserting tripped breaker: %v", err)
	}
	httpServer := newFSAndS3APIServer(t, ctx, pool)

	response, err := http.Post(httpServer.URL+"/api/stores/s3-derived/breakers/delete_reconcile/resume", "application/json", nil)
	if err != nil {
		t.Fatalf("POST resume: %v", err)
	}
	defer func() { _ = response.Body.Close() }()
	if response.StatusCode != http.StatusNoContent {
		t.Fatalf("resume status = %d, want 204", response.StatusCode)
	}
	var n int
	if err := pool.QueryRow(ctx, `SELECT count(*) FROM circuit_breakers WHERE scope = 's3-derived' AND name = 'delete_reconcile'`).Scan(&n); err != nil {
		t.Fatal(err)
	}
	if n != 0 {
		t.Errorf("tripped row still exists after resume: count = %d", n)
	}
}

// S3 に繋がらず資格情報も無くても、worker は起動する。S3 を使うジョブは、ジョブが実行されたときに失敗する。
// 起動時に S3 へ接続すると、ここでプロセスが落ちる。
func TestServerCmd_WorkerStartsWithUnreachableS3AndNoCredentials(t *testing.T) {
	pool := testutil.SetupDB(t)
	_ = pool
	t.Setenv("AWS_ACCESS_KEY_ID", "")
	t.Setenv("AWS_SECRET_ACCESS_KEY", "")
	t.Setenv("AWS_SESSION_TOKEN", "")
	t.Setenv("AWS_EC2_METADATA_DISABLED", "true")
	dbCfg := testutil.DatabaseConfig(t)
	user := dbCfg.User
	if user == "" {
		user = os.Getenv("USER")
	}
	password := dbCfg.Password
	if password == "" {
		password = "unused"
	}
	path := writeServerTestConfig(t, fmt.Sprintf(`
server:
  listen: "127.0.0.1:0"
  allowed_hosts: []
db:
  host: %q
  port: %d
  user: %q
  password: %q
  database: %q
  sslmode: %q
mirakcs:
  - site: home
    url: http://127.0.0.1:1
storage:
  media_dir: %q
  stores:
    test-store:
      kind: fs
    s3-derived:
      kind: s3
      endpoint: http://127.0.0.1:1
      bucket: rokuban-derived
  originals:
    - store: test-store
  derived: s3-derived
worker:
  periodic_jobs: false
`, dbCfg.Host, dbCfg.Port, user, password, dbCfg.Database, dbCfg.SSLMode, t.TempDir()))
	if _, err := runServerCmdBounded(t, 30*time.Second, path,
		"--roles", "worker", "--sites=", "--queues=encode", "--once", "--once-idle-timeout=2s"); err != nil {
		t.Fatalf("worker with an unreachable S3 store and no credentials: %v", err)
	}
}

// syncBuffer は複数 goroutine から書かれるログを集める。サーバーは
// runServerCmdBounded の中で別 goroutine が動かすので、素の bytes.Buffer だと
// -race が拾う。
type syncBuffer struct {
	mu  sync.Mutex
	buf bytes.Buffer
}

func (b *syncBuffer) Write(p []byte) (int, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.buf.Write(p)
}

func (b *syncBuffer) String() string {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.buf.String()
}

// captureServerLogs は os.Stderr を差し替えてサーバーのログを集める（loadConfig
// が config の log.* から slog.SetDefault するので、先回りで SetDefault しても
// runServer 側に上書きされてしまう。cmd/rokuban/stderr_capture_test.go 参照）。
//
// **outcome のラベルは docs / e2e README / runbook が名指ししている契約**
// （outcome 属性が `idle_timeout` / `job_done` / `job_unhandled` になることを
// 運用側が読み分ける）。ラベルを見ないと、「終了した」だけを見るテストは
// **でっち上げの理由で終了した**場合も緑になる --- 実際に `unsubscribe` の
// 呼び出し位置を 1 行ずらす変異では、3 本のうち 2 本が緑のまま
// `outcome=job_unhandled` を出していた。
func captureServerLogs(t *testing.T) func() string {
	t.Helper()
	return captureStderr(t, &syncBuffer{})
}

// assertOnceOutcome は 1 件消化モードの終了理由がログに出ていることを見る。
// logs は captureServerLogs が返す読み出し関数（drain してから読む。
// stderr_capture_test.go 参照）。
//
// **json（既定の log.format）の書式で見る。** writeOnceModeConfig / captureServerLogs
// の doc コメント参照 --- 運用者が実際に読む形式に対して契約を検査する。
func assertOnceOutcome(t *testing.T, logs func() string, want string) {
	t.Helper()
	if got := logs(); !strings.Contains(got, `"outcome":"`+want+`"`) {
		t.Errorf("ログに \"outcome\":\"%s\" が無い。ログ:\n%s", want, got)
	}
}

// runServerCmdBounded は server の RunE を走らせ、**有限時間で戻ること**まで見る。
//
// 1 件消化モードの主張はまさに「プロセスが終わる」ことなので、戻らない変異は
// go test 全体のタイムアウト（panic ダンプ）ではなく、このテストの失敗として
// 報告する。
func runServerCmdBounded(t *testing.T, limit time.Duration, configPath string, args ...string) (time.Duration, error) {
	t.Helper()
	// **打ち切るときはサーバーを畳んでから返る。** goroutine を残すと、
	// River クライアントが cleanup キューを購読したまま生き続け、後続のテストが
	// 入れたジョブを掴んだり testutil.SetupDB の TRUNCATE と競合したりして、
	// 1 件の失敗が連鎖して元の原因を隠す。
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	errCh := make(chan error, 1)
	start := time.Now()
	go func() { errCh <- runServerCmdWithContext(t, ctx, configPath, args...) }()
	select {
	case err := <-errCh:
		return time.Since(start), err
	case <-time.After(limit):
		cancel()
		select {
		case err := <-errCh:
			if err != nil {
				t.Logf("server returned after timeout cancellation: %v", err)
			}
		case <-time.After(30 * time.Second):
			t.Error("cancel してもサーバーが畳まれない（River クライアントが残る）")
		}
		t.Fatalf("server が %s 以内に終了しない（--once の Job が終わらない形）", limit)
		return 0, nil
	}
}

// **1 件消化モードのプロセスが実際に終了すること。** 判定 2.2 / 2.4 が要求する
// 「0 → 1 → 0」の 0 に戻る側そのもので、これが無いと KEDA が起こした Job は
// succeeded に到達しない。
//
// 実 DB を使って RunE を丸ごと走らせるのが要点 --- adapter の gate の単体テストは
// gate の論理しか見ておらず、**gate を River に登録して待つ配線**（server.go の
// RunOnce 呼び出し）を検証できない。
//
// 両方向を見る:
//   - 空キュー: --once-idle-timeout で終了する
//   - 1 件入っている: そのジョブを消化して終了し、ジョブが completed になる
func TestServerCmd_OnceModeTerminates(t *testing.T) {
	pool := testutil.SetupDB(t)
	ctx := context.Background()
	path := writeOnceModeConfig(t)

	onceArgs := []string{"--roles", "worker", "--sites=", "--queues=original", "--once"}

	t.Run("空キューなら idle timeout で終了する", func(t *testing.T) {
		const idle = 2 * time.Second
		logs := captureServerLogs(t)
		args := append(append([]string{}, onceArgs...), "--once-idle-timeout="+idle.String())
		elapsed, err := runServerCmdBounded(t, 30*time.Second, path, args...)
		if err != nil {
			t.Fatalf("server --once: %v", err)
		}
		assertOnceOutcome(t, logs, "idle_timeout")
		// **待った時間も見る。** 「戻った」だけを見ると、idle timeout を
		// 無視して即終了する変異（掴む前に畳む = ジョブを取りこぼす形）でも通る。
		if elapsed < idle {
			t.Errorf("elapsed = %s, want >= %s（指定した idle timeout を待っていない）", elapsed, idle)
		}
	})

	t.Run("1 件あれば消化して終了する", func(t *testing.T) {
		var out bytes.Buffer
		if err := runEnqueue(ctx, newRiverEnqueuer(t, pool), "delete-reconcile", dbtest.StoreName, &out); err != nil {
			t.Fatalf("runEnqueue: %v", err)
		}

		// **idle timeout を長く取る。** 短いと「消化して終わった」と
		// 「掴めないまま時間切れで終わった」が区別できず、空虚な成功になる。
		logs := captureServerLogs(t)
		args := append(append([]string{}, onceArgs...), "--once-idle-timeout=60s")
		if _, err := runServerCmdBounded(t, 30*time.Second, path, args...); err != nil {
			t.Fatalf("server --once: %v", err)
		}
		assertOnceOutcome(t, logs, "job_done")

		job := riveradaptertest.MustSingleRiverJobOfKind(t, ctx, pool, "delete_reconcile")
		if job.State != "completed" {
			t.Errorf("delete_reconcile state = %q, want %q（消化せずに終わっている）", job.State, "completed")
		}
	})
}

type e2eProbeArgs struct{}

func (e2eProbeArgs) Kind() string { return "e2e_probe" }
func (e2eProbeArgs) Spec() jobq.Spec {
	return jobq.Spec{
		Queue: "cleanup",
		Timeout: func(jobq.Args) time.Duration {
			return time.Minute
		},
		MaxAttempts: 25,
	}
}

// TestServerCmd_OnceModeExitsOnUnhandledJobKind は**未登録 kind のジョブを
// 掴んでも Job が終わること**を確認する。River の executor は登録されていない
// kind を WorkUnit == nil で早期 return し、その時点では WorkerMiddleware の
// チェーンをまだ組み立てていない（River adapter の subscribeOnceEvents）。
// middleware だけを見ていると、Job は「1 件も claim していない」と誤認したまま
// idleTimeout の間そのキューを掴み続け、試行回数を潰す。
//
// 版ずれ（新しいイメージの CronJob / api が、古い worker の知らない kind を
// 投入する）で起きうるほか、**受け入れ判定ハーネスの `insert_probe_job` が
// 使う `e2e_probe` も未登録 kind** である（deploy/k8s/e2e/lib/kube.sh）。
//
// 判定は 2 つ。**どちらも「戻った」だけでは足りない** --- 壊れていても
// idleTimeout 後には戻る。(a) idleTimeout（60s）より十分短い時間で戻ること
// （runServerCmdBounded の limit 20s がこれを担う）、(b) 試行を 1 回しか
// 潰していないこと（壊れていると窓の中で何度も掴み直す）。
func TestServerCmd_OnceModeExitsOnUnhandledJobKind(t *testing.T) {
	pool := testutil.SetupDB(t)
	ctx := context.Background()
	path := writeOnceModeConfig(t)

	// 製品の投入経路には無い kind だが、insert-only enqueuer の jobq API で入れる。
	// **max_attempts はハーネスの 1 ではなく 25 にする** ---
	// 1 だと最初の失敗で discarded になり、壊れた実装でも掴み直せないので
	// 下の attempt の主張が何も検出しなくなる。
	enqueuer := newRiverEnqueuer(t, pool)
	if _, err := enqueuer.Enqueue(ctx, e2eProbeArgs{}); err != nil {
		t.Fatalf("inserting unhandled-kind job: %v", err)
	}

	// **idleTimeout（60s）より短い limit（20s）で打ち切ることが判定 (a) 本体。**
	// これを超えると runServerCmdBounded が Fatalf で落ちるので、ここに
	// elapsed の比較を足しても到達しない（何も主張しない 3 行になる）。
	logs := captureServerLogs(t)
	_, err := runServerCmdBounded(t, 20*time.Second, path,
		"--roles", "worker", "--sites=", "--queues=cleanup", "--once", "--once-idle-timeout=60s")
	if err != nil {
		t.Fatalf("server --once: %v", err)
	}
	assertOnceOutcome(t, logs, "job_unhandled")

	job := riveradaptertest.MustSingleRiverJobOfKind(t, ctx, pool, "e2e_probe")
	if job.Attempt != 1 {
		t.Errorf("attempt = %d, want 1（同じ Job が掴み直して試行回数を潰している。state=%s）", job.Attempt, job.State)
	}
}

func TestServerBinaryAllProcessesAPIAndCLIEnqueues(t *testing.T) {
	pool := testutil.SetupDB(t)
	dbCfg := testutil.DatabaseConfig(t)
	user := dbCfg.User
	if user == "" {
		user = os.Getenv("USER")
	}
	password := dbCfg.Password
	if password == "" {
		password = "unused"
	}

	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("reserving server port: %v", err)
	}
	port := listener.Addr().(*net.TCPAddr).Port
	if err := listener.Close(); err != nil {
		t.Fatalf("releasing server port: %v", err)
	}

	mediaDir := t.TempDir()
	scratchDir := t.TempDir()
	configPath := writeServerTestConfig(t, fmt.Sprintf(`
server:
  listen: "127.0.0.1:%d"
  allowed_hosts: ["127.0.0.1"]
db:
  host: %q
  port: %d
  user: %q
  password: %q
  database: %q
  sslmode: %q
mirakcs:
  - site: home
    url: http://127.0.0.1:1
  - site: other
    url: http://127.0.0.1:1
storage:
  media_dir: %q
  scratch_dir: %q
worker:
  queues: [ruler]
  periodic_jobs: false
`, port, dbCfg.Host, dbCfg.Port, user, password, dbCfg.Database, dbCfg.SSLMode, mediaDir, scratchDir))

	workDir, err := os.Getwd()
	if err != nil {
		t.Fatalf("getting package directory: %v", err)
	}
	binaryPath := filepath.Join(t.TempDir(), "rokuban")
	build := exec.Command("go", "build", "-o", binaryPath, ".")
	build.Dir = workDir
	if output, err := build.CombinedOutput(); err != nil {
		t.Fatalf("building rokuban binary: %v\n%s", err, output)
	}

	logPath := filepath.Join(t.TempDir(), "server.log")
	logFile, err := os.Create(logPath)
	if err != nil {
		t.Fatalf("creating server log: %v", err)
	}
	server := exec.Command(binaryPath, "--config", configPath, "server", "--all", "--sites", "home,other")
	server.Stdout, server.Stderr = logFile, logFile
	if err := server.Start(); err != nil {
		_ = logFile.Close()
		t.Fatalf("starting rokuban server --all: %v", err)
	}
	serverDone := make(chan error, 1)
	go func() { serverDone <- server.Wait() }()
	readServerLog := func() string {
		_ = logFile.Sync()
		contents, _ := os.ReadFile(logPath)
		return string(contents)
	}
	serverExited := false
	t.Cleanup(func() {
		if !serverExited {
			_ = server.Process.Signal(os.Interrupt)
			select {
			case err := <-serverDone:
				if err != nil {
					t.Logf("server exited during cleanup with %v", err)
				}
			case <-time.After(15 * time.Second):
				_ = server.Process.Kill()
				if err := <-serverDone; err != nil {
					t.Logf("server exited after kill with %v", err)
				}
				t.Errorf("rokuban server did not stop after interrupt")
			}
		}
		_ = logFile.Close()
	})

	baseURL := fmt.Sprintf("http://127.0.0.1:%d", port)
	client := &http.Client{Timeout: time.Second}
	readyBy := time.Now().Add(15 * time.Second)
	ready := false
	for time.Now().Before(readyBy) {
		select {
		case err := <-serverDone:
			serverExited = true
			t.Fatalf("rokuban server exited before HTTP readiness: %v\n%s", err, readServerLog())
		default:
		}
		resp, err := client.Get(baseURL + "/api/rules")
		if err == nil {
			_ = resp.Body.Close()
			if resp.StatusCode == http.StatusOK {
				ready = true
				break
			}
		}
		time.Sleep(50 * time.Millisecond)
	}
	if !ready {
		t.Fatalf("rokuban server did not become ready\n%s", readServerLog())
	}
	assertReadyzOK(t, client, baseURL, readServerLog)

	request, err := http.NewRequest(http.MethodPost, baseURL+"/api/rules", strings.NewReader(`{"name":"api-enqueue","sites":["home"]}`))
	if err != nil {
		t.Fatalf("creating API enqueue request: %v", err)
	}
	request.Header.Set("Content-Type", "application/json")
	response, err := client.Do(request)
	if err != nil {
		t.Fatalf("POST /api/rules: %v\n%s", err, readServerLog())
	}
	responseBody, readErr := io.ReadAll(response.Body)
	_ = response.Body.Close()
	if readErr != nil {
		t.Fatalf("reading API response: %v", readErr)
	}
	if response.StatusCode != http.StatusCreated {
		t.Fatalf("POST /api/rules status = %d, want %d: %s", response.StatusCode, http.StatusCreated, responseBody)
	}

	cliCtx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	cli := exec.CommandContext(cliCtx, binaryPath, "--config", configPath, "enqueue", "ruler-pass", "--site", "other")
	if output, err := cli.CombinedOutput(); err != nil {
		t.Fatalf("rokuban enqueue ruler-pass --site other: %v\n%s", err, output)
	}

	waitForCompletedRulerPassJobs(t, pool, []string{"home", "other"}, readServerLog)
}

// TestServerRuleHintEnqueue_RoleIndependent は api の有無に関わらず、POST /api/rules が
// commit 後に ruler_pass を積むことを実際の runServer 経路で確認する。worker は cleanup
// だけを購読させ、投入した ruler_pass が先に消化されるのを防ぐ。
//
// 壊し方: buildHTTPServer で routerCfg.Enqueuer の代入を api ロールの分岐へ戻す。
// api を含まない各行では 201 の後に ruler_pass が見つからず、以下のアサーションが失敗する。
// 2 つ目: runServer で insert-only を作る条件を main の形（api・notifier・worker の無い watcher）に戻すと、streamer 行で ruler_pass が見つからず失敗する。
func TestServerRuleHintEnqueue_RoleIndependent(t *testing.T) {
	for _, role := range []struct {
		name      string
		extraArgs []string
	}{
		{name: "api"},
		{name: "notifier"},
		{name: "worker", extraArgs: []string{"--sites=default", "--queues=cleanup"}},
		{name: "streamer"},
	} {
		t.Run(role.name, func(t *testing.T) {
			pool := testutil.SetupDB(t)
			base := startTestServerWithPool(t, role.name, "worker:\n  periodic_jobs: false\n", pool, role.extraArgs...)

			request, err := http.NewRequest(http.MethodPost, base+"/api/rules", strings.NewReader(`{"name":"role-hint","sites":["default"]}`))
			if err != nil {
				t.Fatalf("creating POST /api/rules request: %v", err)
			}
			request.Header.Set("Content-Type", "application/json")
			client := &http.Client{Timeout: time.Second}
			response, err := client.Do(request)
			if err != nil {
				t.Fatalf("POST /api/rules (roles=%s): %v", role.name, err)
			}
			_ = response.Body.Close()
			if response.StatusCode != http.StatusCreated {
				t.Fatalf("POST /api/rules (roles=%s) status = %d, want 201", role.name, response.StatusCode)
			}

			row := riveradaptertest.MustSingleRiverJobOfKind(t, context.Background(), pool, jobs.RulerPassArgs{}.Kind())
			args := riveradaptertest.MustDecodeRiverJobArgs[jobs.RulerPassArgs](t, row)
			if args.Site != "default" {
				t.Errorf("ruler_pass site (roles=%s) = %q, want default", role.name, args.Site)
			}
			if string(row.State) != "available" {
				t.Errorf("ruler_pass state (roles=%s) = %q, want available", role.name, row.State)
			}
		})
	}
}

func assertReadyzOK(t *testing.T, client *http.Client, baseURL string, readServerLog func() string) {
	t.Helper()
	response, err := client.Get(baseURL + "/readyz")
	if err != nil {
		t.Fatalf("GET /readyz: %v\n%s", err, readServerLog())
	}
	_ = response.Body.Close()
	if response.StatusCode != http.StatusOK {
		t.Fatalf("GET /readyz status = %d, want %d", response.StatusCode, http.StatusOK)
	}
}

func waitForCompletedRulerPassJobs(t *testing.T, pool *pgxpool.Pool, wantSites []string, readServerLog func() string) {
	t.Helper()
	ctx := context.Background()
	deadline := time.Now().Add(15 * time.Second)
	var got map[string]string
	for time.Now().Before(deadline) {
		got = make(map[string]string)
		for _, row := range riveradaptertest.MustListRiverJobsOfKind(t, ctx, pool, jobs.RulerPassArgs{}.Kind()) {
			args := riveradaptertest.MustDecodeRiverJobArgs[jobs.RulerPassArgs](t, row)
			got[args.Site] = string(row.State)
		}
		complete := true
		for _, site := range wantSites {
			if got[site] != "completed" {
				complete = false
				break
			}
		}
		if complete {
			if len(got) != len(wantSites) {
				t.Fatalf("completed ruler_pass sites = %v, want exactly %v", got, wantSites)
			}
			return
		}
		time.Sleep(50 * time.Millisecond)
	}
	t.Fatalf("ruler_pass jobs did not complete for sites %v (states %v)\n%s", wantSites, got, readServerLog())
}

// **ffmpeg/ffprobe の存在検査が `--queues` に従うこと。** 検査が config の
// `worker.queues` を見ていると、argv だけで絞った Pod（k8s の ScaledJob が
// まさにこの形）に対して常に ffmpeg を要求し、**公式イメージ（ffmpeg 非同梱）の
// worker が起動できなくなる**（`RequiresEncodeTools([])` は true）。
//
// 両方向を見る: `--queues=cleanup` は検査を通り、`--queues=encode` は落ちる。
func TestServerCmd_EncodeToolCheckFollowsQueuesFlag(t *testing.T) {
	testutil.SetupDB(t)
	path := writeOnceModeConfig(t, `encode:
  ffmpeg: /nonexistent/rokuban-test-ffmpeg
  ffprobe: /nonexistent/rokuban-test-ffprobe`)

	if _, err := runServerCmdBounded(t, 30*time.Second, path,
		"--roles", "worker", "--sites=", "--queues=cleanup", "--once", "--once-idle-timeout=1s"); err != nil {
		t.Fatalf("--queues=cleanup は ffmpeg を要求しないこと: %v", err)
	}

	_, err := runServerCmdBounded(t, 30*time.Second, path,
		"--roles", "worker", "--sites=", "--queues=encode", "--once", "--once-idle-timeout=1s")
	if err == nil {
		t.Fatal("--queues=encode は ffmpeg の不在で落ちること: error を期待したが nil だった")
	}
	if !strings.Contains(err.Error(), "encode.ffmpeg") {
		t.Errorf("err = %v, want the ffmpeg tool error", err)
	}
}

// TestServerCmd_FFmpegDecoderCheckFailsStartup は、libaribcaption / mpeg2video を持たない
// ffmpeg を指定したとき、3 つの起動経路（encode の字幕プロファイル、ライブ字幕、録画 HLS）が
// 実際の起動で止まることを見る。デコーダ検査の中身は internal/encode と internal/streamer が
// 固定し、ここは「server.go がその検査を呼ぶ」ことだけを固定する。
//
// 正しい経路では検査の失敗はすぐ返る。streamer の 2 つは起動が止まらないと bounded 実行の
// 上限まで待つので、その上限を 10 秒にして、壊したときの待ち時間を抑える。
// 壊し方: server.go の該当する encode.ValidateDecoders / streamer.ValidateFFmpegDecoders の
// 呼び出しを消すと、その行は起動が止まらず、上限（encode は 30 秒、streamer は 10 秒）で落ちる。
func TestServerCmd_FFmpegDecoderCheckFailsStartup(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("fake ffmpeg scripts assume a POSIX shell")
	}
	testutil.SetupDB(t)
	dir := t.TempDir()
	// mpeg2video は持つが libaribcaption は持たない ffmpeg。字幕の検査だけが落ちる。
	ffmpeg := filepath.Join(dir, "ffmpeg")
	testexec.WriteExecutable(t, ffmpeg, []byte("#!/bin/sh\necho ' V....D mpeg2video           MPEG-2 video'\n"))
	ffprobe := filepath.Join(dir, "ffprobe")
	testexec.WriteExecutable(t, ffprobe, []byte("#!/bin/sh\nexit 1\n"))
	profile := "  profiles:\n    - name: hd\n      video_codec: libx264\n      audio_codec: aac\n"

	t.Run("encode subtitles webvtt", func(t *testing.T) {
		path := writeOnceModeConfig(t, fmt.Sprintf(`encode:
  ffmpeg: %s
  ffprobe: %s
  profiles:
    - name: web
      container: mp4
      video_codec: libx264
      audio_codec: aac
      subtitles: webvtt`, ffmpeg, ffprobe))
		_, err := runServerCmdBounded(t, 30*time.Second, path,
			"--roles", "worker", "--sites=", "--queues=encode", "--once", "--once-idle-timeout=1s")
		if err == nil || !strings.Contains(err.Error(), "libaribcaption") {
			t.Fatalf("err = %v, want startup error naming libaribcaption", err)
		}
	})

	t.Run("live captions", func(t *testing.T) {
		path := writeWorkerTestConfig(t, "http://127.0.0.1:1", fmt.Sprintf(`live:
  enabled: true
  captions: true
  ffmpeg: %s
  ffprobe: %s
  segment_dir: %s
%s`, ffmpeg, ffprobe, t.TempDir(), profile))
		_, err := runServerCmdBounded(t, 10*time.Second, path, "--roles", "streamer")
		if err == nil || !strings.Contains(err.Error(), "libaribcaption") {
			t.Fatalf("err = %v, want startup error naming libaribcaption", err)
		}
	})

	t.Run("recording HLS with captions", func(t *testing.T) {
		path := writeWorkerTestConfig(t, "http://127.0.0.1:1", fmt.Sprintf(`recording_hls:
  enabled: true
  segment_dir: %s
live:
  enabled: false
  captions: true
  ffmpeg: %s
  ffprobe: %s
%s`, t.TempDir(), ffmpeg, ffprobe, profile))
		_, err := runServerCmdBounded(t, 10*time.Second, path, "--roles", "streamer")
		if err == nil || !strings.Contains(err.Error(), "libaribcaption") {
			t.Fatalf("err = %v, want startup error naming libaribcaption", err)
		}
	})
}

// **失敗するジョブでもプロセスは exit 0。** リトライは River が持っており、
// k8s 側は backoffLimit: 0 / restartPolicy: Never で起こし直さない前提なので、
// 終了コードで失敗を表すと二重にリトライする形になる。
//
// 到達不能な mirakc への epg_sync で失敗させる（RunE を丸ごと通すので、
// 「RunOnce が nil エラーを返す」だけでなく errgroup の畳み方も含めて見る）。
func TestServerCmd_OnceModeExitsZeroOnJobFailure(t *testing.T) {
	pool := testutil.SetupDB(t)
	ctx := context.Background()
	path := writeOnceModeConfig(t)

	var out bytes.Buffer
	if err := runEnqueue(ctx, newRiverEnqueuer(t, pool), "epg-sync", "home", &out); err != nil {
		t.Fatalf("runEnqueue: %v", err)
	}

	// config の mirakc は 127.0.0.1:1（接続不能）なので epg_sync は必ず失敗する。
	_, err := runServerCmdBounded(t, 30*time.Second, path,
		"--roles", "worker", "--sites", "home", "--queues=epg", "--once", "--once-idle-timeout=60s")
	if err != nil {
		t.Fatalf("ジョブが失敗しても exit 0 であること: %v", err)
	}

	// ジョブは完了扱いにならず、River 側に再試行として残る。
	job := riveradaptertest.MustSingleRiverJobOfKind(t, ctx, pool, "epg_sync")
	if job.State == "completed" {
		t.Error("epg_sync が completed になっている（失敗が握り潰されている）")
	}
	if job.Attempt != 1 {
		t.Errorf("attempt = %d, want 1", job.Attempt)
	}
}

// **プロセスが `riverClient.Stop` を待つ上限は、必ず soft stop の猶予より
// 長いこと。**
//
// 短いと、猶予の内側で完走するはずのジョブが「プロセスだけ先に抜ける」ことで
// 打ち切られる。しかもその打ち切りは ctx の cancel ですらない（プロセスが
// 終わるだけ）ので、行は `running` のまま残り、回収は `JobRescuer` に委ねる
// ことになる --- ロール分割構成ではそれを動かす常駐クライアントが無い
// （shutdownBudget のコメント）。
//
// **E2E（TestServerCmd_SigtermDrainsRunningJob）ではこれを測れない**: 猶予より
// 長く走るジョブを実際に走らせる必要があり、テストの所要が猶予そのものになる。
// 代わりにここで関係だけを固定する。期待値は実装の定数を参照せずリテラルで
// 書く（参照すると両方を同時に変えたときに何も主張しなくなる）。
//
// 実測: `return 30 * time.Second`（この PR が置き換えた固定値）に戻す変異で
// 4 行とも赤くなることを確認した。
func TestShutdownBudget_CoversTheSoftStop(t *testing.T) {
	for _, soft := range []time.Duration{time.Second, 30 * time.Second, 60 * time.Second, 6 * time.Hour} {
		if got := shutdownBudget(soft); got <= soft {
			t.Errorf("shutdownBudget(%s) = %s, want > %s（猶予の内側の drain をプロセスが先に抜けて打ち切る）",
				soft, got, soft)
		}
	}
	// 既定（--soft-stop-timeout 5s）での値。**docs/operations.md §5 の
	// `terminationGracePeriodSeconds` の足し算と deploy 側の数値がこれに
	// 依存している**ので、変えるときは同じ PR で揃える。
	if got := shutdownBudget(5 * time.Second); got != 15*time.Second {
		t.Errorf("shutdownBudget(5s) = %s, want 15s", got)
	}
}

// **HTTP の停止予算の値を固定する。**
//
// この定数はプロセスの停止予算の 1 項であり、k8s の
// `terminationGracePeriodSeconds` に書く数値の内訳に入っている
// （docs/operations.md §5「Deployment 併用時」の足し算）。**マニフェスト側の
// テストはこれを検出できない** --- `deploy/k8s/manifests_test.go` は同じ 10 を
// リテラルで持っており（実装の定数を参照すると両方を同時に変えたときに何も
// 主張しなくなるため）、こちらを 5 分にする変異は cmd/rokuban も deploy/k8s も
// 緑のままだった（実測）。そのとき api Pod は猶予 30 秒の途中で SIGKILL される。
//
// リテラルで書くのは「値が正しい」ことの主張ではなく、**この定数を変える人を
// deploy/k8s と api.yaml の猶予に立ち寄らせる**ためである。
func TestHTTPShutdownTimeout_IsPinnedToTheManifestBudget(t *testing.T) {
	if httpShutdownTimeout != 10*time.Second {
		t.Errorf("httpShutdownTimeout = %s, want 10s（変えるなら deploy/k8s/manifests_test.go の "+
			"リテラルと deploy/k8s/base/api.yaml の terminationGracePeriodSeconds、"+
			"docs/operations.md §5 の足し算も同じ PR で揃えること）", httpShutdownTimeout)
	}
}

// **`riverClient.Stop` に渡す締切が、実際に soft stop の猶予から導かれている
// こと。** shutdownBudget が正しくても、呼び出し側が固定値を渡していれば
// 何の意味も無い --- 元の実装がまさに固定の 30 秒だった。
//
// **E2E では掛からない変異である**（TestServerCmd_SigtermDrainsRunningJob は
// 猶予を 2 秒 / 60 秒で回すので、2 秒以上のどんな固定値でも緑になる）。実害が
// 出るのは docs が encode に指示している `--soft-stop-timeout=6h` のような構成で、
// そこでは固定値が drain を黙って打ち切る。だから固定値では通らない大きさ
// （6 時間）で見る。
//
// 実測: `stopWorkerForShutdown` の締切を `30*time.Second` に戻す変異で赤くなる
// ことを確認した。
func TestStopRiverForShutdown_DeadlineFollowsSoftStopTimeout(t *testing.T) {
	const soft = 6 * time.Hour

	var deadline time.Time
	var hasDeadline bool
	stopWorkerForShutdown(func(stopCtx context.Context) error {
		deadline, hasDeadline = stopCtx.Deadline()
		return nil
	}, soft)

	if !hasDeadline {
		t.Fatal("Stop に締切の無い ctx が渡っている（畳めないワーカーでプロセスが終わらなくなる）")
	}
	if remaining := time.Until(deadline); remaining <= soft {
		t.Errorf("Stop の締切まで %s, want > %s（猶予の内側の drain をプロセスが先に抜けて打ち切る）",
			remaining, soft)
	}
}

// blockingMirakc は「掴まれたことが分かり、いつ応答するかをテストが決められる」
// mirakc のモック。SIGTERM を受けた瞬間にジョブが**実行中**であることを保証する
// ために要る --- 時間で待つと、ジョブが既に終わっていても緑になる（空虚な成功）。
type blockingMirakc struct {
	url string
	// hit は最初の GET /api/services で閉じる。ジョブが mirakc に到達した
	// ＝ River が Work に入っていることの観測点。
	hit chan struct{}
	// release を閉じると /api/services が空リストを返して epg_sync が完走する。
	release chan struct{}
}

func newBlockingMirakc(t *testing.T) *blockingMirakc {
	t.Helper()
	m := &blockingMirakc{hit: make(chan struct{}), release: make(chan struct{})}
	var once sync.Once
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/api/services" {
			once.Do(func() { close(m.hit) })
			select {
			case <-m.release:
			case <-r.Context().Done():
				// ジョブの ctx が切れるとクライアントが接続を切る。
				// エスカレート側のテストはここを通る。
				return
			}
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte("[]"))
	}))
	t.Cleanup(srv.Close)
	m.url = srv.URL
	return m
}

// workerProc は startWorkerWithRunningJob が起こした server プロセス。
type workerProc struct {
	// terminate は SIGTERM と同じ経路（signal.NotifyContext に渡した ctx の
	// cancel）でプロセスを畳む。
	terminate func()

	finished chan struct{} // RunE が戻ったら閉じる
	err      error         // finished が閉じたあとだけ読んでよい
}

// wait は RunE が戻るのを待ち、その戻り値を返す。limit を超えたら失敗させる
// （戻らない変異を go test 全体のタイムアウトではなくこのテストの失敗として
// 報告する。runServerCmdBounded と同じ方針）。
//
// **複数回呼べる形にしてある。** t.Cleanup も同じ待ちをするので、
// 「受け取ったら消える」チャネルにすると本体が受け取ったぶんだけ
// cleanup 側が待ちぼうけになる。
func (p *workerProc) wait(t *testing.T, limit time.Duration, what string) error {
	t.Helper()
	select {
	case <-p.finished:
		return p.err
	case <-time.After(limit):
		t.Fatalf("%s: server が %s 以内に終了しない", what, limit)
		return nil
	}
}

// startWorkerWithRunningJob は epg_sync を 1 件投入した worker を起動し、
// **そのジョブが実行中になるまで待ってから**戻る。
func startWorkerWithRunningJob(t *testing.T, pool *pgxpool.Pool, mock *blockingMirakc, softStop time.Duration) *workerProc {
	t.Helper()
	var out bytes.Buffer
	if err := runEnqueue(context.Background(), newRiverEnqueuer(t, pool), "epg-sync", "home", &out); err != nil {
		t.Fatalf("runEnqueue: %v", err)
	}
	path := writeWorkerTestConfig(t, mock.url)

	ctx, cancelFn := context.WithCancel(context.Background())
	p := &workerProc{terminate: cancelFn, finished: make(chan struct{})}
	go func() {
		defer close(p.finished)
		p.err = runServerCmdWithContext(t, ctx, path,
			"--roles", "worker", "--sites", "home", "--queues=epg",
			"--soft-stop-timeout="+softStop.String())
	}()
	// 主張が成立しなかったときに River クライアントを残さない。残すと
	// 後続のテストが入れたジョブを掴んだり testutil.SetupDB の TRUNCATE と
	// 競合したりして、1 件の失敗が連鎖して元の原因を隠す。
	t.Cleanup(func() {
		cancelFn()
		select {
		case <-p.finished:
		case <-time.After(60 * time.Second):
			t.Error("cancel してもサーバーが畳まれない（River クライアントが残る）")
		}
	})

	select {
	case <-mock.hit:
	case <-p.finished:
		t.Fatalf("epg_sync が走り出す前に server が終了した: %v", p.err)
	case <-time.After(60 * time.Second):
		t.Fatal("epg_sync が mirakc に到達しない（ジョブが実行中にならない）")
	}
	return p
}

// **SIGTERM が drain であること（実行中のジョブを打ち切らないこと）。**
//
// これが無いと、Deployment 型 worker のローリング更新・ノード退避が実行中の
// エンコード（数時間）を打ち切る。症状は「デプロイしたらエンコードがやり直しに
// なる」。River は `SoftStopTimeout` が未設定だと work ctx を start ctx から
// 継ぐので、`signal.NotifyContext` の ctx を `Start` に渡しているこの構成では
// **SIGTERM がそのまま StopAndCancel 相当になる**（river@v0.50.0 client.go の
// workParentCtx）。
//
// RunE を丸ごと走らせるのが要点 --- `--soft-stop-timeout` → `riveradapter.Config`
// → `river.Config` の配線は、`BuildConfig` を直接見るテストでは検証できない
// （フラグを riveradapter.Config に渡し忘れても、既定値で組まれた client がそこにある）。
//
// **`riverClient.Stop` に与える待ちの上限（shutdownBudget）はここでは測れない。**
// 猶予より長い時間走るジョブを実際に走らせることになるので、テストの所要が
// 猶予そのものになる。上限が猶予を包むことは TestShutdownBudget_CoversTheSoftStop
// が別に固定し、実バイナリでの確認は docs/runbook/ に残す。
//
// **両方向を見る。** 猶予の内側なら完走し、猶予を超えたらエスカレートする
// （＝待ちっぱなしにはならない）。
//
// **猶予切れの打ち切りを River は「ジョブのエラー」として記録しない。** 停止に
// よる cancel（cause が `rivercommon.ErrStop`）を検出すると、`AttemptError` を
// 組み立てず `JobSetStateInterrupted`（state=available、attempt は
// `max(attempt-1, 0)`）で戻す（river@v0.50.0 internal/jobexecutor/job_executor.go
// の isSoftStopCancelError と `if softStopped` の早期 return）。**v0.44 で
// 変わった**（それ以前は attempt を潰して `errors` に
// `listing services: … : stop initiated` が残ったので、このテストの
// エスカレート側はそれを読んでいた）。**この差は退行ではない**（打ち切りが
// `max_attempts` を削らなくなった）ので、テストの側を新しい帳簿に合わせる ---
// 見るのは `state=available` と `attempt=0` である。
//
// 実測（変異を注入して赤くなることを確認済み。river@v0.47.0）:
//   - `river.Config.SoftStopTimeout` を 0 に戻す（この issue 以前の形）: 完走側が
//     `state=available` / `error="… context canceled"` で赤。エスカレート側も
//     「SIGTERM から終了まで 2.1〜2.6ms」と `attempt = 1` で赤（3 回）
//   - `riveradapter.Config.SoftStopTimeout` の代入を消す（フラグの配線落ち）:
//     エスカレート側が 5.0 秒（上限判定 3.5 秒）で赤
func TestServerCmd_SigtermDrainsRunningJob(t *testing.T) {
	// 実行中のジョブが SIGTERM の後に終わることを主張するので、cancel の
	// あと**実際に時間を進めてから**完走させる。ハードストップ時の打ち切りは
	// 実測 2.6ms なので、この 1 秒は 2 桁以上の余裕がある。
	const drainDelay = time.Second

	t.Run("猶予の内側なら実行中のジョブが完走する", func(t *testing.T) {
		pool := testutil.SetupDB(t)
		mock := newBlockingMirakc(t)
		p := startWorkerWithRunningJob(t, pool, mock, 60*time.Second)

		p.terminate() // = SIGTERM
		time.Sleep(drainDelay)
		close(mock.release)

		if err := p.wait(t, 60*time.Second, "SIGTERM 後"); err != nil {
			t.Fatalf("server: %v", err)
		}

		job := riveradaptertest.MustSingleRiverJobOfKind(t, context.Background(), pool, "epg_sync")
		errs := fmt.Sprintf("%+v", job.Errors)
		if job.State != "completed" {
			t.Errorf("state = %q, want %q（SIGTERM が実行中のジョブを打ち切っている）。errors=%s",
				job.State, "completed", errs)
		}
	})

	t.Run("猶予を超えたらエスカレートする", func(t *testing.T) {
		pool := testutil.SetupDB(t)
		mock := newBlockingMirakc(t)
		// mock.release は閉じない。ジョブは猶予を超えても終わらない。
		const softStop = 2 * time.Second
		p := startWorkerWithRunningJob(t, pool, mock, softStop)

		start := time.Now()
		p.terminate() // = SIGTERM
		if err := p.wait(t, 60*time.Second, "猶予切れ（drain が無制限になっている）"); err != nil {
			t.Fatalf("server: %v", err)
		}
		elapsed := time.Since(start)

		// **待った側も見る。** 「終わった」だけを見ると、SIGTERM で即座に
		// 打ち切る（＝この issue が直そうとしている壊れ方そのもの）でも通る。
		if elapsed < softStop {
			t.Errorf("SIGTERM から終了まで %s、want >= %s（猶予を待たずに打ち切っている）", elapsed, softStop)
		}
		// **上限も見る。** 下限だけだと、`--soft-stop-timeout` が River に
		// 渡っておらず CLI の既定値（5 秒）で
		// 待っている場合も通ってしまう --- フラグの配線を落とす変異が
		// そのまま緑になる。
		//
		// **判別する 2 つの値が近いので、線の引き方に余裕が無い。** 正しい実装は
		// 猶予（2 秒）ちょうどで戻り（実測 2.0034〜2.0114 秒）、配線を落とす変異は
		// 既定値の 5 秒で戻る。線は 3.5 秒（= 2 秒 + 1.5 秒）に引いてある。
		// **既定値を変えるならここも見直すこと** --- 既定が 2 秒に近づくと、
		// この判定は何も主張しなくなる。
		if margin := 1500 * time.Millisecond; elapsed > softStop+margin {
			t.Errorf("SIGTERM から終了まで %s、want < %s（--%s が River に渡っていない可能性）",
				elapsed, softStop+margin, softStopTimeoutFlagName)
		}

		// **`attempted_at IS NOT NULL` で絞る。** `available` / `attempt=0` は
		// **一度も claim されていない行と同じ形**なので、これが無いと
		// 「ジョブが起きなかった」と区別が付かない --- 旧アサーション
		// （`errors` の中身）が担っていたのはこの区別である。claim 自体は
		// startWorkerWithRunningJob が mock への到達で待っているが、それは
		// 「この行を読んだ」ことの保証にはならない（`epg_sync` の行が 2 本に
		// なった瞬間に別の行を読んで緑になる）。`attempted_at` は claim の
		// ときだけ書かれ、`JobSetStateInterrupted` は触らないので、**実際に
		// worked された行である**ことの
		// 肯定形の主張になる。
		var state string
		var attempt int
		var errs string
		for _, candidate := range riveradaptertest.MustListRiverJobsOfKind(t, context.Background(), pool, "epg_sync") {
			if candidate.AttemptedAt == nil {
				continue
			}
			if state != "" {
				t.Fatal("worked された epg_sync の行が複数ある")
			}
			state = string(candidate.State)
			attempt = candidate.Attempt
			errs = fmt.Sprintf("%+v", candidate.Errors)
		}
		if state == "" {
			t.Fatal("worked された epg_sync の行が無い（ジョブが起きなかった）")
		}
		// **River が帳簿を書き終えてから畳んでいることも見る。** プロセスが
		// completer の flush を待たずに抜けると行は `running` のまま残り、
		// 回収は JobRescuer（既定 1 時間。ロール分割構成では動かす常駐
		// クライアントが無い）に委ねられる。
		if state != "available" {
			t.Errorf("state = %q, want %q（猶予切れの打ち切りが available に戻っていない）。attempt=%d errors=%s",
				state, "available", attempt, errs)
		}
		// **試行を消費していないことを見る。** ここは River v0.44 で変わった
		// （この関数の doc コメント）。消費する形に戻ると、猶予切れの打ち切りが
		// `max_attempts` を削り、ローリング更新のたびに再試行の余地が減る。
		if attempt != 0 {
			t.Errorf("attempt = %d, want 0（停止による打ち切りが試行を消費している）。errors=%s", attempt, errs)
		}
	})
}

// watcherLockName は site ごとに異なるキーを生成すること。site を含めないと、
// 多サイト構成で 2 つの watcher が同じ pg_advisory_lock を取り合い、負けた側の
// mirakc の SSE を誰も購読しなくなる（issue #185 M4-13「含むもの」8）。
func TestWatcherLockName_DiffersPerSite(t *testing.T) {
	tokyoLock := watcherLockName("tokyo")
	takamatsuLock := watcherLockName("takamatsu")
	if tokyoLock == takamatsuLock {
		t.Fatalf("watcherLockName(tokyo) == watcherLockName(takamatsu) = %q, want distinct names", tokyoLock)
	}
	if tokyoLock != watcherLockName("tokyo") {
		t.Errorf("watcherLockName(tokyo) is not deterministic: %q vs %q", tokyoLock, watcherLockName("tokyo"))
	}
}

// TestWatcherLockName_MultiSiteIndependence は watcherLockName が実際に
// pg_advisory_lock のキーとして機能し、2 サイト構成で両方の watcher が
// 同時にリーダーを取れることを確認する（issue #185 の受け入れ基準:
// 「2 サイト構成で watcher を 2 プロセス（サイトごとに 1）立てると両方が
// mirakc の SSE を購読する」）。
//
// 対になる確認（同一サイトで 2 プロセス立てると片方だけが動く）は
// internal/role/pglocker.TestTryAcquire_Exclusive がキー文字列一般で固定済みなので、
// ここでは「site を変えると独立したロックになる」ことだけを固定する。
func TestWatcherLockName_MultiSiteIndependence(t *testing.T) {
	dbURL := testutil.DatabaseURL(t)
	ctx := context.Background()

	poolTokyo, err := pgxpool.New(ctx, dbURL)
	if err != nil {
		t.Fatalf("creating poolTokyo: %v", err)
	}
	defer poolTokyo.Close()

	poolTakamatsu, err := pgxpool.New(ctx, dbURL)
	if err != nil {
		t.Fatalf("creating poolTakamatsu: %v", err)
	}
	defer poolTakamatsu.Close()

	sessTokyo, err := pglocker.New(poolTokyo).Checkout(ctx)
	if err != nil {
		t.Fatalf("Checkout(tokyo): %v", err)
	}
	defer sessTokyo.Release()
	acquiredTokyo, err := sessTokyo.TryLock(ctx, watcherLockName("tokyo"))
	if err != nil {
		t.Fatalf("TryLock(tokyo): %v", err)
	}
	if !acquiredTokyo {
		t.Fatal("expected tokyo watcher to acquire its lock")
	}
	defer func() { _ = sessTokyo.Unlock(ctx, watcherLockName("tokyo")) }()

	sessTakamatsu, err := pglocker.New(poolTakamatsu).Checkout(ctx)
	if err != nil {
		t.Fatalf("Checkout(takamatsu): %v", err)
	}
	defer sessTakamatsu.Release()
	acquiredTakamatsu, err := sessTakamatsu.TryLock(ctx, watcherLockName("takamatsu"))
	if err != nil {
		t.Fatalf("TryLock(takamatsu): %v", err)
	}
	if !acquiredTakamatsu {
		t.Fatal("expected takamatsu watcher to also acquire its own lock while tokyo holds its lock " +
			"(site 修飾が無いと両者は同じキーを取り合い、この 2 番目の TryLock が失敗する)")
	}
	defer func() { _ = sessTakamatsu.Unlock(ctx, watcherLockName("takamatsu")) }()

	// 同一サイトの 2 プロセス目は従来どおり排他される（片方だけが動く）。
	poolTokyo2, err := pgxpool.New(ctx, dbURL)
	if err != nil {
		t.Fatalf("creating poolTokyo2: %v", err)
	}
	defer poolTokyo2.Close()
	sessTokyo2, err := pglocker.New(poolTokyo2).Checkout(ctx)
	if err != nil {
		t.Fatalf("Checkout(tokyo) second process: %v", err)
	}
	defer sessTokyo2.Release()
	acquiredTokyo2, err := sessTokyo2.TryLock(ctx, watcherLockName("tokyo"))
	if err != nil {
		t.Fatalf("TryLock(tokyo) second process: %v", err)
	}
	if acquiredTokyo2 {
		t.Fatal("expected the second tokyo watcher to NOT acquire the lock (already held)")
	}
}

// poolSizingTestConfig は worker の予算が lock 枠から導出されることを RunE の配線で
// 確かめるための config。DB は到達不能で、encode.concurrency を 4 にしてある。
func poolSizingTestConfig(maxConns int, mediaDir string) string {
	return fmt.Sprintf(`
db:
  host: 127.0.0.1
  port: 1
  user: rokuban
  password: secret
  database: rokuban
  max_conns: %d
mirakcs:
  - site: tokyo
    url: http://mirakc-tokyo:40772
storage:
  media_dir: %q
encode:
  concurrency: 4
worker:
  periodic_jobs: false
`, maxConns, mediaDir)
}

// db.max_conns の下限は引くキューに依らず、worker ロールなら LISTEN 1 本 + マウントした FS 置き場
// ごとの転送 lock 1 本 + 余地 1 本で、この config（置き場 1 つ）では 3 である。
// 下限の検査が DB に触る前に走ることを確かめる。
func TestServerCmd_PoolSizingFloorForWorker(t *testing.T) {
	t.Run("max_conns=1 is too small and fails before touching the DB", func(t *testing.T) {
		path := writeServerTestConfig(t, poolSizingTestConfig(1, t.TempDir()))
		err := runServerCmdForTest(t, path, "--roles", "worker", "--queues=cm_detect")
		if err == nil {
			t.Fatal("expected the pool sizing check to fail, got nil")
		}
		if !strings.Contains(err.Error(), "too small") {
			t.Errorf("err = %v, want the db.max_conns fail-fast", err)
		}
	})

	t.Run("max_conns=2 is too small for LISTEN, the transfer lock of the mounted store, and the room", func(t *testing.T) {
		path := writeServerTestConfig(t, poolSizingTestConfig(2, t.TempDir()))
		err := runServerCmdForTest(t, path, "--roles", "worker", "--queues=cm_detect")
		if err == nil || !strings.Contains(err.Error(), "at least 3 connections") {
			t.Errorf("err = %v, want the db.max_conns fail-fast naming a floor of 3", err)
		}
	})

	t.Run("max_conns=3 passes the check and fails at the unreachable DB", func(t *testing.T) {
		path := writeServerTestConfig(t, poolSizingTestConfig(3, t.TempDir()))
		err := runServerCmdForTest(t, path, "--roles", "worker", "--queues=cm_detect")
		if err == nil {
			t.Fatal("到達不能な DB を指しているので error を期待したが nil だった")
		}
		if !strings.Contains(err.Error(), "connecting to database") {
			t.Errorf("err = %v, want to fail at the DB (= 下限の検査を通ったこと)", err)
		}
	})
}

// worker の起動経路（buildWorkerAdapter）が storage.derived を until_encoded の削除判定へ渡す。
// 派生物のコピーが storage.derived の置き場に揃った原本は、実際に起動した worker の削除
// reconcile で削除済みになる。配線が抜けて desired の置き場が空になると、原本は消えないまま
// エラーも出ない。
func TestServerCmd_WorkerPassesDerivedStoreToUntilEncodedDelete(t *testing.T) {
	pool := testutil.SetupDB(t)
	ctx := context.Background()
	mediaDir := t.TempDir()
	recordingID := dbtest.Recording(t, pool, func(p *dbtest.RecordingParams) { p.Site = "home" })
	seed := func(kind string, profile *string, relPath string) int64 {
		assetID := dbtest.MediaAsset(t, pool, recordingID, func(p *dbtest.MediaAssetParams) {
			p.Kind, p.Profile, p.RelPath = kind, profile, relPath
		})
		fullPath := filepath.Join(mediaDir, filepath.FromSlash(relPath))
		if err := os.MkdirAll(filepath.Dir(fullPath), 0o755); err != nil {
			t.Fatalf("creating %s fixture directory: %v", kind, err)
		}
		if err := os.WriteFile(fullPath, []byte("fixture"), 0o644); err != nil {
			t.Fatalf("writing %s fixture: %v", kind, err)
		}
		return assetID
	}
	profile := "h264"
	originalID := seed("original", nil, "sites/home/derived-wiring.m2ts")
	seed("encoded", &profile, "sites/home/derived-wiring.mp4")
	seed("thumbnail", nil, "thumbnails/derived-wiring.jpg")
	seed("seek_tiles", nil, "thumbnails/derived-wiring-tiles.jpg")
	if _, err := pool.Exec(ctx, `
INSERT INTO media_asset_ts_scans (media_asset_id, scanned_size_bytes)
SELECT id, size_bytes FROM media_assets WHERE id = $1`, originalID); err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, `
INSERT INTO recording_processing_policy (recording_id, keep_original, encode_profiles, cm_detect)
VALUES ($1, 'until_encoded', ARRAY['h264'], false)`, recordingID); err != nil {
		t.Fatal(err)
	}
	var enqueueOut bytes.Buffer
	if err := runEnqueue(ctx, newRiverEnqueuer(t, pool), "delete-reconcile", dbtest.StoreName, &enqueueOut); err != nil {
		t.Fatalf("enqueueing delete-reconcile: %v", err)
	}

	if err := mediapath.WriteStoreMarker(mediaDir, dbtest.StoreName); err != nil {
		t.Fatalf("writing worker media store marker: %v", err)
	}
	path := writeWorkerTestConfigAtMediaDir(t, "http://127.0.0.1:1", mediaDir)
	loadedConfig, err := config.Load(path)
	if err != nil {
		t.Fatalf("loading worker config: %v", err)
	}
	if loadedConfig.Storage.Derived != dbtest.StoreName {
		t.Fatalf("storage.derived = %q, want %q", loadedConfig.Storage.Derived, dbtest.StoreName)
	}
	var candidateCount int64
	if err := pool.QueryRow(ctx, `SELECT count(*) FROM until_encoded_deletable_originals($1)`, loadedConfig.Storage.Derived).Scan(&candidateCount); err != nil {
		t.Fatalf("querying until_encoded candidates: %v", err)
	}
	if candidateCount != 1 {
		t.Fatalf("until_encoded candidate count for storage.derived %q = %d, want 1", loadedConfig.Storage.Derived, candidateCount)
	}
	if _, err := runServerCmdBounded(t, 30*time.Second, path,
		"--roles", "worker", "--sites=", "--queues=original", "--once", "--once-idle-timeout=2s"); err != nil {
		t.Fatalf("worker once run: %v", err)
	}
	var state string
	if err := pool.QueryRow(ctx, `SELECT state FROM media_asset_copies WHERE media_asset_id = $1`, originalID).Scan(&state); err != nil {
		t.Fatal(err)
	}
	if state != "deleted" {
		t.Fatalf("original copy state = %q, want deleted (storage.derived must reach the until_encoded delete judgment)", state)
	}
}
