package worker

import (
	"bytes"
	"context"
	"errors"
	"log/slog"
	"strings"
	"testing"

	promtestutil "github.com/prometheus/client_golang/prometheus/testutil"

	"github.com/fetburner/rokuban/internal/config"
	"github.com/fetburner/rokuban/internal/jobq"
	"github.com/fetburner/rokuban/internal/jobs"
	"github.com/fetburner/rokuban/internal/metrics"
	"github.com/fetburner/rokuban/internal/store"
	"github.com/fetburner/rokuban/internal/storemarker"
	"github.com/fetburner/rokuban/internal/testutil"
)

// recordingStoreWorker は、どの置き場のワーカーが呼ばれたかを記録する。
type recordingStoreWorker struct {
	store string
	calls *[]string
}

func (w recordingStoreWorker) Work(context.Context, jobs.EncodeJobArgs) error {
	*w.calls = append(*w.calls, w.store)
	return nil
}

func newTestEncodeRoute(t *testing.T, calls *[]string, stores ...string) *storeRoute[jobs.EncodeJobArgs] {
	perStore := make(map[string]*StoreWorkerConfig, len(stores))
	for _, name := range stores {
		perStore[name] = &StoreWorkerConfig{Mount: testMountedStore(name, "")}
	}
	return newStoreRoute("encode", mustTestMountSetNames(t, stores...), perStore, func(d *StoreWorkerConfig) jobq.Worker[jobs.EncodeJobArgs] {
		return recordingStoreWorker{store: d.Mount.Name, calls: calls}
	})
}

// 置き場で修飾したキューのジョブは、Args の置き場に束ねたワーカーだけが実行する。
func TestStoreRouteRunsTheWorkerBoundToTheJobsStore(t *testing.T) {
	t.Parallel()
	var calls []string
	route := newTestEncodeRoute(t, &calls, "tokyo", "takamatsu")
	testutil.RequireNoError(t, route.Work(context.Background(), jobs.EncodeJobArgs{Store: "takamatsu", RecordingID: 1, Profile: "p"}), "Work")
	testutil.RequireNoError(t, route.Work(context.Background(), jobs.EncodeJobArgs{Store: "tokyo", RecordingID: 2, Profile: "p"}), "Work")
	if got, want := strings.Join(calls, ","), "takamatsu,tokyo"; got != want {
		t.Fatalf("workers called = %s, want literal %s", got, want)
	}
}

// マウントしていない置き場のジョブは、ファイルシステムに触れる前に失敗にし、メトリクスを出す。
func TestStoreRouteFailsAndCountsAJobForAnUnmountedStore(t *testing.T) {
	var calls []string
	route := newTestEncodeRoute(t, &calls, "tokyo")
	before := promtestutil.ToFloat64(metrics.StoreRouteMismatches.WithLabelValues("encode", "takamatsu"))
	err := route.Work(context.Background(), jobs.EncodeJobArgs{Store: "takamatsu", RecordingID: 1, Profile: "p"})
	if err == nil || !strings.Contains(err.Error(), `store "takamatsu" is not among this worker's mounted stores [tokyo]`) {
		t.Fatalf("Work error = %v, want a mounted-store mismatch naming takamatsu and [tokyo]", err)
	}
	if len(calls) != 0 {
		t.Fatalf("a worker ran for an unmounted store: %v", calls)
	}
	if got := promtestutil.ToFloat64(metrics.StoreRouteMismatches.WithLabelValues("encode", "takamatsu")); got != before+1 {
		t.Fatalf("mismatch counter = %v, want %v", got, before+1)
	}
}

