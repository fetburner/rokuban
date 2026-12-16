package api

import (
	"context"
	"encoding/csv"
	"fmt"
	"math"
	"net/url"
	"os"
	"path/filepath"
	"sort"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/fetburner/rokuban/internal/db"
	"github.com/fetburner/rokuban/internal/store"
)

const shelfAssetsProbeDatabaseName = "rokuban_e20_2564_bench"

type shelfAssetsProbeCase struct {
	name      string
	filter    store.RecordingFilter
	predicate string
}

func shelfAssetsProbeQueries(predicate string) (current, candidate string) {
	liveWhere := "WHERE r.deleted_at IS NULL AND r.superseded_at IS NULL"
	if predicate != "" {
		liveWhere += "\n      AND " + predicate
	}
	common := `
watched_events AS MATERIALIZED (
    SELECT DISTINCT r.network_id, r.service_id, r.program_start_at
    FROM recordings r
    JOIN recording_watched w ON w.recording_id = r.id
),
live AS (
    SELECT r.id, r.title, r.program_start_at, r.network_id, r.service_id,
           rs.value, pa.recording_id AS playable_recording_id,
           we.network_id AS watched_network_id
    FROM recordings r
    JOIN recording_series rs ON rs.recording_id = r.id
    LEFT JOIN watched_events we
      ON we.network_id = r.network_id
     AND we.service_id = r.service_id
     AND we.program_start_at = r.program_start_at
    `
	current = "WITH playable_assets AS (\n" +
		"    SELECT DISTINCT ma.recording_id\n" +
		"    FROM media_assets ma\n" +
		"    JOIN LATERAL active_media_asset_copies(ma.id, $1::text) c ON true\n" +
		"    WHERE ma.kind IN ('original', 'encoded')\n" +
		"),\n" + common +
		"    LEFT JOIN playable_assets pa ON pa.recording_id = r.id\n" +
		"    " + liveWhere + "\n)\n" + shelfAssetsProbeAggregate
	candidate = "WITH " + common +
		`    LEFT JOIN LATERAL (
        SELECT ma.recording_id
        FROM media_assets ma
        JOIN LATERAL active_media_asset_copies(ma.id, $1::text) c ON true
        WHERE ma.recording_id = r.id
          AND ma.kind IN ('original', 'encoded')
        LIMIT 1
    ) pa ON true
    ` + liveWhere + "\n)\n" + shelfAssetsProbeAggregate
	return current, candidate
}

const shelfAssetsProbeAggregate = `
SELECT l.value,
       (array_agg(l.title ORDER BY l.program_start_at DESC, l.id DESC))[1]::text AS title,
       count(*) AS recording_count,
       count(*) FILTER (WHERE l.playable_recording_id IS NOT NULL) AS playable_count,
       (count(DISTINCT (l.network_id, l.service_id, l.program_start_at))
           FILTER (WHERE l.playable_recording_id IS NOT NULL AND l.watched_network_id IS NULL))::bigint AS unwatched_count,
       max(l.program_start_at)::timestamptz AS latest_start_at,
       (array_agg(l.id ORDER BY l.program_start_at DESC, l.id DESC))[1]::bigint AS representative_id
FROM live l
GROUP BY l.value
ORDER BY recording_count DESC, l.value ASC NULLS LAST`

func queryShelfAssetsProbe(ctx context.Context, pool *pgxpool.Pool, query string) (map[string]shelfResult, error) {
	rows, err := pool.Query(ctx, query, pgx.QueryExecModeExec, "")
	if err != nil { return nil, err }
	defer rows.Close()
	out := make(map[string]shelfResult)
	for rows.Next() {
		var value pgtype.Text
		var got shelfResult
		if err := rows.Scan(&value, &got.title, &got.recording, &got.playable,
			&got.unwatched, &got.latest, &got.representative); err != nil { return nil, err }
		var v *string
		if value.Valid { v = &value.String }
		out[shelfKey(v)] = got
	}
	return out, rows.Err()
}

func shelfProbePercentile(in []time.Duration, p float64) time.Duration {
	sorted := append([]time.Duration(nil), in...)
	sort.Slice(sorted, func(i, j int) bool { return sorted[i] < sorted[j] })
	idx := int(math.Ceil(p*float64(len(sorted)))) - 1
	if idx < 0 { idx = 0 }
	if idx >= len(sorted) { idx = len(sorted)-1 }
	return sorted[idx]
}

