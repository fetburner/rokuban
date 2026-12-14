// ci-extra-files: .github/workflows/ci.yml

package main

import (
	"context"
	"encoding/json"
	"fmt"
	"maps"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"sync"
	"testing"

	"github.com/goccy/go-yaml"
)

const (
	testMainRef = "refs/heads/main"
	testAPIBase = "/repos/example/rokuban/actions/caches"
)

func ciKey(lane, slot, goversion, deps, gen string) string {
	return fmt.Sprintf("rokuban-go-build-%s-Linux-X64-linux-amd64-%s-%s-%s-%s", lane, goversion, slot, deps, gen)
}

func idsOf(entries []cacheEntry) []int64 {
	var ids []int64
	for _, e := range entries {
		ids = append(ids, e.ID)
	}
	return ids
}

func TestGenerationKey(t *testing.T) {
	tests := []struct {
		name      string
		key       string
		wantGroup string
		wantGen   int64
		wantOK    bool
	}{
		{"race", "rokuban-go-build-race-Linux-X64-linux-amd64-go1.27.1-0-0f3a9c-1234", "race/0", 1234, true},
		{"e2e shard 4", "rokuban-go-build-e2e-Linux-X64-linux-amd64-go1.27.1-4-0f3a9c-77", "e2e/4", 77, true},
		{"mysql all", "rokuban-go-build-mysql-Linux-X64-linux-amd64-go1.27.1-all-0f3a9c-5", "mysql/all", 5, true},
		{"s3fixture all", "rokuban-go-build-s3fixture-Linux-X64-linux-amd64-go1.27.1-all-0f3a9c-6", "s3fixture/all", 6, true},
		{"old mod prefix", "rokuban-go-mod-race-0-0f3a9c", "", 0, false},
		{"8 parts", "rokuban-go-build-race-Linux-X64-linux-amd64-go1.27.1-0-1234", "", 0, false},
		{"10 parts", "rokuban-go-build-race-Linux-X64-linux-amd64-go1.27.1-0-0f3a9c-5-1234", "", 0, false},
		{"generation 12a", "rokuban-go-build-race-Linux-X64-linux-amd64-go1.27.1-0-0f3a9c-12a", "", 0, false},
		{"generation +5", "rokuban-go-build-race-Linux-X64-linux-amd64-go1.27.1-0-0f3a9c-+5", "", 0, false},
		{"empty part", "rokuban-go-build-race--X64-linux-amd64-go1.27.1-0-0f3a9c-1234", "", 0, false},
		{"old format", "go-race-build-Linux-0-0f3a9c", "", 0, false},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			group, gen, ok := generationKey(tt.key)
			if ok != tt.wantOK {
				t.Fatalf("generationKey(%q) ok = %v, want %v", tt.key, ok, tt.wantOK)
			}
			if group != tt.wantGroup || gen != tt.wantGen {
				t.Errorf("generationKey(%q) = (%q, %d), want (%q, %d)", tt.key, group, gen, tt.wantGroup, tt.wantGen)
			}
		})
	}
}

func TestStaleEntries(t *testing.T) {
	tests := []struct {
		name    string
		entries []cacheEntry
		want    []int64
	}{
		{
			name: "same group keeps the highest generation",
			entries: []cacheEntry{
				{ID: 1, Ref: testMainRef, Key: ciKey("race", "0", "go1.27.1", "a", "99")},
				{ID: 2, Ref: testMainRef, Key: ciKey("race", "0", "go1.27.1", "b", "100")},
				{ID: 3, Ref: testMainRef, Key: ciKey("race", "0", "go1.26.0", "a", "7")},
			},
			want: []int64{1, 3},
		},
		{
			name: "lane and slot both separate groups",
			entries: []cacheEntry{
				{ID: 1, Ref: testMainRef, Key: ciKey("race", "0", "go1.27.1", "a", "5")},
				{ID: 2, Ref: testMainRef, Key: ciKey("race", "1", "go1.27.1", "a", "3")},
				{ID: 3, Ref: testMainRef, Key: ciKey("e2e", "0", "go1.27.1", "a", "4")},
			},
			want: nil,
		},
		{
			name: "main ref only",
			entries: []cacheEntry{
				{ID: 1, Ref: testMainRef, Key: ciKey("race", "0", "go1.27.1", "a", "5")},
				{ID: 2, Ref: "refs/pull/1/merge", Key: ciKey("race", "0", "go1.27.1", "a", "9")},
				{ID: 3, Ref: "refs/pull/1/merge", Key: ciKey("race", "0", "go1.27.1", "a", "2")},
			},
			want: nil,
		},
		{
			name: "malformed and other prefixes are never stale",
			entries: []cacheEntry{
				{ID: 1, Ref: testMainRef, Key: ciKey("race", "0", "go1.27.1", "a", "1")},
				{ID: 2, Ref: testMainRef, Key: "rokuban-go-mod-race-0-0f3a9c"},
				{ID: 3, Ref: testMainRef, Key: "go-race-build-Linux-0-0f3a9c"},
				{ID: 4, Ref: testMainRef, Key: "rokuban-go-build-race-Linux-X64-linux-amd64-go1.27.1-0-1"},
			},
			want: nil,
		},
		{
			name: "tie keeps the larger ID",
			entries: []cacheEntry{
				{ID: 10, Ref: testMainRef, Key: ciKey("race", "0", "go1.27.1", "a", "5")},
				{ID: 11, Ref: testMainRef, Key: ciKey("race", "0", "go1.27.1", "a", "5")},
			},
			want: []int64{10},
		},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			_, stale := partition(tt.entries)
			got := idsOf(stale)
			if !slices.Equal(got, tt.want) {
				t.Errorf("partition() stale IDs = %v, want %v", got, tt.want)
			}
		})
	}
}

