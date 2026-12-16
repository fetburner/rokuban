package api

import (
	"context"
	"encoding/csv"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"reflect"
	"runtime"
	"slices"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/fetburner/rokuban/internal/store/pgstore"
	"github.com/fetburner/rokuban/internal/testutil"
)

const poc2562Classifier = `
  COALESCE(lr.value_key::text, e.series_key) AS series
  LEFT JOIN LATERAL public.label_rule_match(e.name) m ON true
  LEFT JOIN label_rules lr ON lr.id = m.id
`

type poc2562Variant struct{ name, query, populate, keyUpdate string }

func poc2562Queries(t *testing.T) []poc2562Variant {
	t.Helper()
	base := sqlcQueryText(t, "../db/sqlcgen/reservations.sql.go", "listReservationsFull")
	expr := "COALESCE(CAST(lr.value_key AS text), p.series_key) AS series"
	oldStart := strings.Index(base, "LEFT JOIN LATERAL (")
	oldEnd := strings.Index(base, "ORDER BY r.site, s.start_at")
	if !strings.Contains(base, expr) || oldStart < 0 || oldEnd <= oldStart {
		t.Fatal("existing SQL changed: refusing to compare another projection")
	}
	project := strings.Split(poc2562Classifier, "  LEFT JOIN")
	if len(project) != 3 {
		t.Fatal("bad classifier expression")
	}
	selectValue := strings.TrimSpace(project[0])
	joinClassifier := " LEFT JOIN" + project[1] + " LEFT JOIN" + project[2]
	resSource := " FROM reservations x JOIN epg_programs e ON e.site=x.site AND e.program_id=x.program_id "
	epgSource := " FROM epg_programs e "
	makeQuery := func(join string) string {
		return strings.Replace(base[:oldStart]+join+"\n"+base[oldEnd:], expr, "c.series AS series", 1)
	}
	key := " WHERE e.site='bench' AND e.program_id=1 "
	upsert := " ON CONFLICT (site,program_id) DO UPDATE SET series=EXCLUDED.series"
	genUpsert := " ON CONFLICT (generation,site,program_id) DO UPDATE SET series=EXCLUDED.series"
	return []poc2562Variant{
		{name: "baseline", query: base},
		{name: "reserved", query: makeQuery("LEFT JOIN bench2562_reserved c ON c.site = r.site AND c.program_id = r.program_id"),
			populate:  "INSERT INTO bench2562_reserved SELECT e.site,e.program_id," + selectValue + resSource + joinClassifier,
			keyUpdate: "INSERT INTO bench2562_reserved SELECT e.site,e.program_id," + selectValue + resSource + joinClassifier + key + upsert},
		{name: "epg", query: makeQuery("LEFT JOIN bench2562_epg c ON c.site = r.site AND c.program_id = r.program_id"),
			populate:  "INSERT INTO bench2562_epg SELECT e.site,e.program_id," + selectValue + epgSource + joinClassifier,
			keyUpdate: "INSERT INTO bench2562_epg SELECT e.site,e.program_id," + selectValue + epgSource + joinClassifier + key + upsert},
		{name: "generation", query: makeQuery("LEFT JOIN bench2562_active a ON a.singleton LEFT JOIN bench2562_generation c ON c.generation=a.generation AND c.site=r.site AND c.program_id=r.program_id"),
			populate:  "INSERT INTO bench2562_generation SELECT (SELECT generation + 1 FROM bench2562_active WHERE singleton),e.site,e.program_id," + selectValue + resSource + joinClassifier,
			keyUpdate: "INSERT INTO bench2562_generation SELECT (SELECT generation FROM bench2562_active WHERE singleton),e.site,e.program_id," + selectValue + resSource + joinClassifier + key + genUpsert},
	}
}

