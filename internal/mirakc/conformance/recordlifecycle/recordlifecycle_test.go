//go:build conformance

// Package recordlifecycle は rokuban が mirakc に期待している挙動を、実物の mirakc コンテナに
// 対して internal/mirakc.Client 経由で機械判定する。生の HTTP は書かない（判定対象そのものが
// Client の契約なので、Client を経由しない判定は何も検査したことにならない）。
//
// `go test ./...`（タグなし）では一切ビルドされない。`go test -tags conformance ./...` で
// 実行する。Docker が必要（harness.MirakcImage を起動する）。
package recordlifecycle

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"testing"
	"time"

	"github.com/fetburner/rokuban/internal/mirakc"
	"github.com/fetburner/rokuban/internal/mirakc/conformance/fixture"
	"github.com/fetburner/rokuban/internal/mirakc/conformance/harness"
	"github.com/fetburner/rokuban/internal/originalformat"
	"github.com/fetburner/rokuban/internal/programid"
)

// TestRecordLifecycle は 1 つの mirakc コンテナと 1 本の録画のライフサイクルを、項目 1〜5 の
// 全サブテストで使い回す。録画の状態遷移（scheduled → recording → finished）に沿った
// 順序依存があるため、意図的に 1 本の関数にまとめている。
//
//nolint:funlen // 録画の状態遷移を 1 本の時系列で検査する（上の理由どおり、分けない）。
func TestRecordLifecycle(t *testing.T) {
	dir := harness.TestDir(t)
	tunerBin := harness.BuildFixtureTuner(t, dir)
	container := harness.StartMirakc(t, dir, tunerBin, "")
	client := mirakc.NewClient(container.BaseURL, nil)
	ctx := context.Background()

	serviceID := programid.ServiceID(fixture.NetworkID, fixture.ServiceID)
	programID := programid.ComposeProgramID(fixture.NetworkID, fixture.ServiceID, fixture.EventID)

	// 受け入れ項目 5: pin の上げ忘れで別物を判定していないことの検査。
	t.Run("MirakcVersionPin", func(t *testing.T) {
		v, err := client.GetVersion(ctx)
		if err != nil {
			t.Fatalf("GetVersion: %v", err)
		}
		if v.Current != harness.MirakcVersion {
			t.Fatalf("mirakc の版 = %q, テストの pin（harness.MirakcVersion）は %q。"+
				"コンテナの版とテストの pin がずれている", v.Current, harness.MirakcVersion)
		}
	})

	harness.WaitForService(t, ctx, client, serviceID)
	harness.WaitForProgram(t, ctx, client, programID)

	// SSE は録画開始より前に張る。接続時の既存 record 再送（項目 2 前半、後段の
	// RecordSavedResentOnConnect で改めて検査する）とは別に、この接続で「録画中に
	// 同一 record の record-saved が複数回来る」（項目 2 後半）を観測する。
	events := make(chan mirakc.Event, 256)
	sseCtx, stopSSE := context.WithCancel(ctx)
	defer stopSSE()
	go func() { _ = client.Subscribe(sseCtx, events, nil) }()

	const contentPath = "conformance/schedule-content-path.ts"
	created, err := client.CreateSchedule(ctx, mirakc.ScheduleInput{
		ProgramID: programID,
		Options:   mirakc.Options{ContentPath: strPtr(contentPath), Priority: 1},
	})
	if err != nil {
		t.Fatalf("CreateSchedule: %v", err)
	}

	// 受け入れ項目 1 / reconciler.md の「未検証」を閉じる: mirakc が options.contentPath を
	// そのまま返すこと（正規化しない）を CreateSchedule の応答・GetSchedule・ListSchedules の
	// 3 箇所で確認する。
	t.Run("ContentPathRoundTrip", func(t *testing.T) {
		requireContentPath(t, "CreateSchedule", created.Options.ContentPath, contentPath)

		got, err := client.GetSchedule(ctx, programID)
		if err != nil {
			t.Fatalf("GetSchedule: %v", err)
		}
		requireContentPath(t, "GetSchedule", got.Options.ContentPath, contentPath)

		list, err := client.ListSchedules(ctx)
		if err != nil {
			t.Fatalf("ListSchedules: %v", err)
		}
		found := false
		for _, s := range list {
			if s.Program.ID == programID {
				found = true
				requireContentPath(t, "ListSchedules", s.Options.ContentPath, contentPath)
			}
		}
		if !found {
			t.Fatalf("ListSchedules に programId=%d が含まれない", programID)
		}
	})

	// 並走する reconciler パスの後着 POST は既存の schedule を上書きせず失敗する。mirakctest の
	// fake はこの挙動に合わせてある（docs/data/jobs.md §重複抑止と並走の限界）。
	t.Run("DuplicateCreateRejected", func(t *testing.T) {
		_, err := client.CreateSchedule(ctx, mirakc.ScheduleInput{
			ProgramID: programID,
			Options:   mirakc.Options{ContentPath: strPtr("conformance/duplicate.ts"), Priority: 2},
		})
		requireAPIStatus(t, "既存 schedule への CreateSchedule", err, 400)
		got, err := client.GetSchedule(ctx, programID)
		if err != nil {
			t.Fatalf("GetSchedule: %v", err)
		}
		if got.Options.Priority != 1 {
			t.Fatalf("拒否された CreateSchedule の後の priority = %d、元の 1 のはず（上書きされている）", got.Options.Priority)
		}
	})

	t.Run("DeleteMissingScheduleNotFound", func(t *testing.T) {
		missing := programid.ComposeProgramID(fixture.NetworkID, fixture.ServiceID, fixture.FollowingEventID)
		requireAPIStatus(t, "無い schedule への DeleteSchedule", client.DeleteSchedule(ctx, missing), 404)
	})

	recordID := harness.WaitForRecord(t, ctx, client, programID)
	harness.WaitForRecordingStatus(t, ctx, client, recordID, "recording", harness.RecordingStartTimeout)

	// 受け入れ項目 3-4「録画中」: content が定まらない間は Content-Length を返さない。
	t.Run("RecordingInProgress", func(t *testing.T) {
		rec, err := client.GetRecord(ctx, recordID)
		if err != nil {
			t.Fatalf("GetRecord: %v", err)
		}
		if rec.Recording.Status != "recording" {
			// EventDuration は 30 秒あり、この時点はまだその序盤のはずだが、2 つの
			// 別原因で早期に status が進みうる。区別できるよう番組の startAt からの
			// 経過を添える:
			//   - フィクスチャが壊れている（EIT p/f が読めない等）→ 経過は EventDuration
			//     よりずっと小さいはず
			//   - EPG のスナップショットが古い --- fixture.NewConfig は呼び出しのたびに
			//     EventStart を作り直すので、同じ 1 本のチューナーを取り合う
			//     scan-services/sync-clocks/update-schedules が直列化されて更新間隔が
			//     延びると（実測 7〜10 秒）、CreateSchedule 時点の startAt は数秒〜
			//     十数秒古いことがある。経過が EventDuration に近ければこちらが濃厚
			age := "unknown"
			if rec.Program.StartAt != nil {
				age = time.Since(rec.Program.StartAt.Time()).String()
			}
			t.Fatalf("この時点で録画中のはずが status=%s だった（番組 startAt からの経過=%s、"+
				"EventDuration=%s）。経過が EventDuration に近ければ EPG スナップショットが古かっただけ、"+
				"大きく下回るならフィクスチャが壊れている疑いがある",
				rec.Recording.Status, age, fixture.EventDuration)
		}

		if rec.Content.Length == nil {
			t.Fatalf("録画中なのに GetRecord の Content.Length が nil。ingest の進捗分母として非 nil のはず（docs/recording/ingest-followup.md §5.6）")
		}
		firstLen := *rec.Content.Length

		// **Client は offset 0 でも Range を送る**ので、録画中の応答は常に
		// 「リクエスト時点のサイズまでの差分」= 206 + 具体的な Content-Length である
		// （実測: `content-range: bytes 1-114687/*` のように total は `*` でも
		// `content-length: 114687` は具体値）。「Range なしの GET は録画中
		// Content-Length を返さない（`transfer-encoding: chunked`）」という mirakc の
		// もう 1 つの挙動は、Client が Range を常に送るようになったためここからは
		// 観測できない（`ContentSource::new` の `(None, Recording) => tail -f` 分岐で、
		// ingest が意図的に使わない経路）。判定を残すなら生の HTTP が要るが、それは
		// 「Client の契約を判定する」というこのスイートの前提から外れる。
		//
		// content がまだ 0 バイトの間は 204 になる（実測: 204 が 1.96 秒で 19 連続）。
		// この窓はここより後ろに時間のかかる処理を置くと通り過ぎてしまうので、この節は
		// 「録画中」検出直後に置く。Go の http.Response.ContentLength は Content-Length
		// ヘッダの有無だけで決まる（無ければ -1）ので、Client の戻り値だけで判定できる。
		length, err := streamContentLengthDuringRecording(t, ctx, client, recordID, 0)
		if err != nil {
			t.Errorf("StreamRecord(offset=0)（録画中）: %v", err)
		} else if length < 0 {
			t.Errorf("録画中の StreamRecord(offset=0) の Content-Length = %d、Range 付きなら定まるはず", length)
		}

		// 変異「StreamRecord が offset 0 で Range を送らない」はここで落ちる:
		// Range なしだと録画中の GET は `tail -f` 経路になり Content-Length を
		// 返さない（負値になる）。
		//
		// offset>0 も同じく 206 + 具体値である。206 を返さない（= Range が届いて
		// いない）と Client 内の checkStatus(206) が失敗するので、Range ヘッダを
		// 落とす変異はここでも検出できる。
		rangedLength, err := streamContentLengthDuringRecording(t, ctx, client, recordID, 1)
		if err != nil {
			t.Errorf("StreamRecord(offset=1)（録画中）: %v（Range が届いていない）", err)
		} else if rangedLength < 0 {
			t.Errorf("録画中の StreamRecord(offset=1) の Content-Length = %d、Range 付きなら定まるはず", rangedLength)
		}

		// 罠: HEAD は録画完了後にしか打たないのが普通だが（`checkRecordStream`）、ここでは
		// あえて録画中に叩いて「長さを返さない」ことそのものを確定する。HEAD には
		// streamContentLengthDuringRecording のような 204 リトライが無いので、content が
		// 0 バイトの窓を確実に抜けている（= 上の offset=0 の StreamRecord が既に成功した）
		// あとに置く --- 通常は「録画中」検出直後から数百 ms 以内に埋まる窓だが、
		// ここで直接叩くと同じ窓に負けて 204 になりうる（実測）。
		if headLen, err := client.HeadRecordStream(ctx, recordID); err != nil {
			t.Errorf("HeadRecordStream（録画中）: %v", err)
		} else if headLen >= 0 {
			t.Errorf("録画中の HeadRecordStream の Content-Length = %d、録画中は不明（負値）のはず", headLen)
		}

		// 受け入れ項目 4 の前半（divergence a）: `GetRecord` の `content.length` は
		// 録画中も非 nil で、時間とともに増える（`docs/recording/ingest-followup.md` §5.6 の
		// 進捗分母 `record_sync.content_length` がこれに依存する）。
		//
		// 実測: mirakc はこの値を 32768 バイト刻み・約 2.28 秒周期でしか進めない。固定
		// sleep（例えば 2 秒）だと窓を外して増加を見逃すことがある（実測で 12% 相当）ので、
		// 増えるまでポーリングする（3 周期分の余裕を見て 8 秒。この節はこの節より後ろに
		// 他の判定を置かないので、待っても他の判定の窓を潰さない）。GetRecord のエラーや
		// nil への逆戻りは、それ自体が退行なので飲み込まずに即 Fatal にする。
		deadline := time.Now().Add(8 * time.Second)
		for {
			rec2, err := client.GetRecord(ctx, recordID)
			if err != nil {
				t.Fatalf("GetRecord（Content.Length の増加待ち）: %v", err)
			}
			if rec2.Content.Length == nil {
				t.Fatalf("録画中に Content.Length が nil に戻った（%d だったはず）", firstLen)
			}
			if *rec2.Content.Length > firstLen {
				break
			}
			if time.Now().After(deadline) {
				t.Errorf("録画中に Content.Length が %d から 8 秒経っても増えなかった", firstLen)
				break
			}
			time.Sleep(300 * time.Millisecond)
		}
	})

	harness.WaitForRecordingStatus(t, ctx, client, recordID, "finished", harness.RecordingFinishTimeout)

	// 受け入れ項目 2 後半: 同一 record の record-saved が録画中に複数回来る。
	// SSE は録画開始前から張ってあるので、ここまでに届いたぶんを数える。
	t.Run("RecordSavedFiresMultipleTimes", func(t *testing.T) {
		saved := drainFor(events, 2*time.Second)
		count := countRecordSaved(saved, recordID)
		// この件数はライフサイクル全体（作成〜finished）での合計であって「録画中」に
		// 限っていない。`Subscribe` は切断時に自動再接続する（sse.go）ので、途中で
		// 再接続が起きれば接続時の再送 1 件が混ざりうる --- しきい値ちょうどで通ったときは
		// この可能性を疑う。実測件数は毎回ログしておく。
		t.Logf("record-saved(id=%s) の観測件数 = %d", recordID, count)
		if count < 2 {
			t.Errorf("録画のライフサイクル中に届いた record-saved(id=%s) は %d 件。"+
				"複数回来る前提（docs/recording/watcher.md §3.3 (a)）が崩れている", recordID, count)
		}
	})

	// 受け入れ項目 2 前半: /events に接続すると既存 record の record-saved が再送される。
	// DeleteRecord（次のサブテスト）より前に確認する必要がある --- 削除後は再送する record が
	// 無くなる。
	t.Run("RecordSavedResentOnConnect", func(t *testing.T) {
		reconnectEvents := make(chan mirakc.Event, 64)
		reconnectCtx, cancel := context.WithTimeout(ctx, 5*time.Second)
		defer cancel()
		go func() { _ = client.Subscribe(reconnectCtx, reconnectEvents, nil) }()
		received := drainFor(reconnectEvents, 4*time.Second)
		if countRecordSaved(received, recordID) < 1 {
			t.Errorf("接続直後に record-saved(id=%s) が再送されなかった（docs/recording/watcher.md §3.3 (b)）", recordID)
		}
	})

	// 受け入れ項目 3「完了後」: HEAD の Content-Length・Range 再開・content.sha256・
	// DeleteRecord(purge=true) による content 削除。
	t.Run("CompletedRecordStreamAndDelete", func(t *testing.T) {
		rec, err := client.GetRecord(ctx, recordID)
		if err != nil {
			t.Fatalf("GetRecord: %v", err)
		}
		// フィクスチャの EventStart は呼び出しのたびに作り直されるので（fixture.NewConfig の
		// コメント参照）、mirakc が実際に録画した長さは EventDuration そのものではなく
		// EventDuration からスナップショットの古さを引いたものになる（実測で 16〜24 秒ほど）。
		// ミステリーにしないためにここで観測値を出しておく。
		if rec.Recording.Duration != nil {
			t.Logf("mirakc が観測した録画時間 = %dms（EventDuration = %s）", *rec.Recording.Duration, fixture.EventDuration)
		}
		if rec.Content.Length == nil || *rec.Content.Length == 0 {
			t.Fatalf("完了後の Content.Length = %s、非ゼロのはず", ptrStr(rec.Content.Length))
		}
		wantLen := int64(*rec.Content.Length)

		// 原本の形式の権威は content.type である（docs/recording/ingest.md「原本の形式の権威」）。
		// ingest が TS と解決できない値を返す版では、全ての録画が取り込まれずにエッジに残る。
		t.Logf("完了後の content.type = %q", rec.Content.Type)
		if format, err := originalformat.FromContentType(rec.Content.Type); err != nil {
			t.Errorf("完了後の content.type = %q を原本の形式に解決できない: %v", rec.Content.Type, err)
		} else if format != originalformat.TS {
			t.Errorf("完了後の content.type = %q の形式 = %q、TS のはず", rec.Content.Type, format)
		}

		// 変異「HeadRecordStream の返り値を固定する」はここで落ちる: 固定値は
		// GetRecord が返す実際の長さと一致しない。
		headLen, err := client.HeadRecordStream(ctx, recordID)
		if err != nil {
			t.Fatalf("HeadRecordStream: %v", err)
		}
		if headLen != wantLen {
			t.Fatalf("HeadRecordStream の Content-Length = %d、"+
				"GetRecord の Content.Length = %d と食い違う", headLen, wantLen)
		}

		full, fullLen, err := client.StreamRecord(ctx, recordID, 0)
		if err != nil {
			t.Fatalf("StreamRecord(offset=0): %v", err)
		}
		hasher := sha256.New()
		n, err := io.Copy(hasher, full)
		_ = full.Close()
		if err != nil {
			t.Fatalf("reading full stream: %v", err)
		}
		if n != wantLen {
			t.Errorf("StreamRecord(offset=0) で読めたバイト数 = %d、want %d", n, wantLen)
		}
		// 完了後は録画中と違って Content-Length ヘッダが具体値になる（実 mirakc で確認した）。
		// 録画中のような「不明でもよい」猶予はない。
		if fullLen != wantLen {
			t.Errorf("StreamRecord(offset=0) の Content-Length = %d、want %d", fullLen, wantLen)
		}
		if rec.Content.Sha256 == nil {
			t.Log("完了後の content.sha256 は null / 欠落。worker は SHA-256 照合をスキップする")
		} else {
			actualSHA256 := hex.EncodeToString(hasher.Sum(nil))
			if actualSHA256 != *rec.Content.Sha256 {
				t.Errorf("content.sha256 = %q、StreamRecord の SHA-256 = %q と不一致", *rec.Content.Sha256, actualSHA256)
			}
		}

		// 変異「StreamRecord の Range ヘッダを落とす」はここで落ちる: Range を送らなければ
		// mirakc は 200 で全量を返すため、Client 内の checkStatus(206) が失敗して
		// *mirakc.APIError になる。
		offset := wantLen / 2
		if offset == 0 {
			offset = 1
		}
		partial, partialLen, err := client.StreamRecord(ctx, recordID, offset)
		if err != nil {
			t.Fatalf("StreamRecord(offset=%d): %v（Range 再開ができていない）", offset, err)
		}
		pn, err := io.Copy(io.Discard, partial)
		_ = partial.Close()
		if err != nil {
			t.Fatalf("reading partial stream: %v", err)
		}
		wantPartial := wantLen - offset
		if pn != wantPartial {
			t.Errorf("StreamRecord(offset=%d) で読めたバイト数 = %d、want %d", offset, pn, wantPartial)
		}
		if partialLen != wantPartial {
			t.Errorf("StreamRecord(offset=%d) の Content-Length = %d、want %d", offset, partialLen, wantPartial)
		}

		result, err := client.DeleteRecord(ctx, recordID, true)
		if err != nil {
			t.Fatalf("DeleteRecord(purge=true): %v", err)
		}
		if !result.RecordRemoved || !result.ContentRemoved {
			t.Fatalf("DeleteRecord(purge=true) = %+v、両方 true のはず", result)
		}
	})
}

