package mysqlstore

import (
	"bytes"
	"context"
	"database/sql"
	"encoding/csv"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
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

	"github.com/fetburner/rokuban/internal/api"
	"github.com/fetburner/rokuban/internal/mysqltest"
	"github.com/fetburner/rokuban/internal/store"
)

// All data lives in the fresh database returned by mysqltest.SetupDB.
func seedMySQLPrecompute(t *testing.T, db *sql.DB) {
	t.Helper()
	const num = "1+a.d+10*b.d+100*c.d+1000*d.d+10000*e.d+100000*f.d"
	const title = "CONCAT('シリーズ',LPAD(MOD(n-1,141),3,'0'),' 第',n,'回')"
	const key = "CONCAT('シリーズ',LPAD(MOD(n-1,141),3,'0'))"
	const start = "TIMESTAMP('2026-01-01 00:00:00')+INTERVAL n MINUTE"
	stmts := []string{
		"CREATE TABLE bench_digits(d TINYINT NOT NULL PRIMARY KEY)",
		"INSERT INTO bench_digits VALUES (0),(1),(2),(3),(4),(5),(6),(7),(8),(9)",
		"CREATE TABLE bench_nums(n INT NOT NULL PRIMARY KEY)",
		"INSERT INTO bench_nums(n) SELECT " + num + " FROM bench_digits a CROSS JOIN bench_digits b CROSS JOIN bench_digits c CROSS JOIN bench_digits d CROSS JOIN bench_digits e CROSS JOIN bench_digits f WHERE " + num + "<=134000",
		"INSERT INTO program_snapshots(site,program_id,title,start_at,duration_ms,network_id,service_id,channel_type,channel,event_id,service_name) SELECT 'bench',n," + title + "," + start + ",1800000,32678,5168,'GR','27',n,'benchmark' FROM bench_nums WHERE n<=2000",
		"INSERT INTO reservations(site,program_id) SELECT 'bench',n FROM bench_nums WHERE n<=2000",
		"INSERT INTO epg_programs(site,program_id,network_id,service_id,event_id,start_at,duration_ms,end_at,is_free,name,series_key) " +
			"SELECT 'bench',n,32678,5168,n," + start + ",1800000,TIMESTAMP('2026-01-01 00:30:00')+INTERVAL n MINUTE,TRUE," + title + "," + key + " FROM bench_nums WHERE n<=2000 AND MOD(n,100)<>0",
		"INSERT INTO epg_programs(site,program_id,network_id,service_id,event_id,start_at,duration_ms,end_at,is_free,name,series_key) " +
			"SELECT 'bench',1000000+n,32678,5169,n,CURRENT_TIMESTAMP(6)+INTERVAL (1440+n) MINUTE,1800000,CURRENT_TIMESTAMP(6)+INTERVAL (1470+n) MINUTE,TRUE," + title + "," + key + " FROM bench_nums",
		// This is a disposable fixture. Avoid per-record side effects while bulk-loading,
		// then restore the derived hit table and the exact insert triggers before measurements.
		"DROP TRIGGER recordings_label_rule_sync_insert",
		"DROP TRIGGER recordings_notify_insert",
		"INSERT INTO recordings(source,site,network_id,service_id,event_id,service_name,channel_type,channel,title,program_start_at,program_duration_ms,status,genres,series_key) " +
			"SELECT 'manual','bench',32678,5168,10000+n,'benchmark','GR','27'," + title + ",TIMESTAMP('2020-01-01 00:00:00')+INTERVAL n MINUTE,1800000,'finished',JSON_ARRAY()," + key + " FROM bench_nums WHERE n<=73000",
		"INSERT INTO label_rules(`key`,value,keyword,priority,value_key) SELECT 'series',CONCAT('棚',n),CONCAT('シリーズ',LPAD(n-1,3,'0')),MOD(n,3),CONCAT('棚',n) FROM bench_nums WHERE n<=50",
		"INSERT INTO label_rule_hits(recording_id,label_rule_id) SELECT recording_id,label_rule_id FROM label_rule_winners WHERE label_rule_id IS NOT NULL",
		"CREATE TRIGGER recordings_label_rule_sync_insert AFTER INSERT ON recordings FOR EACH ROW BEGIN INSERT INTO label_rule_hits (recording_id, label_rule_id) SELECT w.recording_id, w.label_rule_id FROM label_rule_winners w WHERE w.recording_id = NEW.id AND w.label_rule_id IS NOT NULL; END",
		"CREATE TRIGGER recordings_notify_insert AFTER INSERT ON recordings FOR EACH ROW INSERT INTO notifications (payload) VALUES ('recordings')",
		"ANALYZE TABLE reservations,program_snapshots,epg_programs,label_rules,recordings",
		"CREATE TABLE bench2562_reserved (site varchar(191) COLLATE utf8mb4_0900_bin NOT NULL, program_id bigint NOT NULL, series longtext NULL, PRIMARY KEY(site,program_id))",
		"CREATE TABLE bench2562_epg LIKE bench2562_reserved",
		"CREATE TABLE bench2562_generation (generation bigint NOT NULL, site varchar(191) COLLATE utf8mb4_0900_bin NOT NULL, program_id bigint NOT NULL, series longtext NULL, PRIMARY KEY(generation,site,program_id))",
		"CREATE TABLE bench2562_active (singleton boolean PRIMARY KEY, generation bigint NOT NULL)",
		"INSERT INTO bench2562_active VALUES (TRUE,0)",
	}
	for i, q := range stmts {
		started := time.Now()
		t.Logf("seed %d begins: %.65s", i+1, q)
		if _, err := db.ExecContext(t.Context(), q); err != nil {
			t.Fatalf("seed statement %d: %v", i+1, err)
		}
		t.Logf("seed %d took %s", i+1, time.Since(started))
	}
	var ver string
	var rec, res, rules, epg int
	if err := db.QueryRowContext(t.Context(), "SELECT VERSION(),(SELECT count(*) FROM recordings),(SELECT count(*) FROM reservations),(SELECT count(*) FROM label_rules),(SELECT count(*) FROM epg_programs)").Scan(&ver, &rec, &res, &rules, &epg); err != nil {
		t.Fatal(err)
	}
	if rec != 73000 || res != 2000 || rules != 50 || epg != 135980 {
		t.Fatalf("wrong fixture: %d/%d/%d/%d", rec, res, rules, epg)
	}
	t.Logf("MySQL %s, GOMAXPROCS=%d recordings=%d reservations=%d rules=%d epg=%d", ver, runtime.GOMAXPROCS(0), rec, res, rules, epg)
}

