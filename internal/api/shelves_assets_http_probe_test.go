package api

import (
	"context"
	"encoding/csv"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"reflect"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/fetburner/rokuban/internal/store"
)

// Only the direct shelf query is replaced. All other methods and the complete
// route, validation, router middleware and response mapper remain unchanged.
type shelfAssetsHTTPStore struct {
	store.RecordingQuery
	query func(context.Context, store.RecordingFilter) ([]store.RecordingShelf, error)
}

func (s shelfAssetsHTTPStore) Shelves(ctx context.Context, f store.RecordingFilter) ([]store.RecordingShelf, error) {
	return s.query(ctx, f)
}

func shelfAssetsHTTPRead(ctx context.Context, client *http.Client, endpoint string) ([]RecordingShelf, time.Duration, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, endpoint, nil)
	if err != nil {
		return nil, 0, err
	}
	start := time.Now()
	resp, err := client.Do(req)
	if err != nil {
		return nil, 0, err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		body, _ := io.ReadAll(io.LimitReader(resp.Body, 4096))
		return nil, 0, fmt.Errorf("%s: %d: %s", endpoint, resp.StatusCode, body)
	}
	var shelves []RecordingShelf
	d := json.NewDecoder(resp.Body)
	if err := d.Decode(&shelves); err != nil {
		return nil, 0, err
	}
	if err := d.Decode(new(any)); err != io.EOF {
		return nil, 0, fmt.Errorf("trailing data after shelves: %v", err)
	}
	return shelves, time.Since(start), nil
}

// Run after the existing diagnostic has seeded and compared the same fixture;
// runCandidate should return store results through the production row scanner.
func runShelfAssetsHTTPProbe(t *testing.T, ctx context.Context, pool *pgxpool.Pool, outDir string,
	runCandidate func(context.Context, store.RecordingFilter) ([]store.RecordingShelf, error),
) {
	t.Helper()
	baseline := NewTestServer(t, pool, func(cfg *RouterConfig) { cfg.ShelfSnapshots = nil })
	candidate := NewTestServer(t, pool, func(cfg *RouterConfig) {
		cfg.RecordingQuery = shelfAssetsHTTPStore{RecordingQuery: cfg.RecordingQuery, query: runCandidate}
		cfg.ShelfSnapshots = nil
	})
	client := &http.Client{Timeout: 30 * time.Second}
	defer client.CloseIdleConnections()
	type route struct {
		name string
		q    url.Values
	}
	cases := []route{
		{"unfiltered", nil},
		{"genre-period", url.Values{"genre": {"7"}, "from": {benchPeriodFrom.Format(time.RFC3339)}, "to": {benchPeriodTo.Format(time.RFC3339)}}},
		{"keyword", url.Values{"q": {benchKeywordFilter.Q}}},
		{"site-narrow", url.Values{"site": {"secondary"}}},
        {"site-broad", url.Values{"site": {"default"}}},
        {"keyword-broad", url.Values{"q": {"シリーズ"}}},
        {"period-broad", url.Values{"from": {"2019-01-01T00:00:00Z"}, "to": {"2022-01-01T00:00:00Z"}}},
	}
	rows := [][]string{{"shape", "variant", "round", "elapsed_ns"}}
	for _, tc := range cases {
		b0, b1 := baseline.URL+"/api/recording-shelves", candidate.URL+"/api/recording-shelves"
		if encoded := tc.q.Encode(); encoded != "" {
			b0 += "?" + encoded
			b1 += "?" + encoded
		}
		want, _, err := shelfAssetsHTTPRead(ctx, client, b0)
		if err != nil || len(want) == 0 {
			t.Fatalf("baseline %s yielded %d shelves: %v", tc.name, len(want), err)
		}
		var times [2][]time.Duration
		urls := [2]string{b0, b1}
		variants := [2]string{"current", "set-wise-eligible"}
		const warm, measured = 2, 20
		for round := 0; round < warm+measured; round++ {
			for step := 0; step < 2; step++ {
				v := (round + step) % 2
				got, elapsed, err := shelfAssetsHTTPRead(ctx, client, urls[v])
				if err != nil {
					t.Fatalf("HTTP %s %s round %d: %v", tc.name, variants[v], round+1, err)
				}
				if !reflect.DeepEqual(got, want) {
					t.Fatalf("HTTP %s %s round %d: ordered response differs (shelves=%d vs %d)", tc.name, variants[v], round+1, len(got), len(want))
				}
				if round >= warm {
					times[v] = append(times[v], elapsed)
					rows = append(rows, []string{tc.name, variants[v], fmt.Sprint(round-warm+1), fmt.Sprint(elapsed.Nanoseconds())})
				}
			}
		}
		m0, m1 := shelfProbePercentile(times[0], .5), shelfProbePercentile(times[1], .5)
		p0, p1 := shelfProbePercentile(times[0], .95), shelfProbePercentile(times[1], .95)
		for n, values := range times {
			var over50 int
			for _, value := range values {
				if value > 50*time.Millisecond {
					over50++
				}
			}
			t.Logf("shelf-assets HTTP case=%s variant=%s shelves=%d samples=%d p50=%s p95=%s p99=%s max=%s over50=%d",
				tc.name, variants[n], len(want), len(values), shelfProbePercentile(values, .5), shelfProbePercentile(values, .95),
				shelfProbePercentile(values, .99), shelfProbePercentile(values, 1), over50)
		}
		broad := tc.name == "unfiltered" || tc.name == "site-broad" || tc.name == "keyword-broad" || tc.name == "period-broad"
        if broad && float64(m1) > float64(m0)*1.05 { t.Logf("HTTP gate FAIL %s: broad median regressed >5%%",tc.name) }
        if !broad && (float64(m1)>float64(m0)*.85 || p1>p0) {t.Logf("HTTP gate FAIL %s: selective median improved <15%% or p95 regressed",tc.name)}
	}
	if outDir != "" {
		if err := os.MkdirAll(outDir, 0o755); err != nil {
			t.Fatal(err)
		}
		f, err := os.Create(filepath.Join(outDir, "e20-2564-http.csv"))
		if err != nil {
			t.Fatal(err)
		}
		w := csv.NewWriter(f)
		w.WriteAll(rows)
		if err := w.Error(); err != nil {
			_ = f.Close()
			t.Fatal(err)
		}
		if err := f.Close(); err != nil {
			t.Fatal(err)
		}
	}
}
