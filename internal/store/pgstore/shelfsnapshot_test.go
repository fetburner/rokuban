package pgstore

import (
	"context"
	"fmt"
	"reflect"
	"sync"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/fetburner/rokuban/internal/db/dbtest"
	"github.com/fetburner/rokuban/internal/store"
	"github.com/fetburner/rokuban/internal/testutil"
)

// shelfSnapshotHarness は、写しを毎回の集計（Recordings.Shelves）と突き合わせる。
// 写しの数え方は毎回の集計そのものなので、期待値を Go で別に組み立てず、同じ DB の毎回の集計を正とする。
type shelfSnapshotHarness struct {
	t         *testing.T
	ctx       context.Context
	pool      *pgxpool.Pool
	snapshots *ShelfSnapshots
	exact     *Recordings
	listen    *pgx.Conn
}

func newShelfSnapshotHarness(t *testing.T) *shelfSnapshotHarness {
	t.Helper()
	pool := testutil.SetupDB(t)
	ctx := context.Background()
	conn, err := pool.Acquire(ctx)
	if err != nil {
		t.Fatalf("acquiring listen connection: %v", err)
	}
	listen := conn.Hijack()
	t.Cleanup(func() { _ = listen.Close(context.Background()) })
	if _, err := listen.Exec(ctx, "LISTEN "+shelvesDirtyChannel); err != nil {
		t.Fatalf("LISTEN %s: %v", shelvesDirtyChannel, err)
	}
	return &shelfSnapshotHarness{
		t: t, ctx: ctx, pool: pool,
		snapshots: NewShelfSnapshots(pool),
		exact:     NewRecordings(pool, ""),
		listen:    listen,
	}
}

func (h *shelfSnapshotHarness) exec(sql string, args ...any) {
	h.t.Helper()
	if _, err := h.pool.Exec(h.ctx, sql, args...); err != nil {
		h.t.Fatalf("%s: %v", sql, err)
	}
}

// drainDirty は溜まった合図を捨てる。
func (h *shelfSnapshotHarness) drainDirty() {
	h.t.Helper()
	for {
		ctx, cancel := context.WithTimeout(h.ctx, 50*time.Millisecond)
		_, err := h.listen.WaitForNotification(ctx)
		cancel()
		if err != nil {
			if ctx.Err() == nil {
				h.t.Fatalf("waiting for dirty signal: %v", err)
			}
			// 期限切れの待ちは接続を壊すので、張り直す。
			h.relisten()
			return
		}
	}
}

func (h *shelfSnapshotHarness) relisten() {
	h.t.Helper()
	if !h.listen.IsClosed() {
		return
	}
	conn, err := h.pool.Acquire(h.ctx)
	if err != nil {
		h.t.Fatalf("acquiring listen connection: %v", err)
	}
	h.listen = conn.Hijack()
	listen := h.listen
	h.t.Cleanup(func() { _ = listen.Close(context.Background()) })
	if _, err := h.listen.Exec(h.ctx, "LISTEN "+shelvesDirtyChannel); err != nil {
		h.t.Fatalf("LISTEN %s: %v", shelvesDirtyChannel, err)
	}
}

// expectDirty は、直前の書き込みが作り直しの合図を出したことを確かめる。
func (h *shelfSnapshotHarness) expectDirty(step string) {
	h.t.Helper()
	ctx, cancel := context.WithTimeout(h.ctx, 2*time.Second)
	defer cancel()
	if _, err := h.listen.WaitForNotification(ctx); err != nil {
		h.t.Fatalf("%s: no dirty signal: %v", step, err)
	}
	h.drainDirty()
}

func (h *shelfSnapshotHarness) exactShelves() []store.RecordingShelf {
	h.t.Helper()
	shelves, err := h.exact.Shelves(h.ctx, store.RecordingFilter{})
	if err != nil {
		h.t.Fatalf("exact Shelves: %v", err)
	}
	return shelves
}

func (h *shelfSnapshotHarness) snapshotShelves() []store.RecordingShelf {
	h.t.Helper()
	shelves, served, err := h.snapshots.SnapshotShelves(h.ctx, store.RecordingFilter{})
	if err != nil {
		h.t.Fatalf("SnapshotShelves: %v", err)
	}
	if !served {
		h.t.Fatalf("SnapshotShelves did not serve an unfiltered request")
	}
	return shelves
}