// TestReservationPrecomputeProbe is an opt-in experiment on its own migrated test database.
// Warm cache paths are correctness-checked on seeded rows and serially changed title versions.
// Only the fixture, known key updates and replacement generations are modeled; not production invalidation.
func TestReservationPrecomputeProbe(t *testing.T) {
	out := os.Getenv("ROKUBAN_E20_2562_OUTPUT")
	if out == "" {
		t.Skip("set ROKUBAN_E20_2562_OUTPUT to an empty directory")
	}
	pool := testutil.SetupDB(t)
	ctx := t.Context()
	report := func(f string, args ...any) { t.Logf(f, args...) }
	seedReservationCompactBenchmark(t, pool, report)
	variants := poc2562Queries(t)
	poc2562Exec(t, pool, `
CREATE TABLE bench2562_reserved (site text NOT NULL, program_id bigint NOT NULL, series text, PRIMARY KEY(site,program_id));
CREATE TABLE bench2562_epg (LIKE bench2562_reserved INCLUDING ALL);
CREATE TABLE bench2562_generation (generation bigint NOT NULL, site text NOT NULL, program_id bigint NOT NULL, series text, PRIMARY KEY(generation,site,program_id));
CREATE TABLE bench2562_active (singleton bool PRIMARY KEY CHECK(singleton), generation bigint NOT NULL);
INSERT INTO bench2562_active VALUES (true,0);
`)
	t.Logf("GOMAXPROCS=%d", runtime.GOMAXPROCS(0))
	for _, c := range variants[1:] {
		for round := 0; round < 3; round++ {
			tx, err := pool.Begin(ctx)
			if err != nil {
				t.Fatal(err)
			}
			start := time.Now()
			switch c.name {
			case "reserved", "epg":
				name := map[string]string{"reserved": "bench2562_reserved", "epg": "bench2562_epg"}[c.name]
				if _, err = tx.Exec(ctx, "TRUNCATE "+name); err != nil {
					t.Fatal(err)
				}
			}
			tag, err := tx.Exec(ctx, c.populate)
			if err != nil {
				t.Fatal(err)
			}
			if c.name == "generation" {
				if _, err = tx.Exec(ctx, "UPDATE bench2562_active SET generation=generation+1 WHERE singleton"); err != nil {
					t.Fatal(err)
				}
			}
			if err := tx.Commit(ctx); err != nil {
				t.Fatal(err)
			}
			t.Logf("rebuild variant=%s round=%d rows=%d ms=%.3f", c.name, round+1, tag.RowsAffected(), float64(time.Since(start))/float64(time.Millisecond))
			if c.name == "generation" {
				start = time.Now()
				poc2562Exec(t, pool, "DELETE FROM bench2562_generation WHERE generation < (SELECT generation FROM bench2562_active WHERE singleton)")
				t.Logf("generation prune round=%d ms=%.3f", round+1, float64(time.Since(start))/float64(time.Millisecond))
			}
		}
	}
	poc2562Exec(t, pool, "ANALYZE bench2562_reserved; ANALYZE bench2562_epg; ANALYZE bench2562_generation; ANALYZE bench2562_active")
	poc2562Compare(t, pool, variants)
	for _, name := range []string{"シリーズ003 第1回", "非分類 新規"} {
		tx, err := pool.Begin(ctx)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := tx.Exec(ctx, "UPDATE epg_programs SET name=$1 WHERE site='bench' AND program_id=1", name); err != nil {
			t.Fatal(err)
		}
		for _, c := range variants[1:] {
			if _, err := tx.Exec(ctx, c.keyUpdate); err != nil {
				t.Fatal(err)
			}
		}
		if err := tx.Commit(ctx); err != nil {
			t.Fatal(err)
		}
		poc2562Compare(t, pool, variants)
	}

	// Mutation control: omit cache maintenance after a title changes. The current
	// endpoint has to change its response, and the stale candidate must not match.
	before := GetJSON[[]ReservationListItem](t, NewTestServer(t, pool).URL+"/api/reservations/compact?grouping=series")
	if err := poc2562Update(ctx, pool, variants[0], 0); err != nil {
		t.Fatal(err)
	}
	baseServer := NewTestServer(t, pool)
	urlPart := "/api/reservations/compact?grouping=series"
	after := GetJSON[[]ReservationListItem](t, baseServer.URL+urlPart)
	if reflect.DeepEqual(before, after) {
		t.Fatal("title mutation did not alter the baseline response")
	}
	reservedServer := NewTestServer(t, pool, func(c *RouterConfig) { c.ReservationStore = pgstore.NewProbe2562Reservations(pool, variants[1].query) })
	stale := GetJSON[[]ReservationListItem](t, reservedServer.URL+urlPart)
	if reflect.DeepEqual(stale, after) {
		t.Fatal("failed to detect the deliberately stale reservation cache")
	}
	t.Log("stale-write mutation detected by production HTTP body comparison")
	variantsForHTTP := []poc2562Variant{variants[0], variants[1], variants[3]}
	cases, err := os.Create(filepath.Join(out, "http-candidates.csv"))
	if err != nil {
		t.Fatal(err)
	}
	defer cases.Close()
	w := csv.NewWriter(cases)
	if err := w.Write([]string{"phase", "workers", "variant", "sample", "latency_ns", "update_count", "update_max_ns"}); err != nil {
		t.Fatal(err)
	}
	for _, upd := range []bool{false, true} {
		for _, workers := range []int{1, 4, 8} {
			for _, v := range variantsForHTTP {
				if err := poc2562ResetOne(t, pool, variants, 0); err != nil {
					t.Fatal(err)
				}
				srv := baseServer
				if v.name != "baseline" {
					srv = NewTestServer(t, pool, func(c *RouterConfig) { c.ReservationStore = pgstore.NewProbe2562Reservations(pool, v.query) })
				}
				resp := GetJSON[[]ReservationListItem](t, srv.URL+urlPart)
				want := GetJSON[[]ReservationListItem](t, baseServer.URL+urlPart)
				if !reflect.DeepEqual(resp, want) {
					t.Fatalf("%s has different real compact API response", v.name)
				}
				client := srv.Client()
				client.Timeout = 10 * time.Second
				url := srv.URL + urlPart
				read := func() error {
					res, err := client.Get(url)
					if err != nil {
						return err
					}
					defer res.Body.Close()
					n, err := io.Copy(io.Discard, res.Body)
					if err != nil {
						return err
					}
					if res.StatusCode != http.StatusOK || n == 0 {
						return fmt.Errorf("wrong response %d (%d bytes)", res.StatusCode, n)
					}
					return nil
				}
				poc2562Measure(t, pool, v, workers, upd, w, read)
			}
		}
	}
	w.Flush()
	if err := w.Error(); err != nil {
		t.Fatal(err)
	}
}

