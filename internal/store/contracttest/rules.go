package contracttest

import (
	"context"
	"errors"
	"slices"
	"testing"
	"time"

	"github.com/fetburner/rokuban/internal/reservation"
	"github.com/fetburner/rokuban/internal/rulequery"
	"github.com/fetburner/rokuban/internal/store"
)

// RulesFixture はルール契約の実装と予約状態を作るフックをまとめる。
type RulesFixture struct {
	Store        store.Rules
	Import       store.RuleImport
	Reservations store.Reservations
	// Pass は GetRulerInputRevision で ruler 入力の版を読むために使う。
	Pass store.RulerPass
	// AllSites は、sites が空のルールが対象とする構成の全 site である。3 つ以上を与える。
	AllSites []string

	// ObserveRuleReads は同じ DB を読む store と SELECT 実行数を返す。最初の結果を読み終えた直後の
	// afterFirstSelect は、別接続で書き込むための同期点である（nil なら回数だけ数える）。
	ObserveRuleReads func(t *testing.T, afterFirstSelect func()) (store.Rules, func() int64)

	// SeedTextMatch は従来の DB 文字列を adapter を通さずに保存する。
	SeedTextMatch func(t *testing.T, ruleID int64, seq int, target, mode string)

	// SeedReservation は指定したルールに属する予約を作る。withIntent が true なら
	// record 意図を作り、false なら意図も override も無い予約にする。
	SeedReservation func(t *testing.T, ruleID int64, withIntent bool) (site string, programID int64)
	// HoldRule はルールへの書き込みを直列化する点を別 tx で握り、release で解放する。
	HoldRule func(t *testing.T, ruleID int64) (release func())
	// FailRuleDeletion は、以後のルール本体の削除を失敗させる。restore で元に戻す。
	// 意図の無い予約の削除がルールの削除と同じ tx かを測るために使う。
	FailRuleDeletion func(t *testing.T) (restore func())
	// WaitForRuleWriters は同一ルールへの書き込みが n 本待つまで待つ。
	WaitForRuleWriters func(t *testing.T, n int)
	// SeedRecording はルールに属する録画を 1 件作り、その ID を返す。
	SeedRecording func(t *testing.T, ruleID int64) int64
	// RecordingRuleID は録画の rule_id を読む。参照が外れていれば nil を返す。録画が無ければ失敗する。
	RecordingRuleID func(t *testing.T, recordingID int64) *int64
}

// NewRulesFixture はルール契約の実装とフィクスチャを作る。
type NewRulesFixture func(t *testing.T) RulesFixture

// RunRules はルールの実装（方言）に要求する共通の振る舞いを検証する。
func RunRules(t *testing.T, newFixture NewRulesFixture) {
	t.Helper()
	t.Run("CRUD and site lookup", func(t *testing.T) { runRuleCRUD(t, newFixture) })
	t.Run("rule input defaults and normalization", func(t *testing.T) { runRuleInputNormalization(t, newFixture) })
	t.Run("text match enums across stored rows", func(t *testing.T) { runRuleTextMatchStoredEnums(t, newFixture) })
	t.Run("invalid text match enums rejected at the store boundary", func(t *testing.T) { runRuleTextMatchInvalidEnums(t, newFixture) })
	t.Run("list preserves grouping and order", func(t *testing.T) { runRuleListGrouping(t, newFixture) })
	t.Run("list statement count", func(t *testing.T) { runRuleListCount(t, newFixture) })
	t.Run("list reads one snapshot", func(t *testing.T) { runRuleReadSnapshot(t, newFixture, true) })
	t.Run("get reads one snapshot", func(t *testing.T) { runRuleReadSnapshot(t, newFixture, false) })
	t.Run("create child failure rolls back", func(t *testing.T) { runRuleCreateRollback(t, newFixture) })
	t.Run("update replaces all children atomically", func(t *testing.T) { runRuleUpdateChildren(t, newFixture) })
	t.Run("delete preserves reservations with intent", func(t *testing.T) { runRuleDeleteIntent(t, newFixture) })
	t.Run("delete failure keeps reservations without intent", func(t *testing.T) { runRuleDeleteFailure(t, newFixture) })
	t.Run("same-rule updates serialize", func(t *testing.T) { runRuleUpdateSerialization(t, newFixture) })
	t.Run("delete bumps sites after a waiting scope update", func(t *testing.T) { runRuleDeleteAfterScopeUpdate(t, newFixture) })
	t.Run("writes advance ruler input revisions", func(t *testing.T) { runRuleRevisions(t, newFixture) })
	t.Run("EPGStation import uses stable identity atomically", func(t *testing.T) { runRuleImport(t, newFixture) })
	t.Run("EPGStation import preserves concurrent manual edits", func(t *testing.T) { runRuleImportRetainsConcurrentEdits(t, newFixture) })
}