// TestDeleteRecordingScheduleStopsRecorder は、録画中の schedule を DeleteSchedule すると録画が
// 止まり、続く CreateSchedule は別の record として途中から録り直すことを判定する。reconciler の
// 再作成（DELETE → POST）が、観測後に録画へ遷移した schedule に届いたときの帰結そのものである
// （docs/recording/reconciler.md §観測から書き込みまでの遷移）。TestRecordLifecycle の録画を
// 途中で止めるので、コンテナを分ける。
func TestDeleteRecordingScheduleStopsRecorder(t *testing.T) {
	dir := harness.TestDir(t)
	tunerBin := harness.BuildFixtureTuner(t, dir)
	container := harness.StartMirakc(t, dir, tunerBin, "")
	client := mirakc.NewClient(container.BaseURL, nil)
	ctx := context.Background()

	serviceID := programid.ServiceID(fixture.NetworkID, fixture.ServiceID)
	programID := programid.ComposeProgramID(fixture.NetworkID, fixture.ServiceID, fixture.EventID)
	harness.WaitForService(t, ctx, client, serviceID)
	harness.WaitForProgram(t, ctx, client, programID)

	input := mirakc.ScheduleInput{
		ProgramID: programID,
		Options:   mirakc.Options{ContentPath: strPtr("conformance/delete-while-recording.ts"), Priority: 1},
	}
	if _, err := client.CreateSchedule(ctx, input); err != nil {
		t.Fatalf("CreateSchedule: %v", err)
	}
	firstID := harness.WaitForRecord(t, ctx, client, programID)
	harness.WaitForRecordingStatus(t, ctx, client, firstID, "recording", harness.RecordingStartTimeout)

	if err := client.DeleteSchedule(ctx, programID); err != nil {
		t.Fatalf("録画中の DeleteSchedule: %v", err)
	}
	// 番組の残り（EventDuration の大半）より十分短い時間で止まることを見る。自然終了を
	// 待って finished になったのでは、止まったことの判定にならない。
	harness.WaitForRecordingStatus(t, ctx, client, firstID, "canceled", 10*time.Second)

	contentPath := "conformance/recreated-while-recording.ts"
	input.Options.ContentPath = &contentPath
	if _, err := client.CreateSchedule(ctx, input); err != nil {
		t.Fatalf("放送中の番組への CreateSchedule（再作成の POST）: %v", err)
	}
	deadline := time.Now().Add(harness.RecordingStartTimeout)
	for {
		records, err := client.ListRecords(ctx)
		if err != nil {
			t.Fatalf("ListRecords: %v", err)
		}
		var ids []string
		for _, r := range records {
			if r.Program.ID == programID {
				ids = append(ids, r.ID)
			}
		}
		if len(ids) >= 2 {
			t.Logf("同じ番組の record = %v（再作成で録画が 2 本に割れた）", ids)
			return
		}
		if time.Now().After(deadline) {
			t.Fatalf("再作成の POST から %s 以内に 2 本目の record が現れなかった（record = %v）", harness.RecordingStartTimeout, ids)
		}
		time.Sleep(300 * time.Millisecond)
	}
}