func TestShelfAssetsScopedProbe(t *testing.T) {
	rawURL := os.Getenv(shelfBenchmarkDatabaseURL)
	if rawURL == "" { t.Skip(shelfBenchmarkDatabaseURL + " not set") }
	u, err := url.Parse(rawURL)
	if err != nil || u.Path != "/"+shelfAssetsProbeDatabaseName || u.Hostname() != "127.0.0.1" {
		t.Fatalf("refusing to mutate non-disposable benchmark database: need 127.0.0.1/%s", shelfAssetsProbeDatabaseName)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 18*time.Minute)
	defer cancel()
	if err := db.MigrateUp(ctx, rawURL); err != nil { t.Fatalf("migrate disposable DB: %v", err) }
	cfg, err := pgxpool.ParseConfig(rawURL)
	if err != nil { t.Fatal(err) }
	cfg.MinConns, cfg.MaxConns = 1, 1
	cfg.ConnConfig.DefaultQueryExecMode = pgx.QueryExecModeCacheStatement
	pool, err := pgxpool.NewWithConfig(ctx, cfg)
	if err != nil { t.Fatal(err) }
	defer pool.Close()
	conn, err := pool.Acquire(ctx)
	if err != nil { t.Fatal(err) }
	seedShelfBenchmark(t, conn.Conn())
	conn.Release()
	reevaluateAndVacuumShelfBenchmark(t, pool)
	var version,jit,workMemory string
	if err := pool.QueryRow(ctx, "SELECT version(),current_setting('jit'),current_setting('work_mem')").Scan(&version,&jit,&workMemory);err!=nil {t.Fatal(err)}
	t.Logf("probe settings server=%s jit=%s work_mem=%s",version,jit,workMemory)

	cases := []shelfAssetsProbeCase{
		{name:"unfiltered", filter:store.RecordingFilter{}},
		{name:"genre-period", filter:benchGenrePeriodFilter, predicate:benchGenrePeriodPredicate},
		{name:"keyword", filter:benchKeywordFilter, predicate:benchKeywordPredicate},
		{name:"site", filter:store.RecordingFilter{Sites:[]string{"secondary"}}, predicate:"r.site = 'secondary'"},
	}
	outDir := os.Getenv("ROKUBAN_E20_2564_OUT_DIR")
	var samples [][]string
	var plans [][]string
	for _, tc := range cases {
		currentSQL, candidateSQL := shelfAssetsProbeQueries(tc.predicate)
		current, err := queryShelfAssetsProbe(ctx,pool,currentSQL)
		if err != nil { t.Fatalf("%s current clone: %v",tc.name,err) }
		production, err := queryProductionShelves(ctx,pool,tc.filter)
		if err != nil { t.Fatalf("%s production query: %v",tc.name,err) }
		checkSameShelves(t,tc.name+" current clone vs production",current,production)
		candidate, err := queryShelfAssetsProbe(ctx,pool,candidateSQL)
		if err != nil { t.Fatalf("%s candidate: %v",tc.name,err) }
		checkSameShelves(t,tc.name+" candidate vs production",candidate,production)

		for _, variant := range []struct{name,sql string}{{"current-clone",currentSQL},{"scoped-lateral",candidateSQL}} {
			var raw []byte
			err := pool.QueryRow(ctx,"EXPLAIN (ANALYZE, BUFFERS, TIMING ON, FORMAT JSON) "+variant.sql,pgx.QueryExecModeExec,"").Scan(&raw)
			if err != nil { t.Fatalf("%s %s explain: %v",tc.name,variant.name,err) }
			plans=append(plans,[]string{tc.name,variant.name,string(raw)})
			t.Logf("probe explain case=%s variant=%s json=%s",tc.name,variant.name,raw)
		}

		baseSamples,candidateSamples:=make([]time.Duration,0,12),make([]time.Duration,0,12)
		for round:=0;round<14;round++ {
			order:=[]string{"current","candidate"}
			if round%2==1 { order=[]string{"candidate","current"} }
			for _,variant:=range order {
				started:=time.Now()
				var got map[string]shelfResult
				if variant=="current" { got,err=queryProductionShelves(ctx,pool,tc.filter) } else { got,err=queryShelfAssetsProbe(ctx,pool,candidateSQL) }
				elapsed:=time.Since(started)
				if err!=nil { t.Fatalf("%s %s round %d: %v",tc.name,variant,round+1,err) }
				checkSameShelves(t,tc.name+" "+variant,got,production)
				if round>=2 {
					if variant=="current" { baseSamples=append(baseSamples,elapsed) } else { candidateSamples=append(candidateSamples,elapsed) }
					samples=append(samples,[]string{tc.name,variant,fmt.Sprint(round+1),elapsed.String()})
				}
			}
		}
		base50,cand50:=shelfProbePercentile(baseSamples,.50),shelfProbePercentile(candidateSamples,.50)
		base95,cand95:=shelfProbePercentile(baseSamples,.95),shelfProbePercentile(candidateSamples,.95)
		base99,cand99:=shelfProbePercentile(baseSamples,.99),shelfProbePercentile(candidateSamples,.99)
		baseMax,candMax:=shelfProbePercentile(baseSamples,1),shelfProbePercentile(candidateSamples,1)
		improvement:=(1-float64(cand50)/float64(base50))*100
		t.Logf("probe summary case=%s current_p50=%s current_p95=%s candidate_p50=%s candidate_p95=%s current_p99=%s candidate_p99=%s current_max=%s candidate_max=%s median_improvement_pct=%.2f",tc.name,base50,base95,cand50,cand95,base99,cand99,baseMax,candMax,improvement)
		if tc.name=="unfiltered" && float64(cand50)>float64(base50)*1.05 { t.Logf("predeclared gate FAIL: broad median regression exceeds 5%%") }
		if tc.name!="unfiltered" && (improvement<15 || cand95>base95) { t.Logf("predeclared gate FAIL: filtered improvement below 15%% or p95 regressed") }
	}
	if outDir!="" {
		if err:=os.MkdirAll(outDir,0o755);err!=nil { t.Fatal(err) }
		writeCSV:=func(name string, records [][]string) {
			f,err:=os.Create(filepath.Join(outDir,name));if err!=nil { t.Fatal(err) };defer f.Close()
			w:=csv.NewWriter(f);if err:=w.Write(records[0]);err!=nil { t.Fatal(err) };w.WriteAll(records[1:]);w.Flush();if err:=w.Error();err!=nil { t.Fatal(err) }
		}
		writeCSV("e20-2564-samples.csv",append([][]string{{"case","variant","round","elapsed"}},samples...))
		writeCSV("e20-2564-plans.csv",append([][]string{{"case","variant","explain_json"}},plans...))
	}
}
