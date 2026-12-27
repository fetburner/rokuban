-- +goose Up
-- 形と理由は PostgreSQL の 00090_ruler_min_plan_revision と同じである。
ALTER TABLE ruler_input_revisions
    ADD COLUMN min_plan_revision BIGINT NOT NULL DEFAULT 0 CHECK (min_plan_revision >= 0);

-- +goose Down
ALTER TABLE ruler_input_revisions DROP COLUMN min_plan_revision;
