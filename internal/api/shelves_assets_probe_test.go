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
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/fetburner/rokuban/internal/db"
	"github.com/fetburner/rokuban/internal/store"
	"github.com/fetburner/rokuban/internal/store/pgstore"
)

const shelfAssetsProbeDatabaseName = "rokuban_e20_2564_bench"

type shelfAssetsProbeCase struct {
	name      string
	filter    store.RecordingFilter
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
		{name:"genre-period", filter:benchGenrePeriodFilter},
		{name:"keyword", filter:benchKeywordFilter},
		{name:"site", filter:store.RecordingFilter{Sites:[]string{"secondary"}}},
	}
	outDir := os.Getenv("ROKUBAN_E20_2564_OUT_DIR")
	var samples [][]string
	var plans [][]string
	for _, tc := range cases {
		currentSQL,args,err:=pgstore.ProbeE202564ShelvesSQL(tc.filter,"",false)
        if err!=nil { t.Fatal(err) }
        candidateSQL,candidateArgs,err:=pgstore.ProbeE202564ShelvesSQL(tc.filter,"",true)
        if err!=nil { t.Fatal(err) }
        if len(args)<1 || len(candidateArgs)!=len(args) { t.Fatal("expected same bind count") }
        var allStores bool
        if err:=pool.QueryRow(ctx,"SELECT $1::text IS NULL",pgx.QueryExecModeExec,candidateArgs[0]).Scan(&allStores); err!=nil || !allStores { t.Fatalf("expected NULL for all places: %v",err) }
        recs:=pgstore.NewRecordings(pool,"")
        runCandidate:=func()(map[string]shelfResult,error){
            rows,e:=recs.ProbeE202564Shelves(ctx,tc.filter,true)
            if e!=nil {return nil,e}
            return shelfResultsFromStore(rows),nil
        }
		production, err := queryProductionShelves(ctx,pool,tc.filter)
		if err != nil { t.Fatalf("%s production query: %v",tc.name,err) }
		candidate, err := runCandidate()
		if err != nil { t.Fatalf("%s candidate: %v",tc.name,err) }
		checkSameShelves(t,tc.name+" candidate vs production",candidate,production)
        if t.Failed() {t.FailNow()}
        t.Logf("probe parity case=%s shelves=%d",tc.name,len(production))

		for _, variant := range []struct{name,sql string}{{"current-bound",currentSQL},{"set-wise-eligible",candidateSQL}} {
			var raw []byte
			err := pool.QueryRow(ctx,"EXPLAIN (ANALYZE, BUFFERS, TIMING ON, FORMAT JSON) "+variant.sql,append([]any{pgx.QueryExecModeExec},args...)...).Scan(&raw)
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
				if variant=="current" { got,err=queryProductionShelves(ctx,pool,tc.filter) } else { got,err=runCandidate() }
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
    if t.Failed() {t.FailNow()}
    recs:=pgstore.NewRecordings(pool,"")
    runCandidate:=func(c context.Context,f store.RecordingFilter)([]store.RecordingShelf,error) {
        return recs.ProbeE202564Shelves(c,f,true)
    }
    runShelfAssetsHTTPProbe(t,ctx,pool,outDir,runCandidate)
    t.Run("copy-visibility",func(t *testing.T){
        shape:=func(name string,f store.RecordingFilter,scoped bool)shelfShape{
            return shelfShape{name:name,run:func()(map[string]shelfResult,error){
                if !scoped {return queryProductionShelves(ctx,pool,f)}
                rows,err:=runCandidate(ctx,f)
                if err!=nil{return nil,err}
                return shelfResultsFromStore(rows),nil
            }}
        }
        // The existing fixture helper expects entries 6/7 and 8/9 to be the filtered pairs.
        empty:=store.RecordingFilter{}
        a,b:=shape("stock",empty,false),shape("scoped",empty,true)
        checkShelfCopyVisibility(t,ctx,pool,[]shelfShape{a,b,a,b,a,b,
            shape("stock genre",benchGenrePeriodFilter,false),shape("scoped genre",benchGenrePeriodFilter,true),
            shape("stock keyword",benchKeywordFilter,false),shape("scoped keyword",benchKeywordFilter,true)})
    })
}
