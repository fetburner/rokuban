//go:build conformance

package liverelease

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"testing"
	"time"

	"github.com/fetburner/rokuban/internal/mirakc"
	"github.com/fetburner/rokuban/internal/mirakc/conformance/fixture"
	"github.com/fetburner/rokuban/internal/mirakc/conformance/harness"
	"github.com/fetburner/rokuban/internal/programid"
)

// TestLiveStreamReleaseUnderRecording は、実 mirakc のチューナー解放を測る。
//
// 2 本の fixture tuner を 3 波へ割り当て、A の録画と B のライブストリームで容量を埋める。
// C のライブ要求が 503 になることを確認した後、B の HTTP body を Close して C を一度だけ
// 再要求する。再要求の成功と Close からレスポンスまでの時間を、Issue #677 の
// LiveSession.stop（ctx cancel + done 待ち）の根拠としてログに残す。
func TestLiveStreamReleaseUnderRecording(t *testing.T) {
	dir := harness.TestDir(t)
	tunerBin := harness.BuildFixtureTuner(t, dir)
	container := harness.StartMirakcWithConfig(t, dir, tunerBin, "",
		harness.MirakcLiveReleaseConfigYAML("/fixtures/fixturetuner {{{channel}}}"))
	client := mirakc.NewClient(container.BaseURL, nil)
	ctx := context.Background()

	serviceID := func(siServiceID int) int64 {
		return programid.ServiceID(fixture.NetworkID, siServiceID)
	}
	const (
		recordingService  = 101
		staleLiveService  = 102
		targetLiveService = 103
	)
	for _, siServiceID := range []int{recordingService, staleLiveService, targetLiveService} {
		harness.WaitForService(t, ctx, client, serviceID(siServiceID))
	}

	tuners, err := client.ListTuners(ctx)
	if err != nil {
		t.Fatalf("ListTuners: %v", err)
	}
	if len(tuners) != 2 {
		t.Fatalf("len(ListTuners) = %d, want 2", len(tuners))
	}

	recordingProgramID := programid.ComposeProgramID(fixture.NetworkID, recordingService, fixture.EventID)
	harness.WaitForProgram(t, ctx, client, recordingProgramID)
	if _, err := client.CreateSchedule(ctx, mirakc.ScheduleInput{
		ProgramID: recordingProgramID,
		Options:   mirakc.Options{Priority: 10},
	}); err != nil {
		t.Fatalf("CreateSchedule: %v", err)
	}
	recordID := harness.WaitForRecord(t, ctx, client, recordingProgramID)
	harness.WaitForRecordingStatus(t, ctx, client, recordID, "recording", harness.RecordingStartTimeout)

	stale, err := client.StreamService(ctx, serviceID(staleLiveService), 1)
	if err != nil {
		t.Fatalf("StreamService(stale): %v", err)
	}
	staleClosed := false
	defer func() {
		if !staleClosed {
			_ = stale.Close()
		}
	}()

	// A の録画 + B のライブで 2 本とも使用中なので、異なる波 C は受け付けられない。
	failedCtx, cancel := context.WithTimeout(ctx, 10*time.Second)
	_, err = client.StreamService(failedCtx, serviceID(targetLiveService), 1)
	cancel()
	if err == nil {
		t.Fatalf("StreamService(target) succeeded while recording and stale live stream occupied both tuners")
	}
	var apiErr *mirakc.APIError
	// mirakc 4.0.0-dev.0 reports tuner exhaustion from this endpoint as 404; some
	// compatible versions use 503. Both are upstream rejection and exercise the
	// same release path in rokuban.
	if !errors.As(err, &apiErr) || (apiErr.StatusCode != http.StatusNotFound && apiErr.StatusCode != http.StatusServiceUnavailable) {
		t.Fatalf("StreamService(target) error = %v, want mirakc capacity response (404 or 503)", err)
	}

	closedAt := time.Now()
	if err := stale.Close(); err != nil {
		t.Fatalf("closing stale live stream: %v", err)
	}
	staleClosed = true

	// mirakc stops the tuner process asynchronously after the HTTP client closes its body.
	// This loop measures that implementation detail; it is deliberately outside rokuban's
	// one-retry policy. The test fails on any error other than the same capacity response.
	var target io.ReadCloser
	var attempts int
	releaseDeadline := time.Now().Add(5 * time.Second)
	for attempts = 1; time.Now().Before(releaseDeadline); attempts++ {
		retryCtx, cancel := context.WithTimeout(ctx, 500*time.Millisecond)
		target, err = client.StreamService(retryCtx, serviceID(targetLiveService), 1)
		cancel()
		if err == nil {
			break
		}
		var retryErr *mirakc.APIError
		capacityError := errors.As(err, &retryErr) &&
			(retryErr.StatusCode == http.StatusNotFound || retryErr.StatusCode == http.StatusServiceUnavailable)
		if !capacityError && !errors.Is(err, context.DeadlineExceeded) {
			t.Fatalf("StreamService(target) after stale Close: %v", err)
		}
		target = nil
		time.Sleep(100 * time.Millisecond)
	}
	if target == nil {
		t.Fatalf("StreamService(target) did not recover within %s after stale Close", 5*time.Second)
	}
	defer func() { _ = target.Close() }()

	t.Logf("mirakc live tuner release: 2 tuners + 1 recording, Close -> next live response = %s (%d attempt(s))",
		time.Since(closedAt), attempts)
}