type mysql2562Variant struct{ name, query, populate, keyUpdate string }

func mysql2562Queries(t *testing.T) []mysql2562Variant {
	t.Helper()
	const old = "(SELECT eps.value FROM epg_program_series eps WHERE eps.site = r.site AND eps.program_id = r.program_id)"
	if !strings.Contains(reservationDetailsQuery, old) {
		t.Fatal("reservation projection changed")
	}
	const joined = " LEFT JOIN LATERAL (SELECT lr.id FROM label_rules lr WHERE e.search_name COLLATE utf8mb4_0900_bin LIKE CONCAT('%',lr.keyword_key,'%') ESCAPE '!' ORDER BY lr.priority DESC,lr.id ASC LIMIT 1) w ON TRUE LEFT JOIN label_rules lr ON lr.id=w.id"
	const values = "e.site,e.program_id,COALESCE(lr.value_key,e.series_key) COLLATE utf8mb4_0900_bin"
	const reserve = " FROM reservations x JOIN epg_programs e ON e.site=x.site AND e.program_id=x.program_id "
	const epg = " FROM epg_programs e "
	const key = " WHERE e.site='bench' AND e.program_id=1 "
	const upsert = " ON DUPLICATE KEY UPDATE series=VALUES(series)"
	project := func(join string) string {
		return strings.Replace(reservationDetailsQuery, old, "c.series", 1) + join + " ORDER BY r.site, s.start_at"
	}
	return []mysql2562Variant{
		{name: "baseline", query: reservationDetailsQuery + " ORDER BY r.site,s.start_at"},
		{name: "reserved", query: project(" LEFT JOIN bench2562_reserved c ON c.site=r.site AND c.program_id=r.program_id"),
			populate:  "INSERT INTO bench2562_reserved SELECT " + values + reserve + joined,
			keyUpdate: "INSERT INTO bench2562_reserved SELECT " + values + reserve + joined + key + upsert},
		{name: "epg", query: project(" LEFT JOIN bench2562_epg c ON c.site=r.site AND c.program_id=r.program_id"),
			populate:  "INSERT INTO bench2562_epg SELECT " + values + epg + joined,
			keyUpdate: "INSERT INTO bench2562_epg SELECT " + values + epg + joined + key + upsert},
		{name: "generation", query: project(" LEFT JOIN bench2562_active a ON a.singleton LEFT JOIN bench2562_generation c ON c.generation=a.generation AND c.site=r.site AND c.program_id=r.program_id"),
			populate:  "INSERT INTO bench2562_generation SELECT (SELECT generation+1 FROM bench2562_active WHERE singleton)," + values + reserve + joined,
			keyUpdate: "INSERT INTO bench2562_generation SELECT (SELECT generation FROM bench2562_active WHERE singleton)," + values + reserve + joined + key + upsert},
	}
}

