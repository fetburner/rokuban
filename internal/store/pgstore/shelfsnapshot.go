package pgstore

import (
	"context"
	"errors"
	"fmt"
	"strconv"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/fetburner/rokuban/internal/db/sqlcgen"
	"github.com/fetburner/rokuban/internal/store"
	"github.com/fetburner/rokuban/internal/store/recordingsql"
)

// shelvesDirtyChannel は、棚の値を変えうる書き込みの commit を知らせるチャネル。
// トリガー recording_shelves_dirty が文ごとに 1 回送る。SSE の rokuban チャネルとは分け、ブラウザへ流さない。
const shelvesDirtyChannel = "rokuban_shelves"

// shelfSnapshotLockKey は作り直しを 1 本に直列化する advisory lock の名前。
const shelfSnapshotLockKey = "rokuban:recording-shelf-snapshot"

// ShelfSnapshots は無条件の棚の写しを読み書きする。
//
// 写しの中身は buildRecordingShelvesQuery の無条件・置き場を限定しない形の結果そのもので、
// API の棚と同じ置き場の範囲で作る。実効シリーズ・再生可能・未視聴の判定は、この SQL の外に持たない。
type ShelfSnapshots struct {
	pool *pgxpool.Pool
}

// NewShelfSnapshots は ShelfSnapshots を生成する。
func NewShelfSnapshots(pool *pgxpool.Pool) *ShelfSnapshots {
	return &ShelfSnapshots{pool: pool}
}

var (
	_ store.RecordingShelfSnapshots       = (*ShelfSnapshots)(nil)
	_ store.RecordingShelfSnapshotBuilder = (*ShelfSnapshots)(nil)
)

// SnapshotShelves は、絞り込みが無いときに公開中の版の棚を返す。
//
// 版がまだ一度も作られていなければ served を false で返し、呼び出し元に毎回集計させる。
//
// 絞り込みの有無は、棚クエリが WHERE に足す節（recordingsql.FilterClauses）が 1 つでもあるかで決める。
// 写しが答えてよいのは、棚クエリが節を 1 つも足さない要求だけだからである。
//
// 状態の行と版の行は 1 文で読むので、作り直しが途中で版を切り替えても、2 つの版が混ざらない。
func (s *ShelfSnapshots) SnapshotShelves(ctx context.Context, filter store.RecordingFilter) ([]store.RecordingShelf, bool, error) {
	if len(recordingsql.FilterClauses(&recordingDialect{}, filter)) > 0 {
		return nil, false, nil
	}
	rows, err := s.pool.Query(ctx, `
SELECT sh.value, sh.title, sh.recording_count, sh.playable_count, sh.unwatched_count,
       sh.latest_start_at, sh.representative_id
FROM recording_shelf_snapshot_state st
LEFT JOIN recording_shelf_snapshots sh ON sh.version = st.version
ORDER BY sh.position`)
	if err != nil {
		return nil, false, fmt.Errorf("reading recording shelf snapshot: %w", err)
	}
	defer rows.Close()

	built := false
	result := make([]store.RecordingShelf, 0)
	for rows.Next() {
		built = true
		var (
			shelf          store.RecordingShelf
			title          *string
			count          *int64
			playable       *int64
			unwatched      *int64
			latest         *time.Time
			representative *int64
		)
		if err := rows.Scan(&shelf.Value, &title, &count, &playable, &unwatched, &latest, &representative); err != nil {
			return nil, false, fmt.Errorf("scanning recording shelf snapshot: %w", err)
		}
		if title == nil {
			// 公開中の版に棚が 1 つも無い（録画が 0 件）。LEFT JOIN が状態の行だけを返した。
			continue
		}
		shelf.Title = *title
		shelf.Count = *count
		shelf.PlayableCount = *playable
		shelf.UnwatchedCount = *unwatched
		shelf.LatestStartAt = *latest
		shelf.RepresentativeID = *representative
		result = append(result, shelf)
	}
	if err := rows.Err(); err != nil {
		return nil, false, fmt.Errorf("iterating recording shelf snapshot: %w", err)
	}
	if !built {
		return nil, false, nil
	}
	return result, true, nil
}

