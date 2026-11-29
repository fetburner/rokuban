package contracttest

import (
	"context"
	"strings"
	"testing"
)

// TestReservationModelCoverage は、固定 seed の操作列をモデルだけで流し、各種の出来事が起きることを確かめる。
// 起きない出来事があれば、そのモデルの検査は空虚になりうるので、seed 数か重みを直す。
func TestReservationModelCoverage(t *testing.T) {
	ctx := context.Background()
	coverage := map[string]int{}
	for _, seed := range reservationModelSeeds {
		ops := generateReservationModelOps(seed)
		actual := newReservationModel()
		if report := checkReservationModelOps(ctx, "seed", actual, ops); report != "" {
			t.Fatalf("model against itself diverged:\n%s", report)
		}
		for k, v := range actual.coverage {
			coverage[k] += v
		}
	}
	for _, want := range []string{
		"ok PutIntent", "ok DeleteIntent", "ok PatchOverrides", "ok DeleteOverrides",
		"missing write rejected", "missing delete", "rejected PatchOverrides", "row removed by patch",
		"noop DeleteIntent", "noop DeleteOverrides", "other site write", "duplicate PutIntent",
		"empty PatchOverrides",
	} {
		if coverage[want] == 0 {
			t.Errorf("coverage %q = 0 over all seeds; the operation sequences do not exercise it", want)
		}
	}
}

// deviatingReservationModel は、観測を 1 回だけ食い違わせるモデルである。
// 観測は初期状態が 0 回目、手ごとに 1 回ずつ呼ばれる。at 回目の観測の B に mutate を当てる。at < 0 なら食い違わせない。
type deviatingReservationModel struct {
	*reservationModel
	at       int
	observed int
	mutate   func(*reservationModelObservation)
}

func (d *deviatingReservationModel) observe(ctx context.Context) (reservationModelSnapshot, error) {
	snap, err := d.reservationModel.observe(ctx)
	if err != nil {
		return snap, err
	}
	if d.observed == d.at {
		b := snap.Programs[ReservationModelProgramB]
		d.mutate(&b)
		snap.Programs[ReservationModelProgramB] = b
	}
	d.observed++
	return snap, nil
}

// retitledReservationModel は、すべての観測で仕込みのスナップショット値を別の値に置く。
// モデルがこの値を自分の定数として持たず、仕込み後の観測から取り込むことを確かめる。
type retitledReservationModel struct {
	*reservationModel
}

func (r *retitledReservationModel) observe(ctx context.Context) (reservationModelSnapshot, error) {
	snap, err := r.reservationModel.observe(ctx)
	if err != nil {
		return snap, err
	}
	for name, obs := range snap.Programs {
		if obs.Found {
			obs.Title = "another fixture title"
			obs.DurationMs = 900000
			snap.Programs[name] = obs
		}
	}
	return snap, nil
}

// TestReservationModelFollowsFixtureSnapshot は、スナップショットの値を fixture が決めても、
// 食い違いと見なさないことを確かめる（値は仕込み後の最初の観測から取り込む）。
func TestReservationModelFollowsFixtureSnapshot(t *testing.T) {
	ctx := context.Background()
	ops := []ReservationModelOp{
		{Kind: "PutIntent", Program: "A", Action: "record"},
		{Kind: "PatchOverrides", Program: "B", Set: []ReservationModelSet{{Field: "priority", Value: 3}}},
	}
	retitled := &retitledReservationModel{reservationModel: newReservationModel()}
	if report := checkReservationModelOps(ctx, "seed=98", retitled, ops); report != "" {
		t.Fatalf("a stub with other fixture snapshot values diverged:\n%s", report)
	}
}

// TestReservationModelFailureReport は、食い違いの報告が seed・手の番号・操作列を含むことを確かめる。
// 報告は DB 実行と同じ checkReservationModelOps が作る。同じスタブを食い違わせなければ報告は空になる。
func TestReservationModelFailureReport(t *testing.T) {
	ctx := context.Background()
	ops := []ReservationModelOp{
		{Kind: "PutIntent", Program: "A", Action: "record"},
		{Kind: "PatchOverrides", Program: "B", Set: []ReservationModelSet{{Field: "priority", Value: 3}}},
		{Kind: "DeleteOverrides", Program: "B"},
	}

	clean := &deviatingReservationModel{reservationModel: newReservationModel(), at: -1}
	if report := checkReservationModelOps(ctx, "seed=99", clean, ops); report != "" {
		t.Fatalf("an unperturbed stub diverged:\n%s", report)
	}

	// 観測の 0 回目は初期状態、k 回目は k 手目の後なので、at=2 は 2 手目の後の観測を食い違わせる。
	broken := &deviatingReservationModel{reservationModel: newReservationModel(), at: 2, mutate: func(b *reservationModelObservation) {
		b.Overrides = nil
	}}
	report := checkReservationModelOps(ctx, "seed=99", broken, ops)
	if report == "" {
		t.Fatal("a stub that drops program B's overrides at step 2 passed")
	}
	for _, want := range []string{
		"seed=99",
		"at step 2 of 3",
		`{Kind: "PatchOverrides", Program: "B", Set: []contracttest.ReservationModelSet{{Field: "priority", Value: 3}}}`,
		"[]contracttest.ReservationModelOp{",
		"program B",
	} {
		if !strings.Contains(report, want) {
			t.Errorf("report missing %q:\n%s", want, report)
		}
	}
	if strings.Contains(report, `{Kind: "DeleteOverrides"`) {
		t.Errorf("report includes the operation after the failing step:\n%s", report)
	}
}

// TestReservationModelFailureReportTitle は、スナップショットの値（Title）だけが食い違うときも、
// 失敗の手と Title を報告することを確かめる。
func TestReservationModelFailureReportTitle(t *testing.T) {
	ctx := context.Background()
	ops := []ReservationModelOp{
		{Kind: "PutIntent", Program: "A", Action: "record"},
		{Kind: "PatchOverrides", Program: "B", Set: []ReservationModelSet{{Field: "priority", Value: 3}}},
	}
	// 観測 1 回目は 1 手目の後。そこだけ B の Title を変える。
	stub := &deviatingReservationModel{reservationModel: newReservationModel(), at: 1, mutate: func(b *reservationModelObservation) {
		b.Title = "other title"
	}}
	report := checkReservationModelOps(ctx, "seed=97", stub, ops)
	if report == "" {
		t.Fatal("a stub that changes program B's title after step 1 passed")
	}
	for _, want := range []string{"at step 1 of 2", "program B", "Title:other title"} {
		if !strings.Contains(report, want) {
			t.Errorf("report missing %q:\n%s", want, report)
		}
	}
}