func TestMySQLReservationPrecomputeProbe(t *testing.T) {
	out := os.Getenv("ROKUBAN_E20_2562_OUTPUT")
	if out == "" {
		t.Skip("set ROKUBAN_E20_2562_OUTPUT")
	}
	db := mysqltest.SetupDB(t)
	seedMySQLPrecompute(t, db)
	ctx := t.Context()
	cases := mysql2562Queries(t)
	for _, c := range cases[1:] {
		for round := 0; round < 3; round++ {
			tx, err := db.BeginTx(ctx, nil)
			if err != nil {
				t.Fatal(err)
			}
			start := time.Now()
			table := map[string]string{"reserved": "bench2562_reserved", "epg": "bench2562_epg"}[c.name]
			if table != "" {
				if _, err := tx.ExecContext(ctx, "DELETE FROM "+table); err != nil {
					t.Fatal(err)
				}
			}
			got, err := tx.ExecContext(ctx, c.populate)
			if err != nil {
				t.Fatal(err)
			}
			n, err := got.RowsAffected()
			if err != nil {
				t.Fatal(err)
			}
			if c.name == "generation" {
				if _, err := tx.ExecContext(ctx, "UPDATE bench2562_active SET generation=generation+1 WHERE singleton"); err != nil {
					t.Fatal(err)
				}
			}
			if err := tx.Commit(); err != nil {
				t.Fatal(err)
			}
			t.Logf("rebuild variant=%s round=%d rows=%d ms=%.3f", c.name, round+1, n, float64(time.Since(start))/float64(time.Millisecond))
			if c.name == "generation" {
				start = time.Now()
				if _, err := db.ExecContext(ctx, "DELETE FROM bench2562_generation WHERE generation < (SELECT generation FROM bench2562_active WHERE singleton)"); err != nil {
					t.Fatal(err)
				}
				t.Logf("generation prune round=%d ms=%.3f", round+1, float64(time.Since(start))/float64(time.Millisecond))
			}
		}
	}
	assertMySQL2562Series(t, db, cases, "棚1")
	mysql2562Compare(t, db, cases)
	for _, i := range []int{0, 1} {
		if err := mysql2562Update(ctx, db, cases[1:], i); err != nil {
			t.Fatal(err)
		}
		want := "棚1"
		if i == 1 {
			want = "未分類 ベンチマーク変更"
		}
		assertMySQL2562Series(t, db, cases, want)
		mysql2562Compare(t, db, cases)
	}

	newServer := func(c mysql2562Variant) *httptest.Server {
		s := httptest.NewServer(api.NewRouter(api.RouterConfig{ReservationStore: &mysql2562HTTPStore{
			Reservations: NewReservations(db), db: db, query: c.query,
		}}))
		t.Cleanup(s.Close)
		s.Client().Timeout = 10 * time.Second
		return s
	}
	const route = "/api/reservations/compact?grouping=series"
	// The prior SQL parity checks deliberately exercised and canceled the slow baseline.
	// Reset source+candidate rows so the HTTP before/after probe starts from a known state.
	if err := mysql2562Update(ctx, db, cases[1:], 0); err != nil {
		t.Fatal(err)
	}
	assertMySQL2562Series(t, db, cases, "棚1")

	base := newServer(cases[0])
	base.Client().Timeout = 30 * time.Second
	if _, err := base.Client().Get(base.URL + route); err != nil {
		t.Logf("current baseline compact HTTP request was censored at 30s: %v", err)
	} else {
		t.Log("current baseline compact HTTP request completed within 30s")
	}
	candidates := make([]*httptest.Server, 0, len(cases)-1)
	for _, c := range cases[1:] {
		candidates = append(candidates, newServer(c))
	}
	responseBytes := func(srv *httptest.Server) ([]byte, error) {
		res, err := srv.Client().Get(srv.URL + route)
		if err != nil {
			return nil, err
		}
		defer res.Body.Close()
		body, err := io.ReadAll(res.Body)
		if err != nil {
			return nil, err
		}
		if res.StatusCode != http.StatusOK || len(body) == 0 {
			return nil, fmt.Errorf("HTTP %d size %d", res.StatusCode, len(body))
		}
		return body, nil
	}
	var candidateBody []byte
	for i, srv := range candidates {
		body, err := responseBytes(srv)
		if err != nil {
			t.Fatalf("candidate %s HTTP: %v", cases[i+1].name, err)
		}
		if i == 0 {
			candidateBody = body
		} else if !bytes.Equal(body, candidateBody) {
			t.Fatalf("candidate %s compact HTTP body differs", cases[i+1].name)
		}
	}
	t.Logf("candidate compact HTTP bodies match (%d bytes); baseline HTTP parity is bounded/unmeasured if it exceeded 30s", len(candidateBody))
	if err := waitMySQL2562Idle(t, db, 10*time.Second); err != nil {
		t.Fatal(err)
	}
	initial := append([]byte(nil), candidateBody...)
	for _, c := range cases[1:] {
		if err := mysql2562Update(ctx, db, []mysql2562Variant{c}, 1); err != nil {
			t.Fatal(err)
		}
	}
	assertMySQL2562Series(t, db, cases, "未分類 ベンチマーク変更")
	candidateBody = nil
	for i, srv := range candidates {
		body, err := responseBytes(srv)
		if err != nil {
			t.Fatalf("mutated candidate %s HTTP: %v", cases[i+1].name, err)
		}
		if i == 0 {
			candidateBody = body
		} else if !bytes.Equal(body, candidateBody) {
			t.Fatalf("mutated candidate %s compact HTTP body differs", cases[i+1].name)
		}
	}
	if bytes.Equal(initial, candidateBody) {
		t.Fatal("candidate compact HTTP did not reflect title mutation")
	}
	t.Log("all candidate caches reflect title mutation in production compact HTTP")
	if err := mysql2562Update(ctx, db, cases[1:], 0); err != nil {
		t.Fatal(err)
	}
	file, err := os.Create(filepath.Join(out, "http-candidates.csv"))
	if err != nil {
		t.Fatal(err)
	}
	defer file.Close()
	w := csv.NewWriter(file)
	if err := w.Write([]string{"phase", "workers", "variant", "sample", "latency_ns", "update_count", "update_max_ns"}); err != nil {
		t.Fatal(err)
	}
	for _, updating := range []bool{false, true} {
		for _, n := range []int{1, 4, 8} {
			for i, c := range cases[1:] {
				if err := mysql2562Update(ctx, db, cases[1:], 0); err != nil {
					t.Fatal(err)
				}
				srv := candidates[i]
				if _, err := responseBytes(srv); err != nil {
					t.Fatalf("%s preflight compact HTTP: %v", c.name, err)
				}
				read := func() error {
					res, err := srv.Client().Get(srv.URL + route)
					if err != nil {
						return err
					}
					defer res.Body.Close()
					size, err := io.Copy(io.Discard, res.Body)
					if err != nil {
						return err
					}
					if res.StatusCode != http.StatusOK || size == 0 {
						return fmt.Errorf("HTTP %d size %d", res.StatusCode, size)
					}
					return nil
				}
				mysql2562Measure(t, db, c, n, updating, w, read)
			}
		}
	}

	w.Flush()
	if err := w.Error(); err != nil {
		t.Fatal(err)
	}
}

