package api

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/fetburner/rokuban/internal/store"
	"github.com/fetburner/rokuban/internal/store/pgstore/pgstoretest"
	"github.com/fetburner/rokuban/internal/testutil"
)

func TestRuleKeepOriginalEnumValidatedAtHTTPBoundary(t *testing.T) {
	t.Parallel()
	pool := testutil.SetupDB(t)
	rules := &keepOriginalRuleStore{Rules: pgstoretest.Rules(pool)}
	srv := NewTestServer(t, pool, func(c *RouterConfig) {
		c.RuleStore = rules
		c.EncodeProfileNames = []string{"h264"}
	})
	base := srv.URL + "/api/rules"
	var rule Rule
	body := sendRuleRetentionRequest(t, http.MethodPost, base, `{"name":"initial"}`, http.StatusCreated)
	if err := json.Unmarshal(body, &rule); err != nil {
		t.Fatal(err)
	}
	if rule.KeepOriginal != RuleKeepOriginalAlways {
		t.Fatalf("omitted keepOriginal = %q, want always", rule.KeepOriginal)
	}
	url := base + "/" + itoa(rule.Id)
	for _, tc := range []struct {
		name, method, url string
		calls             *atomic.Int64
	}{
		{"create", http.MethodPost, base, &rules.creates},
		{"update", http.MethodPatch, url, &rules.updates},
	} {
		t.Run(tc.name+"/unknown", func(t *testing.T) {
			before := tc.calls.Load()
			body := sendRuleRetentionRequest(t, tc.method, tc.url,
				`{"name":"rejected","keepOriginal":"legacy_invalid"}`, http.StatusBadRequest)
			if !strings.Contains(string(body), "keepOriginal") {
				t.Errorf("error does not name keepOriginal: %s", body)
			}
			if got := tc.calls.Load() - before; got != 0 {
				t.Errorf("write calls = %d, want 0", got)
			}
		})
		t.Run(tc.name+"/until-encoded-without-profiles", func(t *testing.T) {
			sendRuleRetentionRequest(t, tc.method, tc.url,
				`{"name":"no-profiles","keepOriginal":"until_encoded","encodeProfiles":[]}`, http.StatusBadRequest)
		})
		t.Run(tc.name+"/backend-failure", func(t *testing.T) {
			sendRuleRetentionRequest(t, tc.method, tc.url,
				`{"name":"backend-failure","keepOriginal":"always"}`, http.StatusInternalServerError)
		})
	}
	after := GetJSON[Rule](t, url)
	if after.Name != rule.Name || after.KeepOriginal != RuleKeepOriginalAlways {
		t.Fatalf("rule after rejected updates = %q / %q, want %q / always", after.Name, after.KeepOriginal, rule.Name)
	}
	list := GetJSON[[]Rule](t, base)
	if len(list) != 1 {
		t.Fatalf("list length = %d, want 1 (invalid create must not persist)", len(list))
	}

	sendRuleRetentionRequest(t, http.MethodPost, base,
		`{"name":"explicit-always","keepOriginal":"always"}`, http.StatusCreated)
	sendRuleRetentionRequest(t, http.MethodPatch, url,
		`{"name":"valid","keepOriginal":"until_encoded","encodeProfiles":["h264"]}`, http.StatusOK)
}

func sendRuleRetentionRequest(t *testing.T, method, url, payload string, wantStatus int) []byte {
	t.Helper()
	req, err := http.NewRequestWithContext(t.Context(), method, url, strings.NewReader(payload))
	if err != nil {
		t.Fatal(err)
	}
	req.Header.Set("Content-Type", "application/json")
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = resp.Body.Close() }()
	body, err := io.ReadAll(resp.Body)
	if err != nil {
		t.Fatal(err)
	}
	if resp.StatusCode != wantStatus {
		t.Errorf("status = %d, want %d: %s", resp.StatusCode, wantStatus, body)
	}
	return body
}

type keepOriginalRuleStore struct {
	store.Rules
	creates atomic.Int64
	updates atomic.Int64
}

var errKeepOriginalTestStore = errors.New("rule store unavailable")

func (s *keepOriginalRuleStore) Create(ctx context.Context, in store.RuleInput) (store.Rule, error) {
	s.creates.Add(1)
	if in.Name == "backend-failure" {
		return store.Rule{}, errKeepOriginalTestStore
	}
	return s.Rules.Create(ctx, in)
}

func (s *keepOriginalRuleStore) Update(ctx context.Context, id int64, in store.RuleInput) (store.Rule, error) {
	s.updates.Add(1)
	if in.Name == "backend-failure" {
		return store.Rule{}, errKeepOriginalTestStore
	}
	return s.Rules.Update(ctx, id, in)
}
