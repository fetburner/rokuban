//go:build conformance

// ci-extra-deps: -tags=conformance ./internal/mirakc/conformance/cmd/fixturetuner

package harness

import (
	"bytes"
	"context"
	"fmt"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/fetburner/rokuban/internal/mirakc/conformance/fixture"
)

// MirakcImage は判定対象の mirakc イメージ。
//
// **`main` ブランチのビルドを digest で固定する。番号付きリリースには戻らない。**
// rokuban の ingest / streamer が依存する `/api/recording/records/*`（records.rs）は
// 最新の番号付きリリース（3.4.83）には存在せず `main` にしかない（2026-09-02 時点で
// `docker run mirakc/mirakc:3.4.83-debian` の config パースが `records-dir` を
// unknown field として拒否し、`/api/recording/records` が 404 になることで確認した。
// 3.4.97（2026-12-18 のビルド）でも同じ）。
// **rokuban はどのバージョンの mirakc イメージも自身で出荷しない**（mirakc は運用者が
// 用意するもの）ので、rokuban 側に「本番の pin」は存在しない --- この conformance の
// pin こそが唯一の判定対象であり、番号付きリリースが records.rs を含むようになっても
// 差し替える理由にはならない。
//
// `main`（`main-debian`）はビルドのたびに中身が変わる可動タグなので、そのままでは
// 版上げの回帰検知にならない --- pull した digest をここに固定することで再現性を保つ。
// **この digest はいずれ Docker Hub 上で prune されうる**（`main-debian` は継続的に
// 上書きされる可動タグで、古い digest は untagged manifest として残るだけ）。
// pull 失敗はテストの回帰ではなく pin の失効なので、docs/runbook/testing.md の
// 「mirakc のバージョンを上げる手順」の手順で最新の digest に取り直す。
const MirakcImage = "docker.io/mirakc/mirakc@sha256:3fd884b3bb7c5c33f6d9241abf36db81b6fe25e42a869b8f14ecddd482a41c93"

const mirakcImageEnv = "ROKUBAN_CONFORMANCE_MIRAKC_IMAGE"

// mirakcReleaseConfigEnv が "1" のとき、番号付きリリースの設定形式で mirakc を起動する。
// 番号付きリリースは `recording.records-dir` を unknown field として拒否して起動しないので、
// その行を消さないとどの判定も設定の解析で落ち、API の差が見えない。
// 判定の対象は pin のままで、これはリリース版の適合を測るときだけ使う
// （docs/runbook/testing.md「番号付きリリースの適合を測る」）。
const mirakcReleaseConfigEnv = "ROKUBAN_CONFORMANCE_MIRAKC_RELEASE_CONFIG"

// configFileYAML は StartMirakcWithConfig が書き出す設定である。mirakcReleaseConfigEnv が
// "1" なら、番号付きリリースが拒否する `records-dir` の行を消す。
func configFileYAML(configYAML string) string {
	if os.Getenv(mirakcReleaseConfigEnv) != "1" {
		return configYAML
	}
	return strings.ReplaceAll(configYAML, "  records-dir: /recordings/records\n", "")
}

// configuredMirakcImage は環境変数の上書きを反映した mirakc イメージを返す。
func configuredMirakcImage() string {
	if image := os.Getenv(mirakcImageEnv); image != "" {
		return image
	}
	return MirakcImage
}

// MirakcVersion は MirakcImage が実際に埋め込んでいる版（GetVersion で照合する。
// 受け入れ項目 5）。
//
// **この照合が捕まえるのは番号付きの版が変わったことだけ。** `main` の Cargo バージョンは
// 4.0.0 が出るまでどの main ビルドでも "4.0.0-dev.0" のままなので、MirakcImage の
// digest を差し替えても（＝別のコミットに pin し直しても）ここは変わらない ---
// `main` ビルド同士を区別する検査ではない（`docker run <image@digest>` を使っている
// 時点で起動イメージが pin と一致することはそちらで保証済みなので、この照合を
// digest 検査の代わりにする必要もない）。この定数の実質的な価値は、
// delegation.md / reconciler.md / ingest.md / troubleshooting.md が引用する
// 「mirakc 4.0.0-dev.0 相当」という文言を嘘にしないことである。
const MirakcVersion = "4.0.0-dev.0"