func runRuleCRUD(t *testing.T, newFixture NewRulesFixture) {
	f := newFixture(t)
	ctx := context.Background()
	if _, err := f.Store.Get(ctx, -1); !errors.Is(err, store.ErrNotFound) {
		t.Fatalf("Get(missing) error = %v, want ErrNotFound", err)
	}
	if _, err := f.Store.Update(ctx, -1, store.RuleInput{Name: "missing"}); !errors.Is(err, store.ErrNotFound) {
		t.Fatalf("Update(missing) error = %v, want ErrNotFound", err)
	}
	if _, err := f.Store.Delete(ctx, -1); !errors.Is(err, store.ErrNotFound) {
		t.Fatalf("Delete(missing) error = %v, want ErrNotFound", err)
	}
	if sites, err := f.Store.Sites(ctx, -1); err != nil || len(sites) != 0 {
		t.Fatalf("Sites(missing) = %v, %v, want empty, nil", sites, err)
	}

	low, err := f.Store.Create(ctx, ruleInput("lower priority", 4, "low"))
	if err != nil {
		t.Fatalf("Create(low) error = %v", err)
	}
	high, err := f.Store.Create(ctx, ruleInput("higher priority", 20, "high"))
	if err != nil {
		t.Fatalf("Create(high) error = %v", err)
	}
	got, err := f.Store.Get(ctx, low.ID)
	if err != nil || got.Name != low.Name || len(got.TextMatches) != 1 || got.TextMatches[0].Value != "low" {
		t.Fatalf("Get(low) = %+v, %v, want its text match", got, err)
	}
	listed, err := f.Store.List(ctx)
	if err != nil {
		t.Fatalf("List() error = %v", err)
	}
	if len(listed) != 2 || listed[0].ID != high.ID || listed[1].ID != low.ID {
		t.Fatalf("List() IDs = %v, want [%d %d]", ruleIDs(listed), high.ID, low.ID)
	}
	if sites, err := f.Store.Sites(ctx, low.ID); err != nil || len(sites) != 0 {
		t.Fatalf("Sites(all sites rule) = %v, %v, want empty, nil", sites, err)
	}
	// encode_profiles は空の値と重複を除き、昇順に保存する。
	profiles := []string{"h264", "", "aac", "h264"}
	withProfiles, err := f.Store.Create(ctx, store.RuleInput{Name: "profiles", EncodeProfiles: &profiles})
	if err != nil {
		t.Fatalf("Create(profiles) error = %v", err)
	}
	if want := []string{"aac", "h264"}; !slices.Equal(withProfiles.EncodeProfiles, want) {
		t.Fatalf("EncodeProfiles = %v, want %v", withProfiles.EncodeProfiles, want)
	}
}

func runRuleTextMatchStoredEnums(t *testing.T, newFixture NewRulesFixture) {
	f := newFixture(t)
	ctx := context.Background()
	in := store.RuleInput{Name: "stored text matches"}
	row, err := f.Store.Create(ctx, in)
	if err != nil {
		t.Fatalf("Create = %v", err)
	}
	targets := []struct {
		db   string
		want rulequery.MatchTarget
	}{
		{"name", rulequery.MatchTargetName},
		{"description", rulequery.MatchTargetDescription},
		{"extended", rulequery.MatchTargetExtended},
	}
	modes := []struct {
		db   string
		want rulequery.MatchMode
	}{
		{"keyword", rulequery.MatchModeKeyword},
		{"regex", rulequery.MatchModeRegex},
	}
	for _, target := range targets {
		for _, mode := range modes {
			f.SeedTextMatch(t, row.ID, len(in.TextMatches), target.db, mode.db)
			in.TextMatches = append(in.TextMatches, store.RuleTextMatch{Target: target.want, Mode: mode.want, Value: "stored"})
		}
	}
	got, err := f.Store.Get(ctx, row.ID)
	if err != nil || !slices.Equal(got.TextMatches, in.TextMatches) {
		t.Fatalf("Get = %+v, %v, want %+v", got.TextMatches, err, in.TextMatches)
	}
	rows, err := f.Store.List(ctx)
	if err != nil || len(rows) != 1 || !slices.Equal(rows[0].TextMatches, in.TextMatches) {
		t.Fatalf("List = %+v, %v, want text matches %+v", rows, err, in.TextMatches)
	}
	updated, err := f.Store.Update(ctx, row.ID, in)
	if err != nil || !slices.Equal(updated.TextMatches, in.TextMatches) {
		t.Fatalf("Update = %+v, %v, want %+v", updated.TextMatches, err, in.TextMatches)
	}
}