type mysql2562HTTPStore struct {
	*Reservations
	db    *sql.DB
	query string
}

func (m *mysql2562HTTPStore) ListReservations(ctx context.Context) ([]store.ReservationDetails, error) {
	return queryRows(ctx, m.db, "benchmark candidate", m.query, func(rows *sql.Rows) (store.ReservationDetails, error) { return scanReservationDetails(rows) })
}

func waitMySQL2562Idle(t *testing.T, db *sql.DB, timeout time.Duration) error {
	t.Helper()
	deadline := time.Now().Add(timeout)
	for {
		var active int
		err := db.QueryRowContext(t.Context(), `
			SELECT count(*) FROM information_schema.processlist
			WHERE db=DATABASE() AND command <> 'Sleep'
			  AND TRIM(info) NOT LIKE 'SELECT count(*) FROM information_schema.processlist%'`).Scan(&active)
		if err != nil {
			return fmt.Errorf("inspect MySQL processlist: %w", err)
		}
		if active == 0 {
			t.Log("MySQL processlist idle before candidate HTTP sampling")
			return nil
		}
		if time.Now().After(deadline) {
			return fmt.Errorf("MySQL processlist still has %d active statements after %s", active, timeout)
		}
		time.Sleep(200 * time.Millisecond)
	}
}