func poc2562ResetOne(t *testing.T, pool *pgxpool.Pool, variants []poc2562Variant, i int) error {
	t.Helper()
	ctx := t.Context()
	tx, err := pool.Begin(ctx)
	if err != nil {
		return err
	}
	defer tx.Rollback(context.Background())
	title := []string{"シリーズ003 第1回", "非分類 新規"}[i%2]
	if _, err := tx.Exec(ctx, "UPDATE epg_programs SET name=$1 WHERE site='bench' AND program_id=1", title); err != nil {
		return err
	}
	for _, v := range variants[1:] {
		if _, err := tx.Exec(ctx, v.keyUpdate); err != nil {
			return err
		}
	}
	return tx.Commit(ctx)
}

func poc2562Exec(t *testing.T, p *pgxpool.Pool, q string) {
	t.Helper()
	if _, err := p.Exec(t.Context(), q, pgx.QueryExecModeSimpleProtocol); err != nil {
		t.Fatal(err)
	}
}

func poc2562Compare(t *testing.T, p *pgxpool.Pool, v []poc2562Variant) {
	t.Helper()
	var baseline [][]any
	for i, c := range v {
		rows, err := p.Query(t.Context(), c.query)
		if err != nil {
			t.Fatal(err)
		}
		result, err := pgx.CollectRows(rows, func(r pgx.CollectableRow) ([]any, error) { return r.Values() })
		if err != nil {
			t.Fatal(err)
		}
		if len(result) != 2000 {
			t.Fatalf("%s returned %d rows", c.name, len(result))
		}
		if i == 0 {
			baseline = result
			var missing int
			for _, row := range baseline {
				if row[len(row)-1] == nil {
					missing++
				}
			}
			if missing < 20 {
				t.Fatalf("fixture missing EPG case too small: %d", missing)
			}
			continue
		}
		for i, row := range result {
			if !reflect.DeepEqual(row, baseline[i]) {
				t.Fatalf("%s full row %d mismatches", c.name, i)
			}
		}
	}
}