func TestStoreRouteDoesNotBuildWorkersFromMismatchedOrExtraStoreConfigs(t *testing.T) {
	t.Parallel()
	mounts := []storemarker.MountedStore{
		testMountedStore("tokyo", "/mounted/tokyo"),
		testMountedStore("nagoya", "/mounted/nagoya"),
	}
	stores := map[string]*StoreWorkerConfig{
		"tokyo":  {Mount: testMountedStore("tokyo", "/different/tokyo")},
		"nagoya": {Mount: mounts[1]},
		"osaka":  {Mount: testMountedStore("osaka", "/extra/osaka")},
	}
	var built, called []string
	route := newStoreRoute("encode", mustTestMountSet(t, mounts...), stores, func(scoped *StoreWorkerConfig) jobq.Worker[jobs.EncodeJobArgs] {
		built = append(built, scoped.Mount.Name)
		return recordingStoreWorker{store: scoped.Mount.Name, calls: &called}
	})
	if got, want := strings.Join(built, ","), "nagoya"; got != want {
		t.Fatalf("built workers = %q, want only matching mount %q", got, want)
	}
	if err := route.Work(context.Background(), jobs.EncodeJobArgs{Store: "nagoya", RecordingID: 1, Profile: "p"}); err != nil {
		t.Fatalf("Work(nagoya): %v", err)
	}
	for _, name := range []string{"tokyo", "osaka"} {
		if err := route.Work(context.Background(), jobs.EncodeJobArgs{Store: name, RecordingID: 2, Profile: "p"}); err == nil {
			t.Errorf("Work(%s) succeeded, want route rejection", name)
		}
	}
	if got, want := strings.Join(called, ","), "nagoya"; got != want {
		t.Fatalf("called workers = %q, want only matching mount %q", got, want)
	}
}

// 空の置き場（投入側の選び損ね）はどの置き場の名前にも一致しない。
func TestStoreRouteRejectsAnEmptyStore(t *testing.T) {
	t.Parallel()
	var calls []string
	route := newTestEncodeRoute(t, &calls, "tokyo")
	if err := route.Work(context.Background(), jobs.EncodeJobArgs{RecordingID: 1, Profile: "p"}); err == nil || len(calls) != 0 {
		t.Fatalf("Work error = %v, calls = %v; want an error and no worker call", err, calls)
	}
}

type fixedStoreChooser struct{ name string }

func (c fixedStoreChooser) DesiredOriginalStoreAtIngest(context.Context, string) (string, error) {
	return c.name, nil
}

type ingestRecorder struct {
	store string
	calls *[]string
}

func (w ingestRecorder) Work(context.Context, jobs.IngestJobArgs) error {
	*w.calls = append(*w.calls, w.store)
	return nil
}

func newTestIngestRoute(t *testing.T, calls *[]string, names []string, chooser store.IngestStoreChooser, policy config.StorageConfig) *storeRoute[jobs.IngestJobArgs] {
	t.Helper()
	stores := make(map[string]*StoreWorkerConfig, len(names))
	mounts := make([]storemarker.MountedStore, len(names))
	for i, name := range names {
		mount := testMountedStore(name, "")
		mounts[i] = mount
		stores[name] = &StoreWorkerConfig{Mount: mount}
	}
	return newIngestRoute(ingestRouteConfig{
		mounts: mustTestMountSet(t, mounts...), stores: stores, chooser: chooser, storagePolicy: policy,
	}, func(scoped *StoreWorkerConfig) jobq.Worker[jobs.IngestJobArgs] {
		return ingestRecorder{store: scoped.Mount.Name, calls: calls}
	})
}