// dockerArch は docker デーモンが実行するコンテナの CPU アーキテクチャを Go の GOARCH 名で返す。
// フィクスチャの偽チューナーはコンテナに bind mount するバイナリなので、ホストではなく
// デーモン側のアーキテクチャでクロスビルドする必要がある（同一ホストでも Docker Desktop の
// 仮想化は既定でネイティブアーキテクチャの一致を保証しない構成があるため、`docker version` から
// 実際の値を読む）。
func dockerArch(t *testing.T) string {
	t.Helper()
	out, err := exec.Command("docker", "version", "--format", "{{.Server.Arch}}").Output()
	if err != nil {
		t.Fatalf("docker version: %v", err)
	}
	arch := strings.TrimSpace(string(out))
	if arch == "" {
		t.Fatalf("docker version returned an empty arch")
	}
	return arch
}

// BuildFixtureTuner は internal/mirakc/conformance/cmd/fixturetuner を mirakc コンテナ向けに
// クロスビルドし、そのバイナリのホスト側パスを返す。dir は Docker と共有されているホストの
// ディレクトリ（bind mount できる場所）でなければならない --- macOS の Docker Desktop は
// 既定で /tmp 配下のすべてを共有しているわけではなく、リポジトリ配下（このパッケージの
// ディレクトリ）は確実に共有される（実測で確認した。t.TempDir() の既定の置き場所
// （os.TempDir() 配下）はホストによっては共有されないことがあるので使わない）。
func BuildFixtureTuner(t *testing.T, dir string) string {
	t.Helper()
	arch := dockerArch(t)
	out := filepath.Join(dir, "fixturetuner")
	cmd := exec.Command("go", "build", "-tags", "conformance", "-o", out,
		"github.com/fetburner/rokuban/internal/mirakc/conformance/cmd/fixturetuner")
	cmd.Env = append(os.Environ(), "GOOS=linux", "GOARCH="+arch, "CGO_ENABLED=0")
	cmd.Dir = RepoRoot(t)
	var stderr bytes.Buffer
	cmd.Stderr = &stderr
	if err := cmd.Run(); err != nil {
		t.Fatalf("building fixturetuner (GOARCH=%s): %v\n%s", arch, err, stderr.String())
	}
	if err := os.Chmod(out, 0o755); err != nil {
		t.Fatalf("chmod fixturetuner: %v", err)
	}
	return out
}

// TestDir はこのテスト専用の作業ディレクトリを作る。t.TempDir() を使わないのは、その既定の
// 置き場所（os.TempDir() 配下）が Docker Desktop の bind mount 共有パスに含まれるとは限らない
// ため（実測: macOS でこのテストを書いた際、/private/tmp 配下の一時ディレクトリを bind mount
// しても、コンテナ側には空のディレクトリしか見えなかった）。リポジトリ配下は確実に共有される。
func TestDir(t *testing.T) string {
	t.Helper()
	base := filepath.Join(RepoRoot(t), "internal", "mirakc", "conformance", ".tmp")
	if err := os.MkdirAll(base, 0o755); err != nil {
		t.Fatalf("mkdir %s: %v", base, err)
	}
	dir, err := os.MkdirTemp(base, fmt.Sprintf("%d-", os.Getpid()))
	if err != nil {
		t.Fatalf("MkdirTemp: %v", err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(dir) })
	return dir
}

// RepoRoot はこのテストが属す go module のルートを返す（`go build` の作業ディレクトリに使う。
// GOFLAGS 等に依存せず常にモジュールルートから解決させるため）。
func RepoRoot(t *testing.T) string {
	t.Helper()
	out, err := exec.Command("go", "env", "GOMOD").Output()
	if err != nil {
		t.Fatalf("go env GOMOD: %v", err)
	}
	return filepath.Dir(strings.TrimSpace(string(out)))
}

