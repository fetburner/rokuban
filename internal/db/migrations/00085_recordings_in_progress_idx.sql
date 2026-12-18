-- +goose Up

-- 録画中の一覧（録画一覧の status=recording とホームの時間軸の録画中）を、録画中の行だけで読む部分索引。
-- 録画中は期間を絞らず日時・ID の降順で上限まで返すので、録画中が上限に満たないと、
-- recordings_program_start_at_id_idx や Seq Scan で履歴の全体を読んでいた（7.3 万件で 7.3 万行・1,623 ブロック）。
-- 列と順序は recordings_program_start_at_id_idx と同じにし、ORDER BY と前ページの続き（キーセット）を索引の順で読む。
-- 述語は通常一覧の基底述語（deleted_at IS NULL）と status の一致だけで、superseded_at は絞らない
-- （通常一覧は置き換え済みも出す）。一覧はいつも QueryExecModeExec で毎回計画するので、status の値を見て
-- この述語に一致すると判断できる。
CREATE INDEX recordings_recording_program_start_at_id_idx
    ON recordings (program_start_at DESC, id DESC)
    WHERE status = 'recording' AND deleted_at IS NULL;

-- +goose Down
DROP INDEX recordings_recording_program_start_at_id_idx;
