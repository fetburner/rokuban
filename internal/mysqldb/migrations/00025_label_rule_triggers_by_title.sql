-- +goose Up
-- 録画の INSERT と、タイトルが変わる UPDATE のトリガーは、当たりのビュー label_rule_winners を
-- 新しい録画の ID で絞って読んでいた。ビューは選択リストに副問い合わせを持つので MERGE できず、
-- 絞り込みの前に録画の全行ぶん作られる。そのため 1 件の INSERT が履歴の件数に比例して遅かった
-- （CI の MySQL 9.7 で、ラベル規則が無くても履歴 73,000 件のとき 1 件 150 ms）。
-- トリガーではビューを通さず、新しいタイトル 1 件に対して label_rules を引く。照合の式はビューと同じ
-- （r.title を NEW.title に置き換えただけ）で、勝者もビューと同じ priority DESC, id ASC の先頭である。
-- 全件の再評価（label_rule_reconcile）は引き続きビューを読む。
DROP TRIGGER recordings_label_rule_sync_insert;
DROP TRIGGER recordings_label_rule_sync_update;
-- +goose StatementBegin
CREATE TRIGGER recordings_label_rule_sync_insert AFTER INSERT ON recordings FOR EACH ROW
BEGIN
    INSERT INTO label_rule_hits (recording_id, label_rule_id)
    SELECT NEW.id, lr.id
    FROM label_rules lr
    WHERE LOWER(REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(REPLACE( REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(REPLACE( REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(REPLACE( REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(REPLACE( REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(REPLACE( REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(REPLACE( REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(REPLACE( REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(REPLACE( REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(NEW.title, 'Ａ', 'A'), 'Ｂ', 'B'), 'Ｃ', 'C'), 'Ｄ', 'D'), 'Ｅ', 'E'), 'Ｆ', 'F'), 'Ｇ', 'G'), 'Ｈ', 'H'), 'Ｉ', 'I'), 'Ｊ', 'J'), 'Ｋ', 'K'), 'Ｌ', 'L'), 'Ｍ', 'M'), 'Ｎ', 'N'), 'Ｏ', 'O'), 'Ｐ', 'P'), 'Ｑ', 'Q'), 'Ｒ', 'R'), 'Ｓ', 'S'), 'Ｔ', 'T'), 'Ｕ', 'U'), 'Ｖ', 'V'), 'Ｗ', 'W'), 'Ｘ', 'X'), 'Ｙ', 'Y'), 'Ｚ', 'Z'), 'ａ', 'a'), 'ｂ', 'b'), 'ｃ', 'c'), 'ｄ', 'd'), 'ｅ', 'e'), 'ｆ', 'f'), 'ｇ', 'g'), 'ｈ', 'h'), 'ｉ', 'i'), 'ｊ', 'j'), 'ｋ', 'k'), 'ｌ', 'l'), 'ｍ', 'm'), 'ｎ', 'n'), 'ｏ', 'o'), 'ｐ', 'p'), 'ｑ', 'q'), 'ｒ', 'r'), 'ｓ', 's'), 'ｔ', 't'), 'ｕ', 'u'), 'ｖ', 'v'), 'ｗ', 'w'), 'ｘ', 'x'), 'ｙ', 'y'), 'ｚ', 'z'), '０', '0'), '１', '1'), '２', '2'), '３', '3'), '４', '4'), '５', '5'), '６', '6'), '７', '7'), '８', '8'), '９', '9'), '　', ' '))
        COLLATE utf8mb4_0900_bin LIKE CONCAT('%', lr.keyword_key, '%') ESCAPE '!'
    ORDER BY lr.priority DESC, lr.id ASC
    LIMIT 1;
END
-- +goose StatementEnd
-- +goose StatementBegin
CREATE TRIGGER recordings_label_rule_sync_update AFTER UPDATE ON recordings FOR EACH ROW
BEGIN
    IF NOT (OLD.title <=> NEW.title) THEN
        DELETE FROM label_rule_hits WHERE recording_id = NEW.id;
        INSERT INTO label_rule_hits (recording_id, label_rule_id)
        SELECT NEW.id, lr.id
        FROM label_rules lr
        WHERE LOWER(REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(REPLACE( REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(REPLACE( REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(REPLACE( REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(REPLACE( REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(REPLACE( REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(REPLACE( REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(REPLACE( REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(REPLACE( REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(NEW.title, 'Ａ', 'A'), 'Ｂ', 'B'), 'Ｃ', 'C'), 'Ｄ', 'D'), 'Ｅ', 'E'), 'Ｆ', 'F'), 'Ｇ', 'G'), 'Ｈ', 'H'), 'Ｉ', 'I'), 'Ｊ', 'J'), 'Ｋ', 'K'), 'Ｌ', 'L'), 'Ｍ', 'M'), 'Ｎ', 'N'), 'Ｏ', 'O'), 'Ｐ', 'P'), 'Ｑ', 'Q'), 'Ｒ', 'R'), 'Ｓ', 'S'), 'Ｔ', 'T'), 'Ｕ', 'U'), 'Ｖ', 'V'), 'Ｗ', 'W'), 'Ｘ', 'X'), 'Ｙ', 'Y'), 'Ｚ', 'Z'), 'ａ', 'a'), 'ｂ', 'b'), 'ｃ', 'c'), 'ｄ', 'd'), 'ｅ', 'e'), 'ｆ', 'f'), 'ｇ', 'g'), 'ｈ', 'h'), 'ｉ', 'i'), 'ｊ', 'j'), 'ｋ', 'k'), 'ｌ', 'l'), 'ｍ', 'm'), 'ｎ', 'n'), 'ｏ', 'o'), 'ｐ', 'p'), 'ｑ', 'q'), 'ｒ', 'r'), 'ｓ', 's'), 'ｔ', 't'), 'ｕ', 'u'), 'ｖ', 'v'), 'ｗ', 'w'), 'ｘ', 'x'), 'ｙ', 'y'), 'ｚ', 'z'), '０', '0'), '１', '1'), '２', '2'), '３', '3'), '４', '4'), '５', '5'), '６', '6'), '７', '7'), '８', '8'), '９', '9'), '　', ' '))
            COLLATE utf8mb4_0900_bin LIKE CONCAT('%', lr.keyword_key, '%') ESCAPE '!'
        ORDER BY lr.priority DESC, lr.id ASC
        LIMIT 1;
    END IF;
END
-- +goose StatementEnd

-- +goose Down
DROP TRIGGER recordings_label_rule_sync_update;
DROP TRIGGER recordings_label_rule_sync_insert;
-- +goose StatementBegin
CREATE TRIGGER recordings_label_rule_sync_insert AFTER INSERT ON recordings FOR EACH ROW
BEGIN
    INSERT INTO label_rule_hits (recording_id, label_rule_id)
    SELECT w.recording_id, w.label_rule_id
    FROM label_rule_winners w
    WHERE w.recording_id = NEW.id AND w.label_rule_id IS NOT NULL;
END
-- +goose StatementEnd
-- +goose StatementBegin
CREATE TRIGGER recordings_label_rule_sync_update AFTER UPDATE ON recordings FOR EACH ROW
BEGIN
    IF NOT (OLD.title <=> NEW.title) THEN
        DELETE FROM label_rule_hits WHERE recording_id = NEW.id;
        INSERT INTO label_rule_hits (recording_id, label_rule_id)
        SELECT w.recording_id, w.label_rule_id
        FROM label_rule_winners w
        WHERE w.recording_id = NEW.id AND w.label_rule_id IS NOT NULL;
    END IF;
END
-- +goose StatementEnd
