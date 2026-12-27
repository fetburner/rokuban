-- +goose Up
-- 意図と上書きの書き込みは、読んだ後に起きても評価を捨てる理由にならない（docs/recording/ruler.md）。
-- 捨てるべき変更（ルール・EPG・復元）の版だけを min_plan_revision に残し、これより前の版を
-- 読んだ計画を捨てる。
ALTER TABLE ruler_input_revisions
    ADD COLUMN min_plan_revision bigint NOT NULL DEFAULT 0 CHECK (min_plan_revision >= 0);

-- +goose Down
ALTER TABLE ruler_input_revisions DROP COLUMN min_plan_revision;