func poc2562Measure(t *testing.T, p *pgxpool.Pool, c poc2562Variant, n int, updating bool, csvout *csv.Writer, read func() error) {
	t.Helper()
	ctx := t.Context()
	const total = 120
	phase := "steady"
	if updating {
		phase = "title updates"
	}

	for range 4 {
		if err := read(); err != nil {
			t.Fatal(err)
		}
	}
	jobs := make(chan int, total)
	for i := range total {
		jobs <- i
	}
	close(jobs)
	times := make([]time.Duration, total)
	errs := make(chan error, total+1)
	var w sync.WaitGroup
	var writes []time.Duration
	stop := make(chan struct{})
	done := make(chan struct{})
	if updating {
		go func() {
			defer close(done)
			ticker := time.NewTicker(30 * time.Millisecond)
			defer ticker.Stop()
			for i := 0; ; i++ {
				select {
				case <-stop:
					return
				case <-ticker.C:
				}
				start := time.Now()
				if err := poc2562Update(ctx, p, c, i); err != nil {
					errs <- err
					return
				}
				writes = append(writes, time.Since(start))
			}
		}()
	}
	for range n {
		w.Go(func() {
			for i := range jobs {
				start := time.Now()
				if err := read(); err != nil {
					errs <- err
				}
				times[i] = time.Since(start)
			}
		})
	}
	w.Wait()
	close(stop)
	if updating {
		<-done
	}
	close(errs)
	for e := range errs {
		t.Fatal(e)
	}
	var maxWrite, over int64
	for _, x := range writes {
		maxWrite = max(maxWrite, int64(x))
	}
	for i, x := range times {
		if x > 50*time.Millisecond {
			over++
		}
		if err := csvout.Write([]string{phase, strconv.Itoa(n), c.name, strconv.Itoa(i), strconv.FormatInt(int64(x), 10), strconv.Itoa(len(writes)), strconv.FormatInt(maxWrite, 10)}); err != nil {
			t.Fatal(err)
		}
	}
	slices.Sort(times)
	t.Logf("candidate-http phase=%q workers=%d variant=%s p50=%s p95=%s p99=%s max=%s over50=%d updates=%d maxUpdate=%s",
		phase, n, c.name, nearestRank(times, 0.50), nearestRank(times, 0.95), nearestRank(times, 0.99), times[len(times)-1], over, len(writes), time.Duration(maxWrite))
}

func poc2562Update(ctx context.Context, p *pgxpool.Pool, c poc2562Variant, i int) error {
	tx, err := p.Begin(ctx)
	if err != nil {
		return err
	}
	defer tx.Rollback(context.Background())
	title := []string{"シリーズ003 第1回", "非分類 新規"}[i%2]
	if _, err := tx.Exec(ctx, "UPDATE epg_programs SET name=$1 WHERE site='bench' AND program_id=1", title); err != nil {
		return err
	}
	if c.keyUpdate != "" {
		if _, err := tx.Exec(ctx, c.keyUpdate); err != nil {
			return err
		}
	}
	return tx.Commit(ctx)
}
