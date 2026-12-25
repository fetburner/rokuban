package mysqlstore

import (
	"context"
	"database/sql"
	"fmt"

	"github.com/fetburner/rokuban/internal/store"
)

// GetRulerInputRevision は site の入力版を返す。行が無ければ 0 を返す。
func (s *Reservations) GetRulerInputRevision(ctx context.Context, site string) (int64, error) {
	var revision int64
	err := s.db.QueryRowContext(ctx, `
 SELECT COALESCE((SELECT revision FROM ruler_input_revisions WHERE site = ?), 0)
 `, site).Scan(&revision)
	if err != nil {
		return 0, fmt.Errorf("reading ruler input revision for %q: %w", site, err)
	}
	return revision, nil
}

// BumpRulerInputRevision は site の ruler 入力版を 1 進める。
func (s *Reservations) BumpRulerInputRevision(ctx context.Context, site string) error {
	return runTx(ctx, s.db, func(tx *sql.Tx) error { return bumpRulerInputRevision(ctx, tx, site) })
}

// bumpRulerInputRevision は、ルール・EPG・復元で入力が変わったことを、書いた tx の中で記録する。
// 変更の前に入力を読んだ計画は、ApplyPass が捨てる。MySQL は代入を左から評価するので、
// min_plan_revision を先に書く。
func bumpRulerInputRevision(ctx context.Context, tx *sql.Tx, site string) error {
	if _, err := tx.ExecContext(ctx, `
 INSERT INTO ruler_input_revisions (site, revision, min_plan_revision) VALUES (?, 1, 1)
 ON DUPLICATE KEY UPDATE min_plan_revision = revision + 1, revision = revision + 1
 `, site); err != nil {
		return fmt.Errorf("bumping ruler input revision for %q: %w", site, err)
	}
	return nil
}

// bumpRulerIntentRevision は、意図か上書きが変わったことを、書いた tx の中で記録する。
// 変更の前に入力を読んだ計画も、ApplyPass は確定する。
func bumpRulerIntentRevision(ctx context.Context, tx *sql.Tx, site string) error {
	if _, err := tx.ExecContext(ctx, `
 INSERT INTO ruler_input_revisions (site, revision) VALUES (?, 1)
 ON DUPLICATE KEY UPDATE revision = revision + 1
 `, site); err != nil {
		return fmt.Errorf("bumping ruler intent revision for %q: %w", site, err)
	}
	return nil
}

// lockRulerInputRevision は版の行をロックし、現在の版と、計画が読んでいるべき最小の版を返す。
func lockRulerInputRevision(ctx context.Context, tx *sql.Tx, site string) (revision, minPlanRevision int64, err error) {
	if _, err := tx.ExecContext(ctx, `
 INSERT INTO ruler_input_revisions (site, revision) VALUES (?, 0)
 ON DUPLICATE KEY UPDATE revision = revision
 `, site); err != nil {
		return 0, 0, fmt.Errorf("ensuring input revision row: %w", err)
	}
	if err := tx.QueryRowContext(ctx, `
 SELECT revision, min_plan_revision FROM ruler_input_revisions WHERE site = ? FOR UPDATE
 `, site).Scan(&revision, &minPlanRevision); err != nil {
		return 0, 0, fmt.Errorf("locking input revision row: %w", err)
	}
	return revision, minPlanRevision, nil
}

var _ store.RulerInputBumper = (*Reservations)(nil)