// logTunerUsers は GET /api/tuners の利用者を t.Log に残す（観測用。判定には使わない）。
func logTunerUsers(t *testing.T, baseURL, label string) {
	t.Helper()
	resp, err := http.Get(baseURL + "/api/tuners")
	if err != nil {
		t.Logf("%s: GET /api/tuners: %v", label, err)
		return
	}
	defer func() { _ = resp.Body.Close() }()
	var tuners []struct {
		Index   int  `json:"index"`
		IsUsing bool `json:"isUsing"`
		Users   []struct {
			ID       string `json:"id"`
			Priority int    `json:"priority"`
		} `json:"users"`
	}
	if err := json.NewDecoder(resp.Body).Decode(&tuners); err != nil {
		t.Logf("%s: decode /api/tuners: %v", label, err)
		return
	}
	t.Logf("%s: %+v", label, tuners)
}

// TestLiveStreamSameServiceSharesTuner は、同じサービスを 2 本開いたときに mirakc が
// チューナーを 1 本で共有するかを測る。
//
// 手順: 102 を 2 本開く。その後に 103（別の波）が開くこと（2 本で 1 台しか使わない）を
// 確かめる。最後に 101（3 つ目の波）を要求し、2 台とも使用中で拒まれることを確かめる。
// 拒まれれば、102 の 2 本は 1 台に収まっており、2 台が埋まっている。
//
// 観測値（この構成・この mirakc 版）: 102 の 2 本の後に 103 が開いた。3 つ目の波（101）は、
// conformance の harness では 2 回とも開いた（判定が失敗する）。同じ手順を手元の
// 偽チューナーの mirakc に当てた 1 回では 404 で拒まれた。この差は未解明である。
// docs/api/media/live.md の「チューナーの共有」は、確定している 102 の 2 本の共有だけを書く。
func TestLiveStreamSameServiceSharesTuner(t *testing.T) {
	dir := harness.TestDir(t)
	tunerBin := harness.BuildFixtureTuner(t, dir)
	container := harness.StartMirakcWithConfig(t, dir, tunerBin, "",
		harness.MirakcLiveReleaseConfigYAML("/fixtures/fixturetuner {{{channel}}}"))
	client := mirakc.NewClient(container.BaseURL, nil)
	ctx := context.Background()

	serviceID := func(siServiceID int) int64 {
		return programid.ServiceID(fixture.NetworkID, siServiceID)
	}
	const (
		sharedLiveService = 102
		otherWaveService  = 103
		thirdWaveService  = 101
	)
	for _, siServiceID := range []int{sharedLiveService, otherWaveService, thirdWaveService} {
		harness.WaitForService(t, ctx, client, serviceID(siServiceID))
	}

	first, err := client.StreamService(ctx, serviceID(sharedLiveService), 1)
	if err != nil {
		t.Fatalf("StreamService(first): %v", err)
	}
	defer func() { _ = first.Close() }()
	second, err := client.StreamService(ctx, serviceID(sharedLiveService), 1)
	if err != nil {
		t.Fatalf("StreamService(second, same service): %v", err)
	}
	defer func() { _ = second.Close() }()
	logTunerUsers(t, container.BaseURL, "after 102 x2")

	// 102 の 2 本の後も 103 が開く。開かなければ 102 の 2 本は 2 台を使っている。
	otherCtx, cancelOther := context.WithTimeout(ctx, 10*time.Second)
	other, err := client.StreamService(otherCtx, serviceID(otherWaveService), 1)
	cancelOther()
	if err != nil {
		t.Fatalf("StreamService(other wave) after two streams of service %d: %v; the two streams must share one tuner", sharedLiveService, err)
	}
	defer func() { _ = other.Close() }()
	logTunerUsers(t, container.BaseURL, "after 103")

	// 2 台とも使用中（102 と 103）なので、3 つ目の波 101 は拒まれる。
	probeCtx, cancelProbe := context.WithTimeout(ctx, 10*time.Second)
	probe, err := client.StreamService(probeCtx, serviceID(thirdWaveService), 1)
	cancelProbe()
	logTunerUsers(t, container.BaseURL, "after 101 probe")
	if err == nil {
		_ = probe.Close()
		t.Fatalf("StreamService(third wave, service %d) opened while service %d (two streams) and service %d occupied both tuners; the tuner count is not what the test assumed",
			thirdWaveService, sharedLiveService, otherWaveService)
	}
	var apiErr *mirakc.APIError
	if !errors.As(err, &apiErr) || (apiErr.StatusCode != http.StatusNotFound && apiErr.StatusCode != http.StatusServiceUnavailable) {
		t.Fatalf("StreamService(third wave) error = %v, want mirakc capacity response (404 or 503)", err)
	}
	t.Logf("mirakc same-service tuner sharing: 2 streams on service %d; other wave (service %d) opened; third wave (service %d) rejected with HTTP %d",
		sharedLiveService, otherWaveService, thirdWaveService, apiErr.StatusCode)
}