type fakeGitHub struct {
	mu           sync.Mutex
	entries      []cacheEntry
	listStatus   int
	deleteStatus map[int64]int
	listQueries  []url.Values
	auths        []string
	deletes      []int64
}

func (f *fakeGitHub) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.auths = append(f.auths, r.Header.Get("Authorization"))
	switch {
	case r.Method == http.MethodGet && r.URL.Path == testAPIBase:
		f.listQueries = append(f.listQueries, r.URL.Query())
		if f.listStatus != 0 {
			w.WriteHeader(f.listStatus)
			return
		}
		page, _ := strconv.Atoi(r.URL.Query().Get("page"))
		per, _ := strconv.Atoi(r.URL.Query().Get("per_page"))
		lo := min((page-1)*per, len(f.entries))
		hi := min(lo+per, len(f.entries))
		_ = json.NewEncoder(w).Encode(map[string]any{
			"total_count":    len(f.entries),
			"actions_caches": f.entries[lo:hi],
		})
	case r.Method == http.MethodDelete && strings.HasPrefix(r.URL.Path, testAPIBase+"/"):
		id, err := strconv.ParseInt(strings.TrimPrefix(r.URL.Path, testAPIBase+"/"), 10, 64)
		if err != nil {
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		f.deletes = append(f.deletes, id)
		status, ok := f.deleteStatus[id]
		if !ok {
			status = http.StatusNoContent
		}
		w.WriteHeader(status)
	default:
		w.WriteHeader(http.StatusNotFound)
	}
}

func newTestClient(t *testing.T, f *fakeGitHub) client {
	t.Helper()
	srv := httptest.NewServer(f)
	t.Cleanup(srv.Close)
	return client{httpClient: srv.Client(), apiURL: srv.URL, repo: "example/rokuban", token: "test-token"}
}

func TestRunDeletesOlderGenerationsAcrossPages(t *testing.T) {
	var entries []cacheEntry
	for i := 1; i <= 101; i++ {
		entries = append(entries, cacheEntry{ID: int64(i), Ref: testMainRef, Key: ciKey("race", "0", "go1.27.1", "0f3a9c", strconv.Itoa(i))})
	}
	f := &fakeGitHub{entries: entries}
	var out strings.Builder
	err := run(context.Background(), newTestClient(t, f), &out)
	if err != nil {
		t.Fatalf("run() error = %v, want nil", err)
	}

	f.mu.Lock()
	defer f.mu.Unlock()
	var wantDeletes []int64
	for i := 1; i <= 100; i++ {
		wantDeletes = append(wantDeletes, int64(i))
	}
	if !slices.Equal(f.deletes, wantDeletes) {
		t.Errorf("DELETE IDs = %v, want %v", f.deletes, wantDeletes)
	}
	if len(f.listQueries) != 2 {
		t.Fatalf("list requests = %d, want 2", len(f.listQueries))
	}
	wantPages := []string{"1", "2"}
	for i, q := range f.listQueries {
		if got := q.Get("key"); got != "rokuban-go-build-" {
			t.Errorf("list request %d key = %q, want %q", i, got, "rokuban-go-build-")
		}
		if got := q.Get("ref"); got != "refs/heads/main" {
			t.Errorf("list request %d ref = %q, want %q", i, got, "refs/heads/main")
		}
		if got := q.Get("per_page"); got != "100" {
			t.Errorf("list request %d per_page = %q, want %q", i, got, "100")
		}
		if got := q.Get("page"); got != wantPages[i] {
			t.Errorf("list request %d page = %q, want %q", i, got, wantPages[i])
		}
	}
	for i, auth := range f.auths {
		if auth != "Bearer test-token" {
			t.Errorf("request %d Authorization = %q, want %q", i, auth, "Bearer test-token")
		}
	}
	wantLine := "rokuban-go-build- の entry 101 件のうち 100 件を消した"
	if !strings.Contains(out.String(), wantLine) {
		t.Errorf("output does not contain %q; output:\n%s", wantLine, out.String())
	}
}