func strPtr(s string) *string { return &s }

// requireAPIStatus は err が status の *mirakc.APIError であることを求める。
func requireAPIStatus(t *testing.T, label string, err error, status int) {
	t.Helper()
	var apiErr *mirakc.APIError
	if !errors.As(err, &apiErr) || apiErr.StatusCode != status {
		t.Fatalf("%s のエラー = %v、HTTP %d の *mirakc.APIError のはず", label, err, status)
	}
}

// ptrStr は *T を人が読める文字列にする。nil ならそう書く。%v をポインタに直接渡すと
// （非 nil のスカラー型ポインタの場合）中身ではなく 16 進アドレスが出る
// （実測: 「完了後の Content.Length = 0x1092447225e0」）ので、失敗メッセージにはこちらを使う。
func ptrStr[T any](p *T) string {
	if p == nil {
		return "nil"
	}
	return fmt.Sprintf("%v", *p)
}

func requireContentPath(t *testing.T, label string, got *string, want string) {
	t.Helper()
	if got == nil || *got != want {
		t.Fatalf("%s の contentPath = %s、want %q（mirakc が正規化して返している可能性がある）", label, ptrStr(got), want)
	}
}

// drainFor は d の間だけ ch から読み続けて集める。SSE は常時接続なので終端がなく、
// 「今この瞬間までに届いたぶん」を固定時間で区切って観測する以外に集める方法がない。
func drainFor(ch <-chan mirakc.Event, d time.Duration) []mirakc.Event {
	var out []mirakc.Event
	timer := time.NewTimer(d)
	defer timer.Stop()
	for {
		select {
		case e := <-ch:
			out = append(out, e)
		case <-timer.C:
			return out
		}
	}
}