func runRuleTextMatchInvalidEnums(t *testing.T, newFixture NewRulesFixture) {
	f := newFixture(t)
	ctx := context.Background()
	const externalID = 121
	validMatch := store.RuleTextMatch{Target: rulequery.MatchTargetName, Mode: rulequery.MatchModeKeyword, Value: "valid"}
	original := store.RuleInput{Name: "original", TextMatches: []store.RuleTextMatch{validMatch}}
	if created, err := f.Import.ImportEPGStationRule(ctx, externalID, original); err != nil || !created {
		t.Fatalf("seed ImportEPGStationRule = %t, %v; want created", created, err)
	}
	initial, err := f.Store.List(ctx)
	if err != nil || len(initial) != 1 {
		t.Fatalf("List after seed = %+v, %v; want one rule", initial, err)
	}
	operations := []struct {
		name string
		run  func(store.RuleInput) error
	}{
		{"Create", func(in store.RuleInput) error { _, err := f.Store.Create(ctx, in); return err }},
		{"Update", func(in store.RuleInput) error { _, err := f.Store.Update(ctx, initial[0].ID, in); return err }},
		{"ImportNew", func(in store.RuleInput) error {
			_, err := f.Import.ImportEPGStationRule(ctx, externalID+1, in)
			return err
		}},
		{"Reimport", func(in store.RuleInput) error {
			_, err := f.Import.ImportEPGStationRule(ctx, externalID, in)
			return err
		}},
	}
	cases := []struct {
		name    string
		invalid store.RuleTextMatch
		want    string
	}{
		{"target", store.RuleTextMatch{Target: "other", Mode: rulequery.MatchModeKeyword, Value: "x"}, `textMatches[1]: unknown target "other"`},
		{"mode", store.RuleTextMatch{Target: rulequery.MatchTargetName, Mode: "glob", Value: "x"}, `textMatches[1]: unknown mode "glob"`},
		{"empty target", store.RuleTextMatch{Mode: rulequery.MatchModeKeyword, Value: "x"}, `textMatches[1]: unknown target ""`},
		{"empty mode", store.RuleTextMatch{Target: rulequery.MatchTargetName, Value: "x"}, `textMatches[1]: unknown mode ""`},
	}
	for _, op := range operations {
		for _, tc := range cases {
			t.Run(op.name+"/"+tc.name, func(t *testing.T) {
				in := store.RuleInput{Name: "must not write", TextMatches: []store.RuleTextMatch{validMatch, tc.invalid}}
				// DB CHECK の違反ではなく、Go の境界検証が要素番号つきのエラーを返す。
				if err := op.run(in); err == nil || err.Error() != tc.want {
					t.Fatalf("%s = %v; want boundary error %q", op.name, err, tc.want)
				}
			})
		}
	}
	rows, err := f.Store.List(ctx)
	if err != nil || len(rows) != 1 || rows[0].ID != initial[0].ID || rows[0].Name != original.Name ||
		!slices.Equal(rows[0].TextMatches, original.TextMatches) {
		t.Fatalf("List after rejected writes = %+v, %v; want unchanged original", rows, err)
	}
}

func runRuleInputNormalization(t *testing.T, newFixture NewRulesFixture) {
	f := newFixture(t)
	ctx := context.Background()

	defaults, err := f.Store.Create(ctx, store.RuleInput{Name: "defaults"})
	if err != nil {
		t.Fatalf("Create(defaults) error = %v", err)
	}
	if defaults.Description != "" || !defaults.Enabled || defaults.Priority != 10 || defaults.DedupeEnabled ||
		defaults.KeepOriginal != "always" || defaults.EncodeProfiles != nil || defaults.FilenameTemplate != "" {
		t.Fatalf("Create(defaults) = %+v, want shared rule defaults", defaults)
	}

	emptyProfiles := []string{}
	emptyProfileRule, err := f.Store.Create(ctx, store.RuleInput{Name: "empty profiles", EncodeProfiles: &emptyProfiles})
	if err != nil || emptyProfileRule.EncodeProfiles != nil {
		t.Fatalf("Create(empty profiles) = %+v, %v, want no profiles", emptyProfileRule, err)
	}

	var nilProfiles []string
	nilProfileRule, err := f.Store.Create(ctx, store.RuleInput{Name: "nil profiles", EncodeProfiles: &nilProfiles})
	if err != nil || nilProfileRule.EncodeProfiles != nil {
		t.Fatalf("Create(nil profiles) = %+v, %v, want no profiles", nilProfileRule, err)
	}

	var nilMetadata map[string]any
	emptyMetadata := map[string]any{}
	populatedMetadata := map[string]any{"nullable": nil, "manual": "kept"}
	metadataCases := []struct {
		name     string
		metadata *map[string]any
		wantNil  bool
	}{
		{name: "omitted", wantNil: true},
		{name: "pointer to nil map", metadata: &nilMetadata, wantNil: true},
		{name: "empty map", metadata: &emptyMetadata, wantNil: true},
		{name: "null-valued field", metadata: &populatedMetadata},
	}
	for _, tc := range metadataCases {
		t.Run("metadata/"+tc.name, func(t *testing.T) {
			got, err := f.Store.Create(ctx, store.RuleInput{Name: "metadata " + tc.name, Metadata: tc.metadata})
			if err != nil {
				t.Fatalf("Create() error = %v", err)
			}
			if tc.wantNil {
				if got.Metadata != nil {
					t.Fatalf("Metadata = %#v, want nil", got.Metadata)
				}
				return
			}
			if got.Metadata["manual"] != "kept" {
				t.Fatalf("Metadata = %#v, want manual value", got.Metadata)
			}
			if value, ok := got.Metadata["nullable"]; !ok || value != nil {
				t.Fatalf("Metadata[nullable] = %#v, present %t, want present null", value, ok)
			}
		})
	}

	emptyDescription := ""
	disabled := false
	zeroPriority := int32(0)
	profiles := []string{"h264", "", "aac", "h264"}
	keepOriginal := "until_encoded"
	filenameTemplate := "manual-template"
	dedupeDisabled := false
	metadata := map[string]any{"nullable": nil}
	updated, err := f.Store.Update(ctx, defaults.ID, store.RuleInput{
		Name: "explicit values", Description: &emptyDescription, Enabled: &disabled, Priority: &zeroPriority,
		DedupeEnabled: &dedupeDisabled, KeepOriginal: &keepOriginal, EncodeProfiles: &profiles,
		FilenameTemplate: &filenameTemplate, Metadata: &metadata,
	})
	if err != nil {
		t.Fatalf("Update(explicit values) error = %v", err)
	}
	if updated.Description != "" || updated.Enabled || updated.Priority != 0 || updated.DedupeEnabled ||
		updated.KeepOriginal != keepOriginal || updated.FilenameTemplate != filenameTemplate ||
		!slices.Equal(updated.EncodeProfiles, []string{"aac", "h264"}) {
		t.Fatalf("Update(explicit values) = %+v, want explicit false/zero values and canonical profiles", updated)
	}
	if value, ok := updated.Metadata["nullable"]; !ok || value != nil {
		t.Fatalf("updated Metadata[nullable] = %#v, present %t, want present null", value, ok)
	}
}