func TestRunTreatsMissingEntryAsDeleted(t *testing.T) {
	f := &fakeGitHub{
		entries: []cacheEntry{
			{ID: 1, Ref: testMainRef, Key: ciKey("race", "0", "go1.27.1", "a", "1")},
			{ID: 2, Ref: testMainRef, Key: ciKey("race", "0", "go1.27.1", "a", "2")},
		},
		deleteStatus: map[int64]int{1: http.StatusNotFound},
	}
	var out strings.Builder
	if err := run(context.Background(), newTestClient(t, f), &out); err != nil {
		t.Errorf("run() error = %v, want nil", err)
	}
}

func TestRunContinuesAfterDeleteFailure(t *testing.T) {
	f := &fakeGitHub{
		entries: []cacheEntry{
			{ID: 1, Ref: testMainRef, Key: ciKey("race", "0", "go1.27.1", "a", "1")},
			{ID: 2, Ref: testMainRef, Key: ciKey("race", "0", "go1.27.1", "a", "2")},
			{ID: 3, Ref: testMainRef, Key: ciKey("race", "0", "go1.27.1", "a", "3")},
		},
		deleteStatus: map[int64]int{1: http.StatusInternalServerError},
	}
	var out strings.Builder
	err := run(context.Background(), newTestClient(t, f), &out)

	f.mu.Lock()
	defer f.mu.Unlock()
	if want := []int64{1, 2}; !slices.Equal(f.deletes, want) {
		t.Errorf("DELETE IDs = %v, want %v", f.deletes, want)
	}
	if err == nil {
		t.Fatal("run() error = nil, want non-nil")
	}
	if !strings.Contains(err.Error(), "削除（id 1）") {
		t.Errorf("run() error = %q, want it to contain %q", err.Error(), "削除（id 1）")
	}
}

func TestRunStopsWhenListFails(t *testing.T) {
	f := &fakeGitHub{
		entries: []cacheEntry{
			{ID: 1, Ref: testMainRef, Key: ciKey("race", "0", "go1.27.1", "a", "1")},
			{ID: 2, Ref: testMainRef, Key: ciKey("race", "0", "go1.27.1", "a", "2")},
		},
		listStatus: http.StatusInternalServerError,
	}
	var out strings.Builder
	err := run(context.Background(), newTestClient(t, f), &out)

	f.mu.Lock()
	defer f.mu.Unlock()
	if err == nil {
		t.Error("run() error = nil, want non-nil")
	}
	if len(f.deletes) != 0 {
		t.Errorf("DELETE IDs = %v, want none", f.deletes)
	}
}

func TestRunReportsSizes(t *testing.T) {
	f := &fakeGitHub{
		entries: []cacheEntry{
			{ID: 1, Ref: testMainRef, Key: ciKey("race", "0", "go1.27.1", "0f3a9c", "5"), SizeInBytes: 2097152},
			{ID: 2, Ref: testMainRef, Key: ciKey("race", "0", "go1.27.1", "0f3a9c", "6"), SizeInBytes: 1258291},
			{ID: 3, Ref: testMainRef, Key: ciKey("e2e", "0", "go1.27.1", "0f3a9c", "4"), SizeInBytes: 1610612},
			{ID: 4, Ref: testMainRef, Key: ciKey("e2e", "0", "go1.27.1", "0f3a9c", "9"), SizeInBytes: 4194304},
		},
		deleteStatus: map[int64]int{3: http.StatusInternalServerError},
	}
	var out strings.Builder
	err := run(context.Background(), newTestClient(t, f), &out)

	f.mu.Lock()
	defer f.mu.Unlock()
	if want := []int64{1, 3}; !slices.Equal(f.deletes, want) {
		t.Errorf("DELETE IDs = %v, want %v", f.deletes, want)
	}
	if err == nil || !strings.Contains(err.Error(), "削除（id 3）") {
		t.Errorf("run() error = %v, want it to contain %q", err, "削除（id 3）")
	}
	want := "消した: rokuban-go-build-race-Linux-X64-linux-amd64-go1.27.1-0-0f3a9c-5\n" +
		"rokuban-go-build- の entry 4 件のうち 1 件を消した\n" +
		"残した: rokuban-go-build-e2e-Linux-X64-linux-amd64-go1.27.1-0-0f3a9c-4 1.5 MiB\n" +
		"残した: rokuban-go-build-e2e-Linux-X64-linux-amd64-go1.27.1-0-0f3a9c-9 4.0 MiB\n" +
		"残した: rokuban-go-build-race-Linux-X64-linux-amd64-go1.27.1-0-0f3a9c-6 1.2 MiB\n" +
		"合計: 残した 3 件 6.7 MiB / 消した 1 件 2.0 MiB\n"
	if got := out.String(); got != want {
		t.Errorf("output mismatch\ngot:\n%s\nwant:\n%s", got, want)
	}
}