// RebuildShelves は無条件の棚を集計し直し、新しい版として公開する。
//
// 1 つの tx で、集計を新しい版の行として書き、状態の行を新しい版へ切り替え、古い版を消す。
// 読み手は commit の前は古い版を、後は新しい版を読む。advisory lock で作り直しを 1 本にし、
// 版の番号の競合と、古い集計が新しい集計を上書きすることを防ぐ。
// 集計の文は commit 済みの変更をすべて見るので、合図を受けてから始めた作り直しには、その変更が入る。
func (s *ShelfSnapshots) RebuildShelves(ctx context.Context) error {
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return fmt.Errorf("beginning recording shelf rebuild: %w", err)
	}
	defer func() { _ = tx.Rollback(ctx) }()

	if _, err := tx.Exec(ctx, `SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`, shelfSnapshotLockKey); err != nil {
		return fmt.Errorf("locking recording shelf rebuild: %w", err)
	}
	var version int64
	if err := tx.QueryRow(ctx, `SELECT COALESCE((SELECT version FROM recording_shelf_snapshot_state), 0) + 1`).Scan(&version); err != nil {
		return fmt.Errorf("reading recording shelf snapshot version: %w", err)
	}

	shelvesSQL, args := buildRecordingShelvesQuery(store.RecordingFilter{}, "")
	versionParam := "$" + strconv.Itoa(len(args)+1)
	// 並びは棚クエリの ORDER BY と同じ式で振る。値は GROUP BY のキーなので、並びは一意に決まる。
	insert := `
INSERT INTO recording_shelf_snapshots (
    version, position, value, title, recording_count, playable_count, unwatched_count,
    latest_start_at, representative_id)
SELECT ` + versionParam + `::bigint,
       row_number() OVER (ORDER BY s.recording_count DESC, s.value ASC NULLS LAST),
       s.value, s.title, s.recording_count, s.playable_count, s.unwatched_count,
       s.latest_start_at, s.representative_id
FROM (` + shelvesSQL + `) s`
	if _, err := tx.Exec(ctx, insert, append([]any{pgx.QueryExecModeExec}, append(args, version)...)...); err != nil {
		return fmt.Errorf("writing recording shelf snapshot %d: %w", version, err)
	}
	if _, err := tx.Exec(ctx, `
INSERT INTO recording_shelf_snapshot_state (singleton, version, built_at)
VALUES (true, $1, now())
ON CONFLICT (singleton) DO UPDATE SET version = EXCLUDED.version, built_at = EXCLUDED.built_at`, version); err != nil {
		return fmt.Errorf("publishing recording shelf snapshot %d: %w", version, err)
	}
	if _, err := tx.Exec(ctx, `DELETE FROM recording_shelf_snapshots WHERE version <> $1`, version); err != nil {
		return fmt.Errorf("deleting old recording shelf snapshots: %w", err)
	}
	// 通知は commit の後に届くので、ブラウザが取り直すときには新しい版が見える。
	if err := sqlcgen.New(tx).NotifyTopic(ctx, "shelves"); err != nil {
		return fmt.Errorf("notifying recording shelf snapshot %d: %w", version, err)
	}
	if err := tx.Commit(ctx); err != nil {
		return fmt.Errorf("committing recording shelf snapshot %d: %w", version, err)
	}
	return nil
}

// ListenShelvesDirty は棚の作り直しの合図を購読し、接続が切れるか ctx が終わるまで out へ送る。
func (s *ShelfSnapshots) ListenShelvesDirty(ctx context.Context, ready func(), out chan<- struct{}) error {
	conn, err := s.pool.Acquire(ctx)
	if err != nil {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		return fmt.Errorf("acquiring connection: %w", err)
	}
	// LISTEN したままの接続を pool に戻すと、別の用途に渡ったあとも合図を受け続ける。
	// 接続を pool から外して閉じる。
	defer func() { _ = conn.Hijack().Close(context.Background()) }()

	if _, err := conn.Exec(ctx, "LISTEN "+shelvesDirtyChannel); err != nil {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		return fmt.Errorf("LISTEN %s: %w", shelvesDirtyChannel, err)
	}
	ready()
	for {
		if _, err := conn.Conn().WaitForNotification(ctx); err != nil {
			if ctx.Err() != nil {
				return ctx.Err()
			}
			if errors.Is(err, context.Canceled) {
				return err
			}
			return fmt.Errorf("waiting for %s: %w", shelvesDirtyChannel, err)
		}
		select {
		case out <- struct{}{}:
		case <-ctx.Done():
			return ctx.Err()
		}
	}
}
