package api_test

import (
	"bytes"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/fetburner/rokuban/internal/api"
	"github.com/fetburner/rokuban/internal/store/pgstore/pgstoretest"
	"github.com/fetburner/rokuban/internal/testutil"
)

func TestNewRouterPassesServerSettings(t *testing.T) {
	pool := testutil.SetupDB(t)
	const (
		siteName       = "router-site-marker"
		plainProfile   = "router-encode-marker"
		cutProfile     = "router-cut-marker"
		unknownProfile = "router-unknown-marker"
	)
	height := 720
	liveProfiles := []api.LiveProfileSummary{{Name: "router-live-marker", Height: &height}}
	handler := api.NewRouter(api.RouterConfig{
		RuleStore:          pgstoretest.Rules(pool, []string{"default"}...),
		EPGReader:          pgstoretest.EPG(pool),
		Sites:              []string{siteName},
		EncodeProfileNames: []string{plainProfile, cutProfile},
		CutProfileNames:    []string{cutProfile},
		LiveProfiles:       liveProfiles,
		LiveEnabled:        true,
		CMDetectEnabled:    true,
	})
	// Server keeps its own copy of this display list after construction.
	liveProfiles[0].Name = "mutated-after-router-construction"
	srv := httptest.NewServer(handler)
	t.Cleanup(srv.Close)

	if got := api.GetJSON[[]string](t, srv.URL+"/api/sites"); len(got) != 1 || got[0] != siteName {
		t.Fatalf("GET /api/sites = %v, want [%q]", got, siteName)
	}
	if got := api.GetStatus(t, srv.URL+"/api/sites/"+siteName+"/services"); got != http.StatusOK {
		t.Fatalf("configured site services status = %d, want 200", got)
	}
	if got := api.GetStatus(t, srv.URL+"/api/sites/"+plainProfile+"/services"); got != http.StatusNotFound {
		t.Fatalf("non-site services status = %d, want 404", got)
	}

	postRule := func(name string, sites, profiles []string) (int, string) {
		t.Helper()
		body, err := json.Marshal(map[string]any{
			"name":           name,
			"sites":          sites,
			"encodeProfiles": profiles,
		})
		if err != nil {
			t.Fatal(err)
		}
		resp, err := http.Post(srv.URL+"/api/rules", "application/json", bytes.NewReader(body))
		if err != nil {
			t.Fatal(err)
		}
		defer func() { _ = resp.Body.Close() }()
		responseBody, err := io.ReadAll(resp.Body)
		if err != nil {
			t.Fatal(err)
		}
		return resp.StatusCode, string(responseBody)
	}
	validSites := []string{siteName}
	if status, body := postRule("router-known-profile", validSites, []string{plainProfile}); status != http.StatusCreated {
		t.Fatalf("known encode profile status = %d, want 201 (body=%s)", status, body)
	}
	if status, body := postRule("router-unknown-site", []string{"router-unknown-site-marker"}, nil); status != http.StatusBadRequest || !strings.Contains(body, "unknown site") {
		t.Fatalf("unknown site response = %d %s, want 400 mentioning unknown site", status, body)
	}
	if status, body := postRule("router-unknown-profile", validSites, []string{unknownProfile}); status != http.StatusBadRequest || !strings.Contains(body, "unknown encode profile") {
		t.Fatalf("unknown profile response = %d %s, want 400 mentioning unknown encode profile", status, body)
	}
	if status, body := postRule("router-cut-only", validSites, []string{cutProfile}); status != http.StatusBadRequest || !strings.Contains(body, "contains only cut profiles") {
		t.Fatalf("cut-only response = %d %s, want 400 mentioning cut-only selection", status, body)
	}
	if status, body := postRule("router-cut-and-plain", validSites, []string{cutProfile, plainProfile}); status != http.StatusCreated {
		t.Fatalf("cut plus non-cut response = %d %s, want 201", status, body)
	}

	encodeProfiles := api.GetJSON[[]api.EncodeProfileSummary](t, srv.URL+"/api/encode-profiles")
	if len(encodeProfiles) != 2 || encodeProfiles[0].Name != plainProfile || encodeProfiles[1].Name != cutProfile {
		t.Errorf("GET /api/encode-profiles = %+v, want [%q, %q]", encodeProfiles, plainProfile, cutProfile)
	}
	live := api.GetJSON[[]api.LiveProfileSummary](t, srv.URL+"/api/live-profiles")
	if len(live) != 1 || live[0].Name != "router-live-marker" || live[0].Height == nil || *live[0].Height != height {
		t.Errorf("GET /api/live-profiles = %+v, want original configured profile", live)
	}
	caps := api.GetJSON[api.Capabilities](t, srv.URL+"/api/capabilities")
	if !caps.Live || !caps.CmDetect {
		t.Errorf("GET /api/capabilities = %+v, want live and cmDetect enabled", caps)
	}
}

func TestNewRouterEmptyEncodeProfileNamesRejectsEveryProfile(t *testing.T) {
	pool := testutil.SetupDB(t)
	srv := api.NewTestServer(t, nil, func(c *api.RouterConfig) {
		c.RuleStore = pgstoretest.Rules(pool, []string{"default"}...)
		c.EncodeProfileNames = make([]string, 0)
	})
	body, err := json.Marshal(map[string]any{
		"name":           "router-empty-profiles",
		"encodeProfiles": []string{"router-any-profile"},
	})
	if err != nil {
		t.Fatal(err)
	}
	resp, err := http.Post(srv.URL+"/api/rules", "application/json", bytes.NewReader(body))
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = resp.Body.Close() }()
	responseBody, err := io.ReadAll(resp.Body)
	if err != nil {
		t.Fatal(err)
	}
	if resp.StatusCode != http.StatusBadRequest || !strings.Contains(string(responseBody), "unknown encode profile") {
		t.Fatalf("empty profile list response = %d %s, want 400 mentioning unknown encode profile", resp.StatusCode, responseBody)
	}
}