// mirakcConfigYAML は conformance テスト用の mirakc 設定を組み立てる。
//
// filters は一切書かない --- program-filter の既定コマンドは mirakc-core 組み込みの
// `mirakc-arib filter-program ...`（mirakc-core/src/config.rs
// `FiltersConfig::default_program_filter`）であり、録画パイプラインはこれを暗黙に使う。
// jobs の schedule は cron（7 フィールド、秒単位）を 3 秒間隔にして、EPG 収集
// （scan-services / sync-clocks / update-schedules）を実運用よりずっと速く回す。
func mirakcConfigYAML(tunerCommand string) string {
	return fmt.Sprintf(`server:
  addrs:
    - http: '0.0.0.0:40772'

channels:
  - name: conformance
    type: GR
    channel: '1'

tuners:
  - name: fixture
    types: [GR]
    command: %s
    decoded: true

jobs:
  scan-services:
    schedule: '*/3 * * * * * *'
  sync-clocks:
    schedule: '*/3 * * * * * *'
  update-schedules:
    schedule: '*/3 * * * * * *'

recording:
  basedir: /recordings
  records-dir: /recordings/records
`, tunerCommand)
}

// MirakcLiveReleaseConfigYAML はライブストリームのチューナー解放遅延を測るための構成。
// 3 つの異なる channel / service を 2 本の tuner で受ける。録画 A とライブ B がそれぞれ
// tuner を占有した状態でライブ C を要求し、B の Close 後に C が通るかを測る。
func MirakcLiveReleaseConfigYAML(tunerCommand string) string {
	return fmt.Sprintf(`server:
  addrs:
    - http: '0.0.0.0:40772'

channels:
  - name: conformance-a
    type: GR
    channel: '1'
  - name: conformance-b
    type: GR
    channel: '2'
  - name: conformance-c
    type: GR
    channel: '3'

tuners:
  - name: fixture-1
    types: [GR]
    command: %s
    decoded: true
  - name: fixture-2
    types: [GR]
    command: %s
    decoded: true

jobs:
  scan-services:
    schedule: '*/3 * * * * * *'
  sync-clocks:
    schedule: '*/3 * * * * * *'
  update-schedules:
    schedule: '*/3 * * * * * *'

recording:
  basedir: /recordings
  records-dir: /recordings/records
`, tunerCommand, tunerCommand)
}

// Container は起動済みの mirakc コンテナへのハンドルである。
type Container struct {
	name    string
	BaseURL string
}

// mirakcRunArgs は StartMirakc が docker に渡す `run` 引数列を組み立てる。
func mirakcRunArgs(name, tunerBin, configPath, recBase, fixtureCase string) []string {
	args := []string{
		// --rm は起動直後に mirakc が終了した場合の診断ログまで消してしまう。
		// 成功時も失敗時も t.Cleanup の rm -f で回収する。
		"run", "-d",
		"--name", name,
		"-p", "127.0.0.1:0:40772",
		"-v", tunerBin + ":/fixtures/fixturetuner:ro",
		"-v", configPath + ":/etc/mirakc/config.yml:ro",
		"-v", recBase + ":/recordings",
	}
	if fixtureCase != "" {
		// tuners[].command は mirakc 自身が有効なコマンドか検証するため、
		// "VAR=value command" 形式を置けない。ケース切り替えはコンテナ環境へ渡す。
		args = append(args, "-e", "ROKUBAN_FIXTURE_CASE="+fixtureCase)
		if origin, ok := fixtureCycleOrigin(fixtureCase); ok {
			args = append(args, "-e", fixture.CycleOriginEnv+"="+strconv.FormatInt(origin.Unix(), 10))
		}
	}
	return append(args, configuredMirakcImage())
}

var (
	cycleOriginMu sync.Mutex
	cycleOrigins  = map[string]time.Time{}
)

// fixtureCycleOrigin は、fixtureCase の周期の起点を返す。最初に呼ばれた時刻を最初の mirakc を
// 起こした時刻として起点を決め、同じプロセスで同じケースを起こす mirakc はどれも同じ起点を使う
// （引き継ぎのテストの 2 つの mirakc は同じ時刻に同じ内容を流す必要がある）。
func fixtureCycleOrigin(fixtureCase string) (time.Time, bool) {
	cycleOriginMu.Lock()
	defer cycleOriginMu.Unlock()
	if origin, ok := cycleOrigins[fixtureCase]; ok {
		return origin, true
	}
	origin, ok := fixture.CycleOriginFor(fixtureCase, time.Now())
	if ok {
		cycleOrigins[fixtureCase] = origin
	}
	return origin, ok
}