func assertMySQL2562Series(t *testing.T, db *sql.DB, variants []mysql2562Variant, want string) {
	t.Helper()
	for _, c := range variants[1:] {
		var query string
		switch c.name {
		case "reserved":
			query = "SELECT series FROM bench2562_reserved WHERE site='bench' AND program_id=1"
		case "epg":
			query = "SELECT series FROM bench2562_epg WHERE site='bench' AND program_id=1"
		case "generation":
			query = "SELECT series FROM bench2562_generation WHERE generation=(SELECT generation FROM bench2562_active WHERE singleton) AND site='bench' AND program_id=1"
		}
		var got string
		if err := db.QueryRowContext(t.Context(), query).Scan(&got); err != nil {
			t.Fatalf("read %s cache ownership: %v", c.name, err)
		}
		if got != want {
			t.Fatalf("%s cache series ownership got %q want %q", c.name, got, want)
		}
	}
	t.Logf("candidate cache ownership for program 1: %q", want)
}

func mysql2562Compare(t *testing.T, db *sql.DB, variants []mysql2562Variant) {
	t.Helper()
	var base []store.ReservationDetails
	for i, c := range variants[1:] {
		ctx, cancel := context.WithTimeout(t.Context(), 60*time.Second)
		started := time.Now()
		result, err := queryRows(ctx, db, "benchmark reservations", c.query, func(rows *sql.Rows) (store.ReservationDetails, error) { return scanReservationDetails(rows) })
		cancel()
		t.Logf("full candidate compare variant=%s elapsed=%s rows=%d err=%v", c.name, time.Since(started), len(result), err)
		if err != nil || len(result) != 2000 {
			t.Fatalf("%s got %d rows, %v", c.name, len(result), err)
		}
		if i == 0 {
			base = result
			var missing int
			for _, row := range base {
				if row.Series == nil {
					missing++
				}
			}
			if missing < 20 {
				t.Fatalf("missing EPG rows not represented: %d", missing)
			}
		} else {
			for j, row := range result {
				if !reflect.DeepEqual(row, base[j]) {
					t.Fatalf("%s candidate mismatch at row %d: got=%v want=%v", c.name, j, row.Series, base[j].Series)
				}
			}
		}
	}
	var plan string
	if err := db.QueryRowContext(t.Context(), "EXPLAIN FORMAT=JSON "+variants[0].query).Scan(&plan); err != nil {
		t.Fatalf("baseline EXPLAIN: %v", err)
	}
	t.Logf("baseline EXPLAIN FORMAT=JSON: %.2000s", plan)
	ctx, cancel := context.WithTimeout(t.Context(), 30*time.Second)
	started := time.Now()
	baseline, err := queryRows(ctx, db, "baseline full result", variants[0].query, func(rows *sql.Rows) (store.ReservationDetails, error) { return scanReservationDetails(rows) })
	cancel()
	if err == nil {
		t.Logf("baseline full result elapsed=%s rows=%d", time.Since(started), len(baseline))
		if len(baseline) != 2000 {
			t.Fatalf("baseline got %d rows", len(baseline))
		}
		for i, row := range baseline {
			if !reflect.DeepEqual(row, base[i]) {
				t.Fatalf("baseline full result mismatch at row %d", i)
			}
		}
		return
	}
	t.Logf("baseline full result exceeded 30s; censored, trying first 20 rows (%v)", err)
	ctx, cancel = context.WithTimeout(t.Context(), 30*time.Second)
	defer cancel()
	started = time.Now()
	baseline, err = queryRows(ctx, db, "baseline first 20 reservations", variants[0].query+" LIMIT 20", func(rows *sql.Rows) (store.ReservationDetails, error) { return scanReservationDetails(rows) })
	if err != nil {
		if ctx.Err() != nil {
			t.Logf("baseline first 20 rows also exceeded 30s; full baseline parity unmeasured (%v)", ctx.Err())
			return
		}
		t.Fatalf("baseline sample query: %v", err)
	}
	t.Logf("baseline first 20 rows elapsed=%s rows=%d", time.Since(started), len(baseline))
	if len(baseline) != 20 {
		t.Fatalf("baseline sample got %d rows", len(baseline))
	}
	for _, c := range variants[1:] {
		result, err := queryRows(t.Context(), db, "candidate first 20 reservations", c.query+" LIMIT 20", func(rows *sql.Rows) (store.ReservationDetails, error) { return scanReservationDetails(rows) })
		if err != nil || len(result) != len(baseline) {
			t.Fatalf("%s sample got %d rows, %v", c.name, len(result), err)
		}
		for j, row := range result {
			if !reflect.DeepEqual(row, baseline[j]) {
				t.Fatalf("%s baseline sample mismatch at row %d", c.name, j)
			}
		}
	}
}