// fallback の destination は記録し、desired を使える場合は fallback のログを出さない。
func TestIngestRouteLogsFallbackDestination(t *testing.T) {
	policy := config.StorageConfig{
		Stores:    map[string]config.StoreConfig{"tokyo": {Kind: "fs"}, "nagoya": {Kind: "fs"}},
		Originals: []config.OriginalStoreRule{{Store: "nagoya"}},
		Derived:   "tokyo",
	}
	tests := []struct {
		name    string
		chosen  string
		mounted []string
		want    string
		fields  []string
	}{
		{
			name:    "desired store is not mounted",
			chosen:  "nagoya",
			mounted: []string{"tokyo"},
			want:    "tokyo",
			fields:  []string{"level=WARN", "desired_store=nagoya", "actual_store=tokyo"},
		},
		{
			name:    "rules select no store",
			mounted: []string{"tokyo"},
			want:    "tokyo",
			fields:  []string{"level=WARN", `desired_store=""`, "actual_store=tokyo"},
		},
		{
			name:    "desired store is mounted",
			chosen:  "nagoya",
			mounted: []string{"tokyo", "nagoya"},
			want:    "nagoya",
		},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			var logs bytes.Buffer
			previous := slog.Default()
			slog.SetDefault(slog.New(slog.NewTextHandler(&logs, nil)))
			t.Cleanup(func() { slog.SetDefault(previous) })
			var calls []string
			route := newTestIngestRoute(t, &calls, tt.mounted, fixedStoreChooser{tt.chosen}, policy)
			testutil.RequireNoError(t, route.Work(context.Background(), jobs.IngestJobArgs{Site: "home", RecordID: "r"}), "Work")
			if got := strings.Join(calls, ","); got != tt.want {
				t.Fatalf("ingest wrote to %q, want literal %q", got, tt.want)
			}
			if len(tt.fields) == 0 {
				if got := logs.String(); got != "" {
					t.Fatalf("logs = %q, want no fallback log", got)
				}
				return
			}
			for _, field := range tt.fields {
				if !strings.Contains(logs.String(), field) {
					t.Errorf("log %q does not include %q", logs.String(), field)
				}
			}
		})
	}
}

// ingest は、規則に合う置き場がマウント済みならそこへ、そうでなければ --stores の順で先頭のマウント済みの置き場へ書く。
func TestIngestRouteChoosesTheMountedStoreTheRulesSelect(t *testing.T) {
	t.Parallel()
	policy := config.StorageConfig{
		Stores:    map[string]config.StoreConfig{"tokyo": {Kind: "fs"}, "takamatsu": {Kind: "fs"}, "nagoya": {Kind: "fs"}},
		Originals: []config.OriginalStoreRule{{Store: "nagoya"}},
		Derived:   "tokyo",
	}
	for _, tc := range []struct {
		name    string
		chosen  string
		mounted []string
		want    string
	}{
		{"rule store is mounted", "takamatsu", []string{"tokyo", "takamatsu"}, "takamatsu"},
		{"rule store is not mounted, first mounted store in --stores order", "nagoya", []string{"tokyo", "takamatsu"}, "tokyo"},
		{"rule evaluates to nothing", "", []string{"tokyo"}, "tokyo"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			var calls []string
			route := newTestIngestRoute(t, &calls, tc.mounted, fixedStoreChooser{tc.chosen}, policy)
			testutil.RequireNoError(t, route.Work(context.Background(), jobs.IngestJobArgs{Site: "home", RecordID: "r"}), "Work")
			if len(calls) != 1 || calls[0] != tc.want {
				t.Fatalf("ingest wrote to %v, want literal [%s]", calls, tc.want)
			}
		})
	}
}

type failingStoreChooser struct{}

func (failingStoreChooser) DesiredOriginalStoreAtIngest(context.Context, string) (string, error) {
	return "", errors.New("rules query failed")
}

// 規則の評価が失敗しても ingest は止まらず、`--stores` の順で先頭のマウント済みの置き場へ書く。
// 名前順では takamatsu が先頭になるので、順序を名前順に戻すとこのテストが落ちる。
func TestIngestRouteFallsBackToTheFirstMountedStoreWhenTheRulesFail(t *testing.T) {
	t.Parallel()
	policy := config.StorageConfig{
		Stores:    map[string]config.StoreConfig{"tokyo": {Kind: "fs"}, "takamatsu": {Kind: "fs"}, "nagoya": {Kind: "fs"}},
		Originals: []config.OriginalStoreRule{{Store: "nagoya"}},
		Derived:   "tokyo",
	}
	var calls []string
	route := newTestIngestRoute(t, &calls, []string{"tokyo", "takamatsu"}, failingStoreChooser{}, policy)
	if err := route.Work(context.Background(), jobs.IngestJobArgs{Site: "home", RecordID: "r"}); err != nil {
		t.Fatalf("Work = %v, want ingest to proceed past a failed store choice", err)
	}
	if got, want := strings.Join(calls, ","), "tokyo"; got != want {
		t.Fatalf("ingest wrote to %s, want literal %s (the first mounted store in --stores order)", got, want)
	}
}