func (h *shelfSnapshotHarness) rebuild() {
	h.t.Helper()
	if err := h.snapshots.RebuildShelves(h.ctx); err != nil {
		h.t.Fatalf("RebuildShelves: %v", err)
	}
}

// step は 1 つの変更を当て、次を確かめる。
//   - 変更が毎回の集計を変える（変えない変更では写しの検査にならない）
//   - 変更が作り直しの合図を出す
//   - 作り直すまでは古い写しのまま、作り直すと毎回の集計と全列で一致する
func (h *shelfSnapshotHarness) step(name string, change func()) {
	h.t.Helper()
	before := h.exactShelves()
	if got := h.snapshotShelves(); !reflect.DeepEqual(got, before) {
		h.t.Fatalf("%s: snapshot before the change differs from the exact shelves:\n got %+v\nwant %+v", name, got, before)
	}
	change()
	h.expectDirty(name)
	after := h.exactShelves()
	if reflect.DeepEqual(after, before) {
		h.t.Fatalf("%s: the change did not move the exact shelves: %+v", name, after)
	}
	if got := h.snapshotShelves(); !reflect.DeepEqual(got, before) {
		h.t.Fatalf("%s: snapshot moved before a rebuild:\n got %+v\nwant %+v", name, got, before)
	}
	h.rebuild()
	if got := h.snapshotShelves(); !reflect.DeepEqual(got, after) {
		h.t.Fatalf("%s: rebuilt snapshot differs from the exact shelves:\n got %+v\nwant %+v", name, got, after)
	}
}