type ciWorkflow struct {
	On   ciTriggers       `yaml:"on"`
	Jobs map[string]ciJob `yaml:"jobs"`
}

type ciTriggers struct {
	Push struct {
		Branches []string `yaml:"branches"`
	} `yaml:"push"`
}

type ciJob struct {
	If          string            `yaml:"if"`
	Permissions map[string]string `yaml:"permissions"`
	Needs       any               `yaml:"needs"`
	Steps       []ciStep          `yaml:"steps"`
}

type ciStep struct {
	Name string         `yaml:"name"`
	If   string         `yaml:"if"`
	Uses string         `yaml:"uses"`
	With map[string]any `yaml:"with"`
}

var placeholderRE = regexp.MustCompile(`\$\{\{[^}]*\}\}`)

func buildCacheSteps(job ciJob) (restores, saves []ciStep) {
	for _, s := range job.Steps {
		key, _ := s.With["key"].(string)
		if !strings.HasPrefix(key, "rokuban-go-build-") {
			continue
		}
		switch {
		case strings.HasPrefix(s.Uses, "actions/cache/restore@"):
			restores = append(restores, s)
		case strings.HasPrefix(s.Uses, "actions/cache/save@"):
			saves = append(saves, s)
		}
	}
	return restores, saves
}

func needsOf(job ciJob) []string {
	switch v := job.Needs.(type) {
	case string:
		return []string{v}
	case []any:
		var out []string
		for _, x := range v {
			s, _ := x.(string)
			out = append(out, s)
		}
		return out
	}
	return nil
}

func TestCIWorkflowBuildCacheKeys(t *testing.T) {
	data, err := os.ReadFile("../../.github/workflows/ci.yml")
	if err != nil {
		t.Fatalf("read ci.yml: %v", err)
	}
	var wf ciWorkflow
	if err := yaml.Unmarshal(data, &wf); err != nil {
		t.Fatalf("unmarshal ci.yml: %v", err)
	}

	wantJobs := []string{"browser-e2e-shard", "browser-s3-302", "mysql-contract-test", "test-shard"}
	var gotJobs []string
	laneOwner := map[string]string{}
	for name, job := range wf.Jobs {
		restores, saves := buildCacheSteps(job)
		if len(restores) == 0 && len(saves) == 0 {
			continue
		}
		gotJobs = append(gotJobs, name)
		if len(restores) != 1 || len(saves) != 1 {
			t.Errorf("job %s has %d restore and %d save build-cache steps, want 1 each", name, len(restores), len(saves))
			continue
		}
		rawKey, _ := restores[0].With["key"].(string)
		saveKey, _ := saves[0].With["key"].(string)
		if rawKey != saveKey {
			t.Errorf("job %s restore key %q != save key %q", name, rawKey, saveKey)
		}

		concrete := strings.ReplaceAll(rawKey, "${{ github.run_number }}", "1234")
		concrete = placeholderRE.ReplaceAllString(concrete, "x")
		group, gen, ok := generationKey(concrete)
		if !ok || gen != 1234 {
			t.Errorf("job %s: generationKey(%q) = (%q, %d, %v), want generation 1234 and ok", name, concrete, group, gen, ok)
		}
		lane, _, _ := strings.Cut(group, "/")
		if other, dup := laneOwner[lane]; dup {
			t.Errorf("jobs %s and %s share lane %q", other, name, lane)
		}
		laneOwner[lane] = name

		restoreKeys, _ := restores[0].With["restore-keys"].(string)
		lines := 0
		for _, line := range strings.Split(restoreKeys, "\n") {
			line = strings.TrimSpace(line)
			if line == "" {
				continue
			}
			lines++
			if !strings.HasPrefix(rawKey, line) {
				t.Errorf("job %s restore-keys line %q is not a prefix of key %q", name, line, rawKey)
			}
			if strings.Contains(line, "hashFiles(") || strings.Contains(line, "github.run_number") {
				t.Errorf("job %s restore-keys line %q contains hashFiles( or github.run_number", name, line)
			}
		}
		if lines == 0 {
			t.Errorf("job %s has no restore-keys lines", name)
		}
	}

	slices.Sort(gotJobs)
	if !slices.Equal(gotJobs, wantJobs) {
		t.Errorf("jobs with build-cache steps = %v, want %v", gotJobs, wantJobs)
	}

	pruneNeeds := needsOf(wf.Jobs["go-build-cache-prune"])
	slices.Sort(pruneNeeds)
	if !slices.Equal(pruneNeeds, wantJobs) {
		t.Errorf("go-build-cache-prune needs = %v, want %v", pruneNeeds, wantJobs)
	}
}

