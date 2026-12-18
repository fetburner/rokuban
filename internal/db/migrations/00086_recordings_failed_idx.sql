-- +goose Up

-- 失敗の一覧（録画一覧の status=failed とホームの失敗警告）を、生きている失敗の行だけで読む部分索引。
-- 失敗は普段少ないので、日時・ID の降順で上限まで返そうとすると、期間を絞らない一覧は
-- Seq Scan で履歴の全体を読んでいた（7.3 万件で 7.3 万行・1,623 ブロック）。
-- 7 日前の下限を渡す警告も、1 分おきの密な履歴では窓の中の 1 万行を読んでいた。
-- 列と順序は recordings_program_start_at_id_idx と同じにし、ORDER BY と前ページの続き（キーセット）を索引の順で読む。
-- 述語は通常一覧の status=failed の述語（deleted_at IS NULL と superseded_at IS NULL）と status の一致である。
-- ごみ箱の一覧と status を絞らない一覧は置き換え済みも出すので、この索引の対象ではない。
-- 述語の列はどれもすでに別の索引か索引の述語にあるので、この索引で HOT 更新が減ることはない。
CREATE INDEX recordings_failed_program_start_at_id_idx
    ON recordings (program_start_at DESC, id DESC)
    WHERE status = 'failed' AND deleted_at IS NULL AND superseded_at IS NULL;

-- +goose Down
DROP INDEX recordings_failed_program_start_at_id_idx;