func runRuleCreateRollback(t *testing.T, newFixture NewRulesFixture) {
	f := newFixture(t)
	in := ruleInput("must roll back", 10, "child inserted first")
	in.Sites = []string{"duplicate-site", "duplicate-site"}
	if _, err := f.Store.Create(context.Background(), in); err == nil {
		t.Fatal("Create(duplicate child) error = nil, want child insertion failure")
	}
	rows, err := f.Store.List(context.Background())
	if err != nil {
		t.Fatalf("List(after failed Create) error = %v", err)
	}
	for _, row := range rows {
		if row.Name == "must roll back" {
			t.Fatalf("failed Create left rule row behind: %+v", row)
		}
	}
}

func runRuleUpdateChildren(t *testing.T, newFixture NewRulesFixture) {
	f := newFixture(t)
	ctx := context.Background()
	created, err := f.Store.Create(ctx, store.RuleInput{
		Name: "before", TextMatches: []store.RuleTextMatch{{Target: "name", Mode: "keyword", Value: "before"}},
		Services: []store.RuleService{{NetworkID: 1, ServiceID: 2}}, ChannelTypes: []string{"GR"},
		Genres: []int16{3}, Times: []store.RuleTimeWindow{{Weekdays: 5, StartSec: 3600, EndSec: 7200}}, Sites: []string{"old-site"},
	})
	if err != nil {
		t.Fatalf("Create(before) error = %v", err)
	}
	updatedInput := store.RuleInput{
		Name: "after", TextMatches: []store.RuleTextMatch{{Target: "description", Mode: "regex", Value: "after"}},
		Services: []store.RuleService{{NetworkID: 4, ServiceID: 5}}, ChannelTypes: []string{"BS"},
		Genres: []int16{6}, Times: []store.RuleTimeWindow{{Weekdays: 2, StartSec: 1800, EndSec: 2700}}, Sites: []string{"new-site"},
	}
	if _, err := f.Store.Update(ctx, created.ID, updatedInput); err != nil {
		t.Fatalf("Update(after) error = %v", err)
	}
	got, err := f.Store.Get(ctx, created.ID)
	if err != nil {
		t.Fatalf("Get(after Update) error = %v", err)
	}
	assertRuleChildren(t, got, updatedInput)

	failed := updatedInput
	failed.Name = "failed update"
	failed.TextMatches = []store.RuleTextMatch{{Target: "name", Mode: "keyword", Value: "partial"}}
	failed.Sites = []string{"duplicate-site", "duplicate-site"}
	if _, err := f.Store.Update(ctx, created.ID, failed); err == nil {
		t.Fatal("Update(duplicate child) error = nil, want child insertion failure")
	}
	afterFailure, err := f.Store.Get(ctx, created.ID)
	if err != nil {
		t.Fatalf("Get(after failed Update) error = %v", err)
	}
	assertRuleChildren(t, afterFailure, updatedInput)
	if afterFailure.Name != "after" {
		t.Fatalf("Name after failed Update = %q, want %q", afterFailure.Name, "after")
	}
}

func runRuleDeleteIntent(t *testing.T, newFixture NewRulesFixture) {
	f := newFixture(t)
	ctx := context.Background()
	rule, err := f.Store.Create(ctx, store.RuleInput{Name: "delete me", Sites: []string{"target-site"}})
	if err != nil {
		t.Fatalf("Create(rule) error = %v", err)
	}
	intentSite, intentProgramID := f.SeedReservation(t, rule.ID, true)
	plainSite, plainProgramID := f.SeedReservation(t, rule.ID, false)
	recordingID := f.SeedRecording(t, rule.ID)
	result, err := f.Store.Delete(ctx, rule.ID)
	if err != nil {
		t.Fatalf("Delete(rule) error = %v", err)
	}
	// 録画は残し、ルール参照だけ外れる。
	if got := f.RecordingRuleID(t, recordingID); got != nil {
		t.Fatalf("recording rule_id after Delete = %d, want NULL", *got)
	}
	if result.DeletedReservations != 1 || result.DetachedReservations != 1 {
		t.Fatalf("Delete result = %+v, want one deleted and one detached", result)
	}
	if len(result.Sites) != 1 || result.Sites[0] != "target-site" {
		t.Fatalf("Delete result sites = %v, want [target-site]", result.Sites)
	}
	if _, err := f.Reservations.GetReservation(ctx, plainSite, plainProgramID); !errors.Is(err, store.ErrNotFound) {
		t.Fatalf("GetReservation(plain) error = %v, want ErrNotFound", err)
	}
	intent, err := f.Reservations.GetReservation(ctx, intentSite, intentProgramID)
	if err != nil {
		t.Fatalf("GetReservation(intent) error = %v", err)
	}
	if intent.IntentAction == nil || *intent.IntentAction != reservation.IntentRecord || intent.Reservation.RuleID != nil {
		t.Fatalf("intent reservation after Delete = %+v, want record intent and detached rule ID", intent)
	}
	if _, err := f.Store.Get(ctx, rule.ID); !errors.Is(err, store.ErrNotFound) {
		t.Fatalf("Get(deleted rule) error = %v, want ErrNotFound", err)
	}
}

