-- ruler が読み取りと書き込みの間に入力が変わったかを照合する版。revision は入力を書くたびに
-- 1 進む。min_plan_revision は、最後にルール・EPG・復元で入力が変わったときの revision で、
-- これより前の版を読んだ計画は捨てる。意図と上書きの書き込みでは進まない。

-- name: GetRulerInputRevision :one
SELECT COALESCE(
    (SELECT revision FROM ruler_input_revisions WHERE site = $1),
    0
)::bigint AS revision;

-- name: BumpRulerInputRevision :one
INSERT INTO ruler_input_revisions (site, revision, min_plan_revision)
VALUES ($1, 1, 1)
ON CONFLICT (site) DO UPDATE SET
    revision = ruler_input_revisions.revision + 1,
    min_plan_revision = ruler_input_revisions.revision + 1
RETURNING revision;

-- name: BumpRulerIntentRevision :one
INSERT INTO ruler_input_revisions (site, revision)
VALUES ($1, 1)
ON CONFLICT (site) DO UPDATE SET revision = ruler_input_revisions.revision + 1
RETURNING revision;

-- name: LockRulerInputRevision :one
INSERT INTO ruler_input_revisions (site, revision)
VALUES ($1, 0)
ON CONFLICT (site) DO UPDATE SET revision = ruler_input_revisions.revision
RETURNING revision, min_plan_revision;