func TestCIWorkflowCacheWritesAreMainOnly(t *testing.T) {
	data, err := os.ReadFile("../../.github/workflows/ci.yml")
	if err != nil {
		t.Fatalf("read ci.yml: %v", err)
	}
	var wf ciWorkflow
	if err := yaml.Unmarshal(data, &wf); err != nil {
		t.Fatalf("unmarshal ci.yml: %v", err)
	}

	if got, want := wf.On.Push.Branches, []string{"main"}; !slices.Equal(got, want) {
		t.Errorf("on.push.branches = %v, want %v", got, want)
	}

	saves := 0
	for name, job := range wf.Jobs {
		for _, s := range job.Steps {
			key, _ := s.With["key"].(string)
			if !strings.HasPrefix(s.Uses, "actions/cache/save@") || !strings.HasPrefix(key, "rokuban-go-") {
				continue
			}
			saves++
			if !strings.Contains(s.If, "github.event_name == 'push'") {
				t.Errorf("job %s step %q saves a cache but its if is %q, want it to contain %q", name, s.Name, s.If, "github.event_name == 'push'")
			}
		}
	}
	if saves < 4 {
		t.Errorf("found %d save steps for rokuban-go- caches, want at least 4", saves)
	}

	prune := wf.Jobs["go-build-cache-prune"]
	for _, want := range []string{"github.event_name == 'push'", "github.ref == 'refs/heads/main'"} {
		if !strings.Contains(prune.If, want) {
			t.Errorf("go-build-cache-prune if = %q, want it to contain %q", prune.If, want)
		}
	}
	if got, want := prune.Permissions, map[string]string{"actions": "write", "contents": "read"}; !maps.Equal(got, want) {
		t.Errorf("go-build-cache-prune permissions = %v, want %v", got, want)
	}

	for name, job := range wf.Jobs {
		if name != "go-build-cache-prune" && job.Permissions["actions"] == "write" {
			t.Errorf("job %s has actions: write, want it only on go-build-cache-prune", name)
		}
	}
}

// Go のモジュール（GOMODCACHE）はキャッシュしない（#2485。理由と測定は ci.yml の test-shard のコメント）。
// 測り直さずにジョブごとのモジュールのキャッシュを戻さないよう、rokuban-go-mod- のキーと GOMODCACHE の path を持つ
// actions/cache の step が無いことを確かめる（path は GOMODCACHE の出力と既定の置き場 pkg/mod の両方を見る）。
func TestCIWorkflowHasNoGoModuleCache(t *testing.T) {
	data, err := os.ReadFile("../../.github/workflows/ci.yml")
	if err != nil {
		t.Fatalf("read ci.yml: %v", err)
	}
	var wf ciWorkflow
	if err := yaml.Unmarshal(data, &wf); err != nil {
		t.Fatalf("unmarshal ci.yml: %v", err)
	}

	cacheSteps := 0
	for name, job := range wf.Jobs {
		for _, s := range job.Steps {
			if !strings.HasPrefix(s.Uses, "actions/cache") {
				continue
			}
			cacheSteps++
			key, _ := s.With["key"].(string)
			restoreKeys, _ := s.With["restore-keys"].(string)
			path, _ := s.With["path"].(string)
			if strings.Contains(key, "rokuban-go-mod-") || strings.Contains(restoreKeys, "rokuban-go-mod-") {
				t.Errorf("job %s step %q uses a Go module cache key (key %q)", name, s.Name, key)
			}
			if lower := strings.ToLower(path); strings.Contains(lower, "gomodcache") || strings.Contains(lower, "pkg/mod") {
				t.Errorf("job %s step %q caches GOMODCACHE (path %q)", name, s.Name, path)
			}
		}
	}
	if cacheSteps == 0 {
		t.Errorf("found no actions/cache steps in ci.yml; the workflow was not parsed as expected")
	}
}