func runRuleDeleteFailure(t *testing.T, newFixture NewRulesFixture) {
	f := newFixture(t)
	ctx := context.Background()
	rule, err := f.Store.Create(ctx, store.RuleInput{Name: "undeletable", Sites: []string{"target-site"}})
	if err != nil {
		t.Fatalf("Create(rule) error = %v", err)
	}
	plainSite, plainProgramID := f.SeedReservation(t, rule.ID, false)
	restore := f.FailRuleDeletion(t)
	_, err = f.Store.Delete(ctx, rule.ID)
	restore()
	if err == nil {
		t.Fatal("Delete(with failing rule deletion) error = nil, want failure")
	}
	if _, err := f.Reservations.GetReservation(ctx, plainSite, plainProgramID); err != nil {
		t.Fatalf("GetReservation(plain) after failed Delete error = %v, want the reservation kept", err)
	}
	if _, err := f.Store.Get(ctx, rule.ID); err != nil {
		t.Fatalf("Get(rule) after failed Delete error = %v, want the rule kept", err)
	}
}

func runRuleUpdateSerialization(t *testing.T, newFixture NewRulesFixture) {
	f := newFixture(t)
	ctx := context.Background()
	rule, err := f.Store.Create(ctx, store.RuleInput{Name: "initial", TextMatches: []store.RuleTextMatch{{Target: "name", Mode: "keyword", Value: "initial"}}})
	if err != nil {
		t.Fatalf("Create(rule) error = %v", err)
	}
	release := f.HoldRule(t, rule.ID)
	type result struct {
		name string
		rule store.Rule
		err  error
	}
	results := make(chan result, 2)
	for _, name := range []string{"first", "second"} {
		go func() {
			got, err := f.Store.Update(ctx, rule.ID, store.RuleInput{
				Name: name, TextMatches: []store.RuleTextMatch{{Target: "name", Mode: "keyword", Value: name}},
			})
			results <- result{name: name, rule: got, err: err}
		}()
	}
	f.WaitForRuleWriters(t, 2)
	release()
	for range 2 {
		got := <-results
		if got.err != nil {
			t.Fatalf("Update(%q) error = %v", got.name, got.err)
		}
		if got.rule.ID != rule.ID || got.rule.Name != got.name || len(got.rule.TextMatches) != 1 || got.rule.TextMatches[0].Value != got.name {
			t.Fatalf("Update(%q) = %+v, want rule %d with that writer's name and text match", got.name, got.rule, rule.ID)
		}
	}
	got, err := f.Store.Get(ctx, rule.ID)
	if err != nil {
		t.Fatalf("Get(after concurrent Update) error = %v", err)
	}
	if len(got.TextMatches) != 1 || got.TextMatches[0].Value != got.Name || (got.Name != "first" && got.Name != "second") {
		t.Fatalf("rule after concurrent updates = name %q and text matches %+v, want one complete update", got.Name, got.TextMatches)
	}
}