// streamContentLengthDuringRecording は StreamRecord(recordID, offset) を、content が
// まだ 0 バイトで 204 が返る間だけ短い間隔でリトライする。204 のまま 10 秒の猶予が尽きたら
// その 204 の APIError をそのまま返す（呼び出し側が t.Errorf / t.Fatalf にするかを決める。
// ここではログもエラーの握り潰しもしない）。
func streamContentLengthDuringRecording(t *testing.T, ctx context.Context, c *mirakc.Client, recordID string, offset int64) (int64, error) {
	t.Helper()
	deadline := time.Now().Add(10 * time.Second)
	for {
		body, length, err := c.StreamRecord(ctx, recordID, offset)
		if err == nil {
			_ = body.Close()
			return length, nil
		}
		// 204 は Client が ErrRecordNotReady に落とす（録画開始直後の正常な応答で
		// あって接続失敗ではない）。
		if !errors.Is(err, mirakc.ErrRecordNotReady) || !time.Now().Before(deadline) {
			return 0, err
		}
		time.Sleep(100 * time.Millisecond)
	}
}

func countRecordSaved(events []mirakc.Event, recordID string) int {
	count := 0
	for _, e := range events {
		if e.Type != "recording.record-saved" {
			continue
		}
		var data mirakc.RecordSavedData
		if err := json.Unmarshal(e.Data, &data); err != nil {
			continue
		}
		if data.RecordID == recordID {
			count++
		}
	}
	return count
}