func mysql2562Measure(t *testing.T, db *sql.DB, c mysql2562Variant, n int, updating bool, w *csv.Writer, read func() error) {
	t.Helper()
	ctx := t.Context()
	const total = 120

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
	var wg sync.WaitGroup
	var writes []time.Duration
	phase := "steady"
	stop := make(chan struct{})
	done := make(chan struct{})
	if updating {
		phase = "title updates"
		go func() {
			defer close(done)
			tick := time.NewTicker(30 * time.Millisecond)
			defer tick.Stop()
			for i := 0; ; i++ {
				select {
				case <-stop:
					return
				case <-tick.C:
				}
				start := time.Now()
				if err := mysql2562Update(ctx, db, []mysql2562Variant{c}, i); err != nil {
					errs <- err
					return
				}
				writes = append(writes, time.Since(start))
			}
		}()
	}
	for range n {
		wg.Go(func() {
			for i := range jobs {
				start := time.Now()
				if err := read(); err != nil {
					errs <- err
				}
				times[i] = time.Since(start)
			}
		})
	}
	wg.Wait()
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
		if err := w.Write([]string{phase, strconv.Itoa(n), c.name, strconv.Itoa(i), strconv.FormatInt(int64(x), 10), strconv.Itoa(len(writes)), strconv.FormatInt(maxWrite, 10)}); err != nil {
			t.Fatal(err)
		}
	}
	slices.Sort(times)
	t.Logf("candidate-http phase=%q workers=%d variant=%s p50=%s p95=%s p99=%s max=%s over50=%d updates=%d maxUpdate=%s", phase, n, c.name,
		times[59], times[113], times[118], times[119], over, len(writes), time.Duration(maxWrite))
}

func mysql2562Update(ctx context.Context, db *sql.DB, variants []mysql2562Variant, i int) error {
	tx, err := db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	title := []string{"シリーズ000 第1回", "未分類 ベンチマーク変更"}[i%2]
	key := []string{"シリーズ000", "未分類 ベンチマーク変更"}[i%2]
	if _, err := tx.ExecContext(ctx, "UPDATE epg_programs SET name=?,series_key=? WHERE site='bench' AND program_id=1", title, key); err != nil {
		return err
	}
	for _, c := range variants {
		if c.keyUpdate != "" {
			if _, err := tx.ExecContext(ctx, c.keyUpdate); err != nil {
				return err
			}
		}
	}
	return tx.Commit()
}
