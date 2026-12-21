package pgstore

import (
	"context"
	"errors"
	"fmt"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/fetburner/rokuban/internal/store"
	"github.com/fetburner/rokuban/internal/testutil"
)

func TestRuleWriteReturnsOwnChildren(t *testing.T) {
	t.Parallel()
	for _, updating := range []bool{false, true} {
		name := "create"
		if updating {
			name = "update"
		}
		t.Run(name, func(t *testing.T) {
			pool := testutil.SetupDB(t)
			ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
			defer cancel()
			sites := []string{"rev-a", "rev-b"}
			base := NewRules(pool, sites)
			var id int64
			if updating {
				before, err := base.Create(ctx, ruleResultInput("before", sites[0]))
				if err != nil {
					t.Fatal(err)
				}
				id = before.ID
			}
			var competingErr error
			tracer := &ruleAfterCommitTracer{afterCommit: func() {
				// COMMIT の応答を受け取った直後、まだ書き込みの呼び出し元に戻る前に
				// 別接続から同じルールを更新する。元の実装はこの更新の子を返してしまう。
				// コールバックは pgx の Commit の中で動くので、失敗は記録し、書き込みが戻ってから判定する。
				if !updating {
					if err := pool.QueryRow(ctx, "SELECT id FROM rules WHERE name = $1", "own").Scan(&id); err != nil {
						competingErr = fmt.Errorf("reading newly committed rule ID: %w", err)
						return
					}
				}
				if _, err := base.Update(ctx, id, ruleResultInput("other", sites[1])); err != nil {
					competingErr = fmt.Errorf("committing competing update: %w", err)
				}
			}}
			rules := NewRules(ruleResultTracingPool(t, pool, tracer), sites)
			input := ruleResultInput("own", sites[0])
			var got store.Rule
			var err error
			if updating {
				got, err = rules.Update(ctx, id, input)
			} else {
				got, err = rules.Create(ctx, input)
			}
			if competingErr != nil {
				t.Fatalf("competing write after commit: %v", competingErr)
			}
			if err != nil || !tracer.committed {
				t.Fatalf("writing rule: %v (commit hook ran: %t)", err, tracer.committed)
			}
			if got.ID != id || !ruleResultMatches(got, input) {
				t.Errorf("write returned %+v, want its own rule %d with %q children", got, id, input.Name)
			}
			current, err := base.Get(ctx, id)
			if err != nil || !ruleResultMatches(current, ruleResultInput("other", sites[1])) {
				t.Fatalf("persisted rule = %+v, %v; want competing update", current, err)
			}
		})
	}
}

func TestRuleWriteRollsBackAfterChildReadFailure(t *testing.T) {
	t.Parallel()
	for _, updating := range []bool{false, true} {
		name := "create"
		if updating {
			name = "update"
		}
		t.Run(name, func(t *testing.T) {
			pool := testutil.SetupDB(t)
			ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
			defer cancel()
			sites := []string{"rev-a", "rev-b"}
			base := NewRules(pool, sites)
			beforeInput := ruleResultInput("before", sites[0])
			var id int64
			if updating {
				before, err := base.Create(ctx, beforeInput)
				if err != nil {
					t.Fatal(err)
				}
				id = before.ID
			}
			reservations := NewReservations(pool)
			revisions := func() [2]int64 {
				t.Helper()
				var result [2]int64
				for i, site := range sites {
					var err error
					result[i], err = reservations.GetRulerInputRevision(ctx, site)
					if err != nil {
						t.Fatalf("reading revision for %q: %v", site, err)
					}
				}
				return result
			}
			before := revisions()
			tracer := &ruleChildReadFailureTracer{}
			rules := NewRules(ruleResultTracingPool(t, pool, tracer), sites)
			input := ruleResultInput("failed write", sites[1])
			var got store.Rule
			var err error
			if updating {
				got, err = rules.Update(ctx, id, input)
			} else {
				got, err = rules.Create(ctx, input)
			}
			if got.ID != 0 || !tracer.failedChildRead || !errors.Is(err, context.Canceled) {
				t.Fatalf("write = %+v, %v (child read canceled: %t); want no rule and a child read error", got, err, tracer.failedChildRead)
			}
			if after := revisions(); after != before {
				t.Errorf("revisions after failed write = %v; want %v", after, before)
			}
			rows, err := base.List(ctx)
			if err != nil {
				t.Fatalf("reading persisted rules: %v", err)
			}
			if updating {
				if len(rows) != 1 || rows[0].ID != id || !ruleResultMatches(rows[0], beforeInput) {
					t.Errorf("rules after failed update = %+v; want old parent and children", rows)
				}
			} else if len(rows) != 0 {
				t.Errorf("rules after failed create = %+v; want no new rule", rows)
			}
		})
	}
}

func ruleResultInput(name, site string) store.RuleInput {
	return store.RuleInput{
		Name: name, Sites: []string{site},
		TextMatches: []store.RuleTextMatch{{Target: "name", Mode: "keyword", Value: name}},
	}
}

func ruleResultMatches(got store.Rule, want store.RuleInput) bool {
	return got.Name == want.Name && slices.Equal(got.Sites, want.Sites) && slices.Equal(got.TextMatches, want.TextMatches)
}

type ruleCommitQueryKey struct{}

// ruleAfterCommitTracer は COMMIT の成功を見たら afterCommit を呼ぶ。
type ruleAfterCommitTracer struct {
	afterCommit func()
	committed   bool
}

func (tr *ruleAfterCommitTracer) TraceQueryStart(ctx context.Context, _ *pgx.Conn, data pgx.TraceQueryStartData) context.Context {
	if strings.EqualFold(strings.TrimSpace(data.SQL), "commit") {
		return context.WithValue(ctx, ruleCommitQueryKey{}, true)
	}
	return ctx
}

func (tr *ruleAfterCommitTracer) TraceQueryEnd(ctx context.Context, _ *pgx.Conn, data pgx.TraceQueryEndData) {
	if ctx.Value(ruleCommitQueryKey{}) == true && data.Err == nil && data.CommandTag.String() == "COMMIT" {
		tr.committed = true
		tr.afterCommit()
	}
}

// ruleChildReadFailureTracer は rule_text_matches への最初の SELECT だけをキャンセルして失敗させる。
type ruleChildReadFailureTracer struct {
	failedChildRead bool
}

func (tr *ruleChildReadFailureTracer) TraceQueryStart(ctx context.Context, _ *pgx.Conn, data pgx.TraceQueryStartData) context.Context {
	if !tr.failedChildRead && isFirstSelectSQL(data.SQL) &&
		strings.Contains(strings.ToLower(data.SQL), "from rule_text_matches") {
		tr.failedChildRead = true
		// クエリだけをキャンセルする。後続のロールバックと状態確認には影響させない。
		queryCtx, cancel := context.WithCancel(ctx)
		cancel()
		return queryCtx
	}
	return ctx
}

func (tr *ruleChildReadFailureTracer) TraceQueryEnd(context.Context, *pgx.Conn, pgx.TraceQueryEndData) {
}

// ruleResultTracingPool は pool と同じ DB に、tracer を付けたプールを開く。プールはテスト終了時に閉じる。
func ruleResultTracingPool(t *testing.T, pool *pgxpool.Pool, tracer pgx.QueryTracer) *pgxpool.Pool {
	t.Helper()
	config := pool.Config()
	config.ConnConfig.Tracer = tracer
	traced, err := pgxpool.NewWithConfig(t.Context(), config)
	if err != nil {
		t.Fatalf("opening traced pool: %v", err)
	}
	t.Cleanup(traced.Close)
	return traced
}