// TestShelfSnapshot_FollowsEveryInputInBothDirections は、棚の値を変える事実ごとに、
// 印を付ける向きと外す向きの両方で、写しが作り直しのあと毎回の集計に一致することを確かめる。
// 写しは導出値なので、事実が戻れば写しも戻らなければならない（docs/data/series.md「棚の写し」）。
func TestShelfSnapshot_FollowsEveryInputInBothDirections(t *testing.T) {
	t.Parallel()
	h := newShelfSnapshotHarness(t)
	base := time.Date(2026, 11, 1, 12, 0, 0, 0, time.UTC)

	newRecording := func(title string, startAt time.Time, eventID int32) int64 {
		t.Helper()
		return dbtest.Recording(t, h.pool, func(p *dbtest.RecordingParams) {
			p.Title = title
			p.ProgramStartAt = startAt
			p.EventID = eventID
			p.Status = "finished"
		})
	}
	newPlayable := func(recordingID int64) int64 {
		t.Helper()
		return dbtest.MediaAsset(t, h.pool, recordingID, func(p *dbtest.MediaAssetParams) {
			p.RelPath = fmt.Sprintf("shelf-snapshot/%d.ts", recordingID)
			p.SizeBytes = 100
		})
	}

	a1 := newRecording("作品A #1", base, 1001)
	a2 := newRecording("作品A #2", base.Add(24*time.Hour), 1002)
	b1 := newRecording("作品B #1", base.Add(time.Hour), 1003)
	assetA1 := newPlayable(a1)
	newPlayable(a2)
	newPlayable(b1)

	// まだ一度も作っていない写しは答えない（呼び出し元が毎回集計する）。
	if shelves, served, err := h.snapshots.SnapshotShelves(h.ctx, store.RecordingFilter{}); err != nil || served || shelves != nil {
		t.Fatalf("SnapshotShelves before the first rebuild = %v, %v, %v; want nil, false, nil", shelves, served, err)
	}
	h.drainDirty()
	h.rebuild()

	var c1 int64
	h.step("insert a recording", func() { c1 = newRecording("作品C #1", base.Add(2*time.Hour), 1004) })
	h.step("mark watched", func() { h.exec(`INSERT INTO recording_watched (recording_id) VALUES ($1)`, a1) })
	h.step("unmark watched", func() { h.exec(`DELETE FROM recording_watched WHERE recording_id = $1`, a1) })
	h.step("trash", func() { h.exec(`UPDATE recordings SET deleted_at = now() WHERE id = $1`, a2) })
	h.step("restore", func() { h.exec(`UPDATE recordings SET deleted_at = NULL WHERE id = $1`, a2) })
	h.step("supersede", func() { h.exec(`UPDATE recordings SET superseded_at = now() WHERE id = $1`, b1) })
	h.step("unsupersede", func() { h.exec(`UPDATE recordings SET superseded_at = NULL WHERE id = $1`, b1) })
	h.step("copy leaves active", func() {
		h.exec(`UPDATE media_asset_copies SET state = 'deleting' WHERE media_asset_id = $1`, assetA1)
	})
	h.step("copy returns to active", func() {
		h.exec(`UPDATE media_asset_copies SET state = 'active' WHERE media_asset_id = $1`, assetA1)
	})
	h.step("copy generation leaves the asset's", func() {
		h.exec(`UPDATE media_asset_copies SET generation = 1 WHERE media_asset_id = $1`, assetA1)
	})
	h.step("copy generation returns to the asset's", func() {
		h.exec(`UPDATE media_asset_copies SET generation = 0 WHERE media_asset_id = $1`, assetA1)
	})
	var assetC1 int64
	h.step("asset appears", func() { assetC1 = newPlayable(c1) })
	h.step("asset disappears", func() {
		h.exec(`DELETE FROM media_asset_copies WHERE media_asset_id = $1`, assetC1)
		h.exec(`DELETE FROM media_assets WHERE id = $1`, assetC1)
	})
	h.step("retitle", func() { h.exec(`UPDATE recordings SET title = '作品B 改題 #1' WHERE id = $1`, b1) })
	h.step("title back", func() { h.exec(`UPDATE recordings SET title = '作品B #1' WHERE id = $1`, b1) })
	h.step("move the broadcast", func() {
		h.exec(`UPDATE recordings SET program_start_at = $2 WHERE id = $1`, a1, base.Add(48*time.Hour))
	})
	h.step("move the broadcast back", func() {
		h.exec(`UPDATE recordings SET program_start_at = $2 WHERE id = $1`, a1, base)
	})

	var ruleID int64
	h.step("label rule hit", func() {
		if err := h.pool.QueryRow(h.ctx, `
INSERT INTO label_rules (key, value, keyword) VALUES ('series', '作品群', '作品C') RETURNING id`).Scan(&ruleID); err != nil {
			t.Fatalf("creating label rule: %v", err)
		}
		h.exec(`INSERT INTO label_rule_hits (recording_id, label_rule_id) VALUES ($1, $2)
ON CONFLICT (recording_id) DO UPDATE SET label_rule_id = EXCLUDED.label_rule_id`, c1, ruleID)
	})
	h.step("label rule value", func() { h.exec(`UPDATE label_rules SET value = '別の作品群' WHERE id = $1`, ruleID) })
	h.step("label rule miss", func() { h.exec(`DELETE FROM label_rule_hits WHERE recording_id = $1`, c1) })
	h.step("hard delete", func() { h.exec(`DELETE FROM recordings WHERE id = $1`, c1) })
}

// TestShelfSnapshot_UnchangedColumnsDoNotSignal は、棚に効かない列の更新では作り直しの合図を出さないことを確かめる。
// 録画の状態の書き込みは頻繁なので、合図を出すと作り直しが止まらなくなる。
func TestShelfSnapshot_UnchangedColumnsDoNotSignal(t *testing.T) {
	t.Parallel()
	h := newShelfSnapshotHarness(t)
	id := dbtest.Recording(t, h.pool)
	h.drainDirty()
	h.exec(`UPDATE recordings SET status = 'finished' WHERE id = $1`, id)
	ctx, cancel := context.WithTimeout(h.ctx, 300*time.Millisecond)
	defer cancel()
	if n, err := h.listen.WaitForNotification(ctx); err == nil {
		t.Fatalf("status update signalled a rebuild: %+v", n)
	}
}

// TestShelfSnapshot_FilteredRequestsAreNotServed は、絞り込みのある要求を写しが答えないことを確かめる。
func TestShelfSnapshot_FilteredRequestsAreNotServed(t *testing.T) {
	t.Parallel()
	h := newShelfSnapshotHarness(t)
	for _, f := range []store.RecordingFilter{
		{Q: "作品"},
		{Sites: []string{store.DefaultSite}},
	} {
		shelves, served, err := h.snapshots.SnapshotShelves(h.ctx, f)
		if err != nil || served || shelves != nil {
			t.Fatalf("SnapshotShelves(%+v) = %v, %v, %v; want nil, false, nil (even before the first rebuild)", f, shelves, served, err)
		}
	}
}