// MirakcConfigYAML は StartMirakc が使う既定の設定を返す。
func MirakcConfigYAML(tunerCommand string) string {
	return mirakcConfigYAML(tunerCommand)
}

// StartMirakc は mirakc 実物のコンテナを起こし、/api/version が応答するまで待つ。
// t.Cleanup でコンテナの停止・削除を登録する。
func StartMirakc(t *testing.T, hostDir string, tunerBin string, fixtureCase string) *Container {
	return StartMirakcWithConfig(t, hostDir, tunerBin, fixtureCase,
		mirakcConfigYAML("/fixtures/fixturetuner"))
}

// StartMirakcWithConfig は設定を指定して実物の mirakc コンテナを起動する。
func StartMirakcWithConfig(t *testing.T, hostDir string, tunerBin string, fixtureCase string, configYAML string) *Container {
	t.Helper()
	return StartNamedMirakc(t, "", hostDir, tunerBin, fixtureCase, configYAML)
}

// StartNamedMirakc は、1 つのテストで 2 つ以上の mirakc を起こすときに、コンテナ名に
// suffix を足して起動する。suffix が空なら StartMirakcWithConfig と同じ。
func StartNamedMirakc(t *testing.T, suffix, hostDir, tunerBin, fixtureCase, configYAML string) *Container {
	t.Helper()

	recBase := filepath.Join(hostDir, "recordings")
	recRecords := filepath.Join(recBase, "records")
	if err := os.MkdirAll(recRecords, 0o755); err != nil {
		t.Fatalf("mkdir recordings: %v", err)
	}

	configDir := filepath.Join(hostDir, "config")
	if err := os.MkdirAll(configDir, 0o755); err != nil {
		t.Fatalf("mkdir config: %v", err)
	}
	configPath := filepath.Join(configDir, "config.yml")
	if err := os.WriteFile(configPath, []byte(configFileYAML(configYAML)), 0o644); err != nil {
		t.Fatalf("write config.yml: %v", err)
	}

	// t.Name() を混ぜて呼び出しごとに一意にする --- 4 つの病態テストはそれぞれ独立したパッケージ
	// から 4 回 StartMirakc を呼ぶ（+ TestRecordLifecycle の 1 回）。--rm を使わないので
	// （下記コメント参照）名前が衝突すると `docker rm -f` が別サブテストのコンテナを
	// 巻き込んで消す。PID だけが一意性の根拠だとサブテストが直列だから成り立っているに
	// すぎず、将来 t.Parallel() を足すと壊れる。
	name := fmt.Sprintf("rokuban-conformance-%s-%d", sanitizeContainerName(t.Name()), os.Getpid())
	if suffix != "" {
		name += "-" + suffix
	}
	// 既存の同名コンテナが残っていたら先に消す（前回異常終了時の掃除）。
	_ = exec.Command("docker", "rm", "-f", name).Run()

	cmd := exec.Command("docker", mirakcRunArgs(name, tunerBin, configPath, recBase, fixtureCase)...)
	var stderr bytes.Buffer
	cmd.Stderr = &stderr
	if err := cmd.Run(); err != nil {
		t.Fatalf("docker run: %v\n%s", err, stderr.String())
	}

	c := &Container{name: name}
	t.Cleanup(func() {
		dumpContainerLogsOnFailure(t, name)
		_ = exec.Command("docker", "rm", "-f", name).Run()
	})

	port := waitForPublishedPort(t, name, 40772)
	c.BaseURL = fmt.Sprintf("http://127.0.0.1:%s", port)
	waitForHTTP(t, c.BaseURL+"/api/version", 30*time.Second)
	return c
}

// sanitizeContainerName は t.Name() を docker のコンテナ名に使える文字列にする
// （t.Run のサブテスト名は "/" 区切りになる）。
func sanitizeContainerName(name string) string {
	return strings.NewReplacer("/", "-", " ", "-").Replace(name)
}

func dumpContainerLogsOnFailure(t *testing.T, name string) {
	t.Helper()
	if !t.Failed() {
		return
	}
	out, _ := exec.Command("docker", "logs", "--tail", "200", name).CombinedOutput()
	t.Logf("mirakc container logs (tail):\n%s", out)
}