func runRuleImport(t *testing.T, newFixture NewRulesFixture) {
	f := newFixture(t)
	ctx := context.Background()
	in := store.RuleInput{
		Name: "epg initial", Enabled: boolValue(true), Sites: []string{"import-site"},
		TextMatches: []store.RuleTextMatch{{Target: "name", Mode: "keyword", Value: "initial"}},
	}
	created, err := f.Import.ImportEPGStationRule(ctx, 4321, in)
	if err != nil || !created {
		t.Fatalf("ImportEPGStationRule(first) = %t, %v, want true, nil", created, err)
	}
	in.Name = "epg updated"
	in.Sites = []string{"updated-site"}
	in.TextMatches = []store.RuleTextMatch{{Target: "description", Mode: "keyword", Value: "updated"}}
	created, err = f.Import.ImportEPGStationRule(ctx, 4321, in)
	if err != nil || created {
		t.Fatalf("ImportEPGStationRule(repeat) = %t, %v, want false, nil", created, err)
	}
	rows, err := f.Store.List(ctx)
	if err != nil || len(rows) != 1 {
		t.Fatalf("List(after repeated import) = %d, %v, want one rule", len(rows), err)
	}
	if rows[0].Name != "epg updated" || len(rows[0].TextMatches) != 1 || rows[0].TextMatches[0].Value != "updated" ||
		len(rows[0].Sites) != 1 || rows[0].Sites[0] != "updated-site" {
		t.Fatalf("rule after repeated import = %+v, want updated row with replaced children", rows[0])
	}
	description := "kept manual description"
	priority := int32(37)
	dedupeEnabled := true
	dedupeThreshold := float32(0.73)
	dedupeWindow := int64(86400)
	keepOriginal := "until_encoded"
	encodeProfiles := []string{"h264"}
	metadata := map[string]any{"manual": "preserved"}
	if _, err := f.Store.Update(ctx, rows[0].ID, store.RuleInput{
		Name: rows[0].Name, Description: &description, Priority: &priority,
		DedupeEnabled: &dedupeEnabled, DedupeThreshold: &dedupeThreshold, DedupeWindowSeconds: &dedupeWindow,
		KeepOriginal: &keepOriginal, EncodeProfiles: &encodeProfiles, Metadata: &metadata,
		TextMatches: rows[0].TextMatches, Sites: rows[0].Sites,
	}); err != nil {
		t.Fatalf("Store.Update(manual fields) error = %v", err)
	}
	in.Name = "epg after manual edit"
	if _, err := f.Import.ImportEPGStationRule(ctx, 4321, in); err != nil {
		t.Fatalf("ImportEPGStationRule(after manual edit) error = %v", err)
	}
	rows, err = f.Store.List(ctx)
	if err != nil || len(rows) != 1 {
		t.Fatalf("List(after manual field preservation) = %d, %v, want one rule", len(rows), err)
	}
	got := rows[0]
	if got.Metadata["manual"] != "preserved" {
		t.Fatalf("metadata after import = %v, want manual value preserved", got.Metadata)
	}
	if got.Description != description || got.Priority != priority || !got.DedupeEnabled ||
		got.DedupeThreshold == nil || *got.DedupeThreshold != dedupeThreshold ||
		got.DedupeWindowSeconds == nil || *got.DedupeWindowSeconds != dedupeWindow ||
		got.KeepOriginal != keepOriginal || !slices.Equal(got.EncodeProfiles, encodeProfiles) {
		t.Fatalf("manual fields after import = %+v, want description/priority/dedupe/retention preserved", got)
	}
	in.Name = "must roll back"
	in.Sites = []string{"duplicate-site", "duplicate-site"}
	in.TextMatches = []store.RuleTextMatch{{Target: "name", Mode: "keyword", Value: "partial"}}
	if _, err := f.Import.ImportEPGStationRule(ctx, 4321, in); err == nil {
		t.Fatal("ImportEPGStationRule(invalid child) error = nil, want failure")
	}
	afterFailure, err := f.Store.List(ctx)
	if err != nil || len(afterFailure) != 1 || afterFailure[0].Name != "epg after manual edit" ||
		len(afterFailure[0].TextMatches) != 1 || afterFailure[0].TextMatches[0].Value != "updated" {
		t.Fatalf("rules after failed import = %+v, %v, want previous import unchanged", afterFailure, err)
	}

	// 作成の途中で失敗した取り込みは行を残さず、同じ ID の再取り込みで作成される。
	creation := store.RuleInput{Name: "must not create", Sites: []string{"duplicate-site", "duplicate-site"}}
	if _, err := f.Import.ImportEPGStationRule(ctx, 4322, creation); err == nil {
		t.Fatal("ImportEPGStationRule(invalid child on create) error = nil, want failure")
	}
	if rows, err := f.Store.List(ctx); err != nil || len(rows) != 1 {
		t.Fatalf("List(after failed create import) = %d, %v, want only the previous rule", len(rows), err)
	}
	if created, err := f.Import.ImportEPGStationRule(ctx, 4322, store.RuleInput{Name: "created on retry"}); err != nil || !created {
		t.Fatalf("ImportEPGStationRule(retry) = %t, %v, want true, nil", created, err)
	}

	// ルールを削除すると取り込みの対応も消え、同じ ID の取り込みは新しいルールを作る。
	if _, err := f.Store.Delete(ctx, afterFailure[0].ID); err != nil {
		t.Fatalf("Delete(imported rule) error = %v", err)
	}
	if created, err := f.Import.ImportEPGStationRule(ctx, 4321, store.RuleInput{Name: "reimported"}); err != nil || !created {
		t.Fatalf("ImportEPGStationRule(after delete) = %t, %v, want true, nil", created, err)
	}

	runRuleImportRace(t, f)
}

// runRuleImportRetainsConcurrentEdits は、取り込みが取り込みキーを読んだあと、ルールの行をロックする前に
// 手動の更新を確定させ、既存ルールの手動編集値がすべて残ることを確かめる。
func runRuleImportRetainsConcurrentEdits(t *testing.T, newFixture NewRulesFixture) {
	f := newFixture(t)
	ctx := context.Background()
	const epgID = int64(5432)
	if created, err := f.Import.ImportEPGStationRule(ctx, epgID, store.RuleInput{Name: "EPG initial", Sites: []string{"concurrent-site"}}); err != nil || !created {
		t.Fatalf("ImportEPGStationRule(seed) = %t, %v, want true, nil", created, err)
	}
	rows, err := f.Store.List(ctx)
	if err != nil || len(rows) != 1 {
		t.Fatalf("List(seed) = %d, %v, want one rule", len(rows), err)
	}
	rule := rows[0]

	description := "concurrent manual description"
	priority := int32(37)
	dedupeEnabled := true
	threshold := float32(0.73)
	window := int64(86400)
	keepOriginal := "until_encoded"
	profiles := []string{"h264"}
	metadata := map[string]any{"manual": "concurrent"}
	callbackRan := false
	observed, _ := f.ObserveRuleReads(t, func() {
		callbackRan = true
		if _, err := f.Store.Update(ctx, rule.ID, store.RuleInput{
			Name: rule.Name, Description: &description, Priority: &priority,
			DedupeEnabled: &dedupeEnabled, DedupeThreshold: &threshold, DedupeWindowSeconds: &window,
			KeepOriginal: &keepOriginal, EncodeProfiles: &profiles, Metadata: &metadata,
			TextMatches: rule.TextMatches, Services: rule.Services, ChannelTypes: rule.ChannelTypes,
			Genres: rule.Genres, Times: rule.Times, Sites: rule.Sites,
		}); err != nil {
			t.Fatalf("Store.Update(concurrent manual edit) error = %v", err)
		}
	})
	importer, ok := observed.(store.RuleImport)
	if !ok {
		t.Fatalf("observed Rules %T does not implement RuleImport", observed)
	}
	conflictingDescription := "EPG description"
	conflictingPriority := int32(2)
	conflictingDedupe := false
	conflictingThreshold := float32(0.2)
	conflictingWindow := int64(60)
	conflictingKeepOriginal := "always"
	conflictingProfiles := []string{"av1"}
	conflictingMetadata := map[string]any{"source": "epg"}
	if created, err := importer.ImportEPGStationRule(ctx, epgID, store.RuleInput{
		Name: "EPG update", Enabled: boolValue(true), Description: &conflictingDescription,
		Priority: &conflictingPriority, DedupeEnabled: &conflictingDedupe, DedupeThreshold: &conflictingThreshold,
		DedupeWindowSeconds: &conflictingWindow, KeepOriginal: &conflictingKeepOriginal,
		EncodeProfiles: &conflictingProfiles, Metadata: &conflictingMetadata, Sites: rule.Sites,
		TextMatches: []store.RuleTextMatch{{Target: "name", Mode: "keyword", Value: "imported"}},
	}); err != nil || created {
		t.Fatalf("ImportEPGStationRule(after concurrent edit) = %t, %v, want false, nil", created, err)
	}
	if !callbackRan {
		t.Fatal("concurrent manual edit callback did not run")
	}
	rows, err = f.Store.List(ctx)
	if err != nil || len(rows) != 1 {
		t.Fatalf("List(after concurrent import) = %d, %v, want one rule", len(rows), err)
	}
	got := rows[0]
	if got.Name != "EPG update" || len(got.TextMatches) != 1 || got.TextMatches[0].Value != "imported" {
		t.Fatalf("import-owned fields after concurrent import = %+v, want name and child update", got)
	}
	if got.Description != description || got.Priority != priority || !got.DedupeEnabled ||
		got.DedupeThreshold == nil || *got.DedupeThreshold != threshold ||
		got.DedupeWindowSeconds == nil || *got.DedupeWindowSeconds != window ||
		got.KeepOriginal != keepOriginal || !slices.Equal(got.EncodeProfiles, profiles) ||
		got.Metadata["manual"] != "concurrent" {
		t.Fatalf("manual fields after concurrent import = %+v, want concurrent edit retained", got)
	}
}