// TestShelfSnapshot_EmptyIsBuilt は、録画が 0 件でも作り直せば空の棚として読めることを確かめる。
func TestShelfSnapshot_EmptyIsBuilt(t *testing.T) {
	t.Parallel()
	h := newShelfSnapshotHarness(t)
	h.rebuild()
	shelves := h.snapshotShelves()
	if len(shelves) != 0 {
		t.Fatalf("snapshot of no recordings = %+v, want empty", shelves)
	}
}

// TestShelfSnapshot_RebuildRepairsAndKeepsOneVersion は、写しが壊れても作り直しで直り、
// 作り直しを並べても公開中の版の行だけが残ることを確かめる。
func TestShelfSnapshot_RebuildRepairsAndKeepsOneVersion(t *testing.T) {
	t.Parallel()
	h := newShelfSnapshotHarness(t)
	for i := range 3 {
		dbtest.Recording(t, h.pool, func(p *dbtest.RecordingParams) {
			p.Title = fmt.Sprintf("作品%d #1", i)
		})
	}
	h.rebuild()
	h.exec(`UPDATE recording_shelf_snapshots SET recording_count = recording_count + 100, title = 'broken'`)
	if reflect.DeepEqual(h.snapshotShelves(), h.exactShelves()) {
		t.Fatalf("corrupting the snapshot did not change it")
	}

	var wg sync.WaitGroup
	errs := make(chan error, 8)
	for range 8 {
		wg.Go(func() { errs <- h.snapshots.RebuildShelves(h.ctx) })
	}
	wg.Wait()
	close(errs)
	for err := range errs {
		if err != nil {
			t.Fatalf("concurrent RebuildShelves: %v", err)
		}
	}
	if got, want := h.snapshotShelves(), h.exactShelves(); !reflect.DeepEqual(got, want) {
		t.Fatalf("rebuilt snapshot = %+v, want %+v", got, want)
	}
	var versions int
	if err := h.pool.QueryRow(h.ctx, `SELECT count(DISTINCT version) FROM recording_shelf_snapshots`).Scan(&versions); err != nil {
		t.Fatalf("counting versions: %v", err)
	}
	if versions != 1 {
		t.Fatalf("snapshot versions left = %d, want 1", versions)
	}
}

// TestShelfSnapshot_ReadsNeverMixVersions は、作り直しを続けている間に読んでも、毎回、公開中の版の棚がそろって返ることを確かめる。
// どの版も中身は同じなので、読んだ棚が欠けたり余ったりすれば落ちる。
func TestShelfSnapshot_ReadsNeverMixVersions(t *testing.T) {
	t.Parallel()
	h := newShelfSnapshotHarness(t)
	for i := range 20 {
		dbtest.Recording(t, h.pool, func(p *dbtest.RecordingParams) {
			p.Title = fmt.Sprintf("作品%02d #1", i)
		})
	}
	h.rebuild()
	want := h.exactShelves()

	ctx, cancel := context.WithTimeout(h.ctx, 2*time.Second)
	defer cancel()
	var wg sync.WaitGroup
	wg.Go(func() {
		for ctx.Err() == nil {
			if err := h.snapshots.RebuildShelves(ctx); err != nil && ctx.Err() == nil {
				t.Errorf("RebuildShelves: %v", err)
				return
			}
		}
	})
	reads := 0
	for ctx.Err() == nil {
		shelves, served, err := h.snapshots.SnapshotShelves(ctx, store.RecordingFilter{})
		if err != nil {
			if ctx.Err() != nil {
				break
			}
			t.Fatalf("SnapshotShelves during rebuilds: %v", err)
		}
		if !served || !reflect.DeepEqual(shelves, want) {
			t.Fatalf("SnapshotShelves during rebuilds = %+v (served=%v), want %+v", shelves, served, want)
		}
		reads++
	}
	wg.Wait()
	if reads == 0 {
		t.Fatalf("no reads overlapped the rebuilds")
	}
}