// waitForPublishedPort は docker がランダム割当てたホスト側ポートが判明するまで待つ
// （`docker run -p 127.0.0.1:0:40772` の直後は割当てにわずかに遅延がありうる）。
func waitForPublishedPort(t *testing.T, name string, containerPort int) string {
	t.Helper()
	deadline := time.Now().Add(10 * time.Second)
	for time.Now().Before(deadline) {
		out, err := exec.Command("docker", "port", name, fmt.Sprintf("%d/tcp", containerPort)).Output()
		if err == nil {
			line := strings.TrimSpace(string(out))
			if idx := strings.LastIndex(line, ":"); idx >= 0 {
				return line[idx+1:]
			}
		}
		time.Sleep(200 * time.Millisecond)
	}
	t.Fatalf("mirakc container %s never published port %d", name, containerPort)
	return ""
}

func waitForHTTP(t *testing.T, url string, timeout time.Duration) {
	t.Helper()
	deadline := time.Now().Add(timeout)
	var lastErr error
	for time.Now().Before(deadline) {
		ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
		req, _ := http.NewRequestWithContext(ctx, http.MethodGet, url, nil)
		resp, err := http.DefaultClient.Do(req)
		cancel()
		if err == nil {
			_ = resp.Body.Close()
			if resp.StatusCode == http.StatusOK {
				return
			}
			lastErr = fmt.Errorf("status %s", resp.Status)
		} else {
			lastErr = err
		}
		time.Sleep(300 * time.Millisecond)
	}
	t.Fatalf("%s did not become ready within %s: %v", url, timeout, lastErr)
}

// Stop は mirakc コンテナを止める。kill が真なら SIGKILL を送り、偽なら SIGTERM を送って
// grace まで終了を待つ（docker stop。猶予を過ぎると docker が SIGKILL を送る）。
// 返り値は止める操作を始めてからコンテナが止まるまでの時間。
func (c *Container) Stop(t *testing.T, kill bool, grace time.Duration) time.Duration {
	t.Helper()
	args := []string{"stop", "-t", strconv.Itoa(int(grace.Seconds())), c.name}
	if kill {
		args = []string{"kill", "-s", "KILL", c.name}
	}
	start := time.Now()
	if out, err := exec.Command("docker", args...).CombinedOutput(); err != nil {
		t.Fatalf("docker %s: %v\n%s", args[0], err, out)
	}
	deadline := time.Now().Add(grace + 10*time.Second)
	for time.Now().Before(deadline) {
		out, err := exec.Command("docker", "inspect", "-f", "{{.State.Running}}", c.name).Output()
		if err == nil && strings.TrimSpace(string(out)) == "false" {
			return time.Since(start)
		}
		time.Sleep(100 * time.Millisecond)
	}
	t.Fatalf("mirakc container %s did not stop", c.name)
	return 0
}

// StartAgain は Stop で止めたコンテナを同じ設定・同じ録画ディレクトリで起こし直し、
// /api/version が応答するまで待つ。公開ポートは起こすたびに変わるので BaseURL を更新する。
func (c *Container) StartAgain(t *testing.T) {
	t.Helper()
	if out, err := exec.Command("docker", "start", c.name).CombinedOutput(); err != nil {
		t.Fatalf("docker start: %v\n%s", err, out)
	}
	port := waitForPublishedPort(t, c.name, 40772)
	c.BaseURL = fmt.Sprintf("http://127.0.0.1:%s", port)
	waitForHTTP(t, c.BaseURL+"/api/version", 30*time.Second)
}

// ExitCode は止まったコンテナの終了コードを返す。
func (c *Container) ExitCode(t *testing.T) string {
	t.Helper()
	out, err := exec.Command("docker", "inspect", "-f", "{{.State.ExitCode}}", c.name).Output()
	if err != nil {
		t.Fatalf("docker inspect: %v", err)
	}
	return strings.TrimSpace(string(out))
}

// MirakcConfigWithEPGCacheYAML は、EPG を /recordings/epg に保存する設定を返す。
// 保存しないと、起こし直した直後の EPG は空で、mirakc は予約をサービスが EPG に無いとして消す。
func MirakcConfigWithEPGCacheYAML(tunerCommand string) string {
	return mirakcConfigYAML(tunerCommand) + "\nepg:\n  cache-dir: /recordings/epg\n"
}