// runRuleImportRace は、新しい ID への同時取り込みが 1 本だけ作成することを確かめる。
// 負けた取り込みは既存への更新になるか、一意違反として ErrConflict を返す。
func runRuleImportRace(t *testing.T, f RulesFixture) {
	ctx := context.Background()
	const racers = 8
	before, err := f.Store.List(ctx)
	if err != nil {
		t.Fatalf("List(before race) error = %v", err)
	}
	type outcome struct {
		created bool
		err     error
	}
	for id := int64(9001); id <= 9003; id++ {
		start := make(chan struct{})
		outcomes := make(chan outcome, racers)
		for range racers {
			go func() {
				<-start
				created, err := f.Import.ImportEPGStationRule(ctx, id, store.RuleInput{Name: "race"})
				outcomes <- outcome{created: created, err: err}
			}()
		}
		close(start)
		creations := 0
		for range racers {
			got := <-outcomes
			switch {
			case got.err == nil:
				if got.created {
					creations++
				}
			case errors.Is(got.err, store.ErrConflict):
			default:
				t.Fatalf("concurrent ImportEPGStationRule(%d) error = %v", id, got.err)
			}
		}
		if creations != 1 {
			t.Fatalf("concurrent imports of %d created %d rules, want 1", id, creations)
		}
	}
	after, err := f.Store.List(ctx)
	if err != nil || len(after) != len(before)+3 {
		t.Fatalf("List(after race) = %d rules, %v, want %d", len(after), err, len(before)+3)
	}
}

func ruleInput(name string, priority int32, match string) store.RuleInput {
	return store.RuleInput{
		Name: name, Priority: &priority,
		TextMatches: []store.RuleTextMatch{{Target: "name", Mode: "keyword", Value: match}},
	}
}

func boolValue(value bool) *bool { return &value }

func assertRuleChildren(t *testing.T, got store.Rule, want store.RuleInput) {
	t.Helper()
	if !slices.Equal(got.TextMatches, want.TextMatches) {
		t.Errorf("text matches = %+v, want %+v", got.TextMatches, want.TextMatches)
	}
	if !slices.Equal(got.Services, want.Services) {
		t.Errorf("services = %+v, want %+v", got.Services, want.Services)
	}
	if !slices.Equal(got.ChannelTypes, want.ChannelTypes) {
		t.Errorf("channel types = %v, want %v", got.ChannelTypes, want.ChannelTypes)
	}
	if !slices.Equal(got.Genres, want.Genres) {
		t.Errorf("genres = %v, want %v", got.Genres, want.Genres)
	}
	if !slices.Equal(got.Times, want.Times) {
		t.Errorf("time windows = %+v, want %+v", got.Times, want.Times)
	}
	if !slices.Equal(got.Sites, want.Sites) {
		t.Errorf("sites = %v, want %v", got.Sites, want.Sites)
	}
}

func ruleIDs(rules []store.Rule) []int64 {
	ids := make([]int64, len(rules))
	for i, rule := range rules {
		ids[i] = rule.ID
	}
	return ids
}

// runRuleRevisions は、ルールの書き込みが影響する site の ruler 入力の版だけを 1 ずつ進めることを確かめる。
func runRuleRevisions(t *testing.T, newFixture NewRulesFixture) {
	f := newFixture(t)
	if f.Pass == nil || len(f.AllSites) < 3 {
		t.Fatal("rules fixture needs Pass and at least three AllSites")
	}
	ctx := context.Background()
	a, b, c := f.AllSites[0], f.AllSites[1], f.AllSites[2]
	// step は fn を実行し、want に挙げた site だけが 1 進み、残りの構成 site は変わらないことを確かめる。
	step := func(name string, want []string, fn func()) {
		t.Helper()
		before := rulerRevisions(t, f.Pass, f.AllSites)
		fn()
		after := rulerRevisions(t, f.Pass, f.AllSites)
		for _, site := range f.AllSites {
			wantDelta := int64(0)
			if slices.Contains(want, site) {
				wantDelta = 1
			}
			if got := after[site] - before[site]; got != wantDelta {
				t.Errorf("%s: revision delta of site %s = %d, want %d", name, site, got, wantDelta)
			}
			if got := applyEmptyPlan(t, f.Pass, site, before[site]); got.InputRevisionChanged != (wantDelta == 1) || got.IntentsChanged {
				t.Errorf("%s: plan of site %s read before the write = %+v, want discarded = %v", name, site, got, wantDelta == 1)
			}
		}
	}
	withSites := func(sites ...string) store.RuleInput {
		in := ruleInput("revision rule", 1, "revision")
		in.Sites = sites
		return in
	}

	var scoped, global store.Rule
	step("Create(scoped)", []string{a}, func() {
		var err error
		if scoped, err = f.Store.Create(ctx, withSites(a)); err != nil {
			t.Fatalf("Create(scoped) = %v", err)
		}
	})
	step("Create(no sites)", f.AllSites, func() {
		var err error
		if global, err = f.Store.Create(ctx, withSites()); err != nil {
			t.Fatalf("Create(no sites) = %v", err)
		}
	})
	step("Update(move a to b)", []string{a, b}, func() {
		if _, err := f.Store.Update(ctx, scoped.ID, withSites(b)); err != nil {
			t.Fatalf("Update(move) = %v", err)
		}
	})
	step("Update(scoped to no sites)", f.AllSites, func() {
		if _, err := f.Store.Update(ctx, scoped.ID, withSites()); err != nil {
			t.Fatalf("Update(to no sites) = %v", err)
		}
	})
	step("Update(no sites to scoped)", f.AllSites, func() {
		if _, err := f.Store.Update(ctx, scoped.ID, withSites(c)); err != nil {
			t.Fatalf("Update(to scoped) = %v", err)
		}
	})
	step("Delete(scoped)", []string{c}, func() {
		if _, err := f.Store.Delete(ctx, scoped.ID); err != nil {
			t.Fatalf("Delete(scoped) = %v", err)
		}
	})
	step("Delete(no sites)", f.AllSites, func() {
		if _, err := f.Store.Delete(ctx, global.ID); err != nil {
			t.Fatalf("Delete(no sites) = %v", err)
		}
	})
	step("Import(create scoped)", []string{a}, func() {
		if _, err := f.Import.ImportEPGStationRule(ctx, 777, withSites(a)); err != nil {
			t.Fatalf("Import(create) = %v", err)
		}
	})
	step("Import(update moves a to b)", []string{a, b}, func() {
		if _, err := f.Import.ImportEPGStationRule(ctx, 777, withSites(b)); err != nil {
			t.Fatalf("Import(update) = %v", err)
		}
	})
	step("Import(update to no sites)", f.AllSites, func() {
		if _, err := f.Import.ImportEPGStationRule(ctx, 777, withSites()); err != nil {
			t.Fatalf("Import(update to no sites) = %v", err)
		}
	})
	step("Import(create no sites)", f.AllSites, func() {
		if _, err := f.Import.ImportEPGStationRule(ctx, 778, withSites()); err != nil {
			t.Fatalf("Import(create no sites) = %v", err)
		}
	})
}

func rulerRevisions(t *testing.T, pass store.RulerPass, sites []string) map[string]int64 {
	t.Helper()
	out := make(map[string]int64, len(sites))
	for _, site := range sites {
		out[site] = currentRulerInputRevision(t, pass, site)
	}
	return out
}

func runRuleDeleteAfterScopeUpdate(t *testing.T, newFixture NewRulesFixture) {
	f := newFixture(t)
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	a, b := f.AllSites[0], f.AllSites[1]
	input := ruleInput("scope revision", 1, "scope")
	input.Sites = []string{a}
	rule, err := f.Store.Create(ctx, input)
	if err != nil {
		t.Fatal(err)
	}
	before := rulerRevisions(t, f.Pass, f.AllSites)
	release := f.HoldRule(t, rule.ID)
	input.Sites = []string{b}
	updated := make(chan error, 1)
	go func() { _, err := f.Store.Update(ctx, rule.ID, input); updated <- err }()
	f.WaitForRuleWriters(t, 1)
	deleted := make(chan error, 1)
	go func() { _, err := f.Store.Delete(ctx, rule.ID); deleted <- err }()
	f.WaitForRuleWriters(t, 2)
	release()
	if err := <-updated; err != nil {
		t.Fatalf("Update: %v", err)
	}
	if err := <-deleted; err != nil {
		t.Fatalf("Delete: %v", err)
	}
	after := rulerRevisions(t, f.Pass, f.AllSites)
	for _, site := range f.AllSites {
		var want int64
		switch site {
		case a:
			want = 1
		case b:
			want = 2
		}
		if got := after[site] - before[site]; got != want {
			t.Errorf("revision delta at %s = %d, want %d", site, got, want)
		}
	}
}
