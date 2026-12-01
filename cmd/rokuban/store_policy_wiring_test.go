package main

import (
	"context"
	"reflect"
	"testing"
	"time"

	"github.com/fetburner/rokuban/internal/config"
	"github.com/fetburner/rokuban/internal/ingest"
	"github.com/fetburner/rokuban/internal/objstore/fsstore"
	"github.com/fetburner/rokuban/internal/ruler"
	"github.com/fetburner/rokuban/internal/store"
	"github.com/fetburner/rokuban/internal/testutil"
)

// policyWiringStorage は site で原本の置き場が分かれる設定を返す。年齢 0 の評価で、
// takamatsu は nagoya、それ以外は tokyo になる。空の方針を束ねた store は "" を返す。
func policyWiringStorage(t *testing.T, derived string, extra map[string]config.StoreConfig) config.StorageConfig {
	t.Helper()
	stores := map[string]config.StoreConfig{
		"tokyo":  {Kind: "fs", Root: t.TempDir()},
		"nagoya": {Kind: "fs", Root: t.TempDir()},
	}
	for name, sc := range extra {
		stores[name] = sc
	}
	return config.StorageConfig{
		Stores: stores,
		Originals: []config.OriginalStoreRule{
			{Match: &config.OriginalStoreMatch{Site: "takamatsu"}, Store: "nagoya"},
			{Store: "tokyo"},
		},
		Derived: derived,
	}
}

// requireBoundOriginalRules は、store に束ねた方針の原本の規則を年齢 0 で評価し、設定どおりの置き場が返ることを確かめる。
func requireBoundOriginalRules(t *testing.T, label string, chooser store.IngestStoreChooser) {
	t.Helper()
	for site, want := range map[string]string{"takamatsu": "nagoya", "home": "tokyo"} {
		got, err := chooser.DesiredOriginalStoreAtIngest(context.Background(), site)
		testutil.RequireNoError(t, err, "evaluating the bound original rules")
		if got != want {
			t.Fatalf("%s: desired original store for site %q = %q, want %q", label, site, got, want)
		}
	}
}

// TestWorkerDepsBindStoragePolicyToUnscopedMedia は、worker の起動経路（newWorkerDeps）が置き場に束ねない
// Media に設定の方針を束ねることを確かめる。この Media は転送の reconcile・転送・encode の背圧・ingest の
// 置き場選びが共有する。空の方針を束ねると、desired の置き場が決まらず転送が黙って止まる。
func TestWorkerDepsBindStoragePolicyToUnscopedMedia(t *testing.T) {
	pool := testutil.SetupDB(t)
	cfg := &config.Config{Mirakcs: []config.MirakcSite{{Site: "home", URL: "http://127.0.0.1:1"}}, Storage: policyWiringStorage(t, "tokyo", nil)}
	policy, err := cfg.Storage.BuildStorePolicy()
	testutil.RequireNoError(t, err, "building the storage policy")
	roots := map[string]string{"tokyo": cfg.Storage.Stores["tokyo"].Root, "nagoya": cfg.Storage.Stores["nagoya"].Root}

	deps, _, err := newWorkerDeps(context.Background(), cfg, policy, nil, mustTestMountSet(t, []string{"nagoya", "tokyo"}, roots), []string{"ruler"}, &dbHandle{pg: pool}, nil, false)
	testutil.RequireNoError(t, err, "building worker deps")

	requireBoundOriginalRules(t, "RegistrationConfig.IngestStores", deps.IngestStores)
	transfer, ok := deps.UnscopedStorageTransfer.(store.IngestStoreChooser)
	if !ok {
		t.Fatalf("RegistrationConfig.UnscopedStorageTransfer (%T) does not evaluate original rules", deps.UnscopedStorageTransfer)
	}
	requireBoundOriginalRules(t, "RegistrationConfig.UnscopedStorageTransfer", transfer)
}

// TestStoreScopedDerivedMediaBindsStoragePolicy は、派生物の置き場が S3 のとき、置き場ごとの依存
// （newStoreScopedDeps）が派生物の Media に設定の方針を束ねることを確かめる。この Media は S3 の削除パスの
// 配置判定に使われ、空の方針を束ねると desired から外れたコピーを消さなくなる。
func TestStoreScopedDerivedMediaBindsStoragePolicy(t *testing.T) {
	pool := testutil.SetupDB(t)
	cfg := &config.Config{Mirakcs: []config.MirakcSite{{Site: "home"}}, Storage: policyWiringStorage(t, "archive", map[string]config.StoreConfig{"archive": {Kind: "s3"}})}
	policy, err := cfg.Storage.BuildStorePolicy()
	testutil.RequireNoError(t, err, "building the storage policy")
	derivedObjects, err := fsstore.New(t.TempDir())
	testutil.RequireNoError(t, err, "creating derived objects")

	// 名前順で最初の FS 置き場（nagoya）が S3 の削除パスを持つ。
	scoped := mustNewStoreScopedDeps(t, pool, cfg, policy, "nagoya", t.TempDir(), derivedObjects)
	if scoped.DeleteReconcile.DerivedObjectDeleteStores == nil {
		t.Fatal("nagoya has no derived object delete stores")
	}
	derivedDelete, ok := scoped.DeleteReconcile.DerivedObjectDeleteStores.MediaDelete().(store.IngestStoreChooser)
	if !ok {
		t.Fatalf("derived MediaDelete (%T) does not evaluate original rules", scoped.DeleteReconcile.DerivedObjectDeleteStores.MediaDelete())
	}
	requireBoundOriginalRules(t, "DerivedObjectDeleteStores.MediaDelete", derivedDelete)
}

// TestWorkerDepsFillRulerConfigAndStores は、worker の起動経路（newWorkerDeps）が ruler の設定値を config.yml
// の値から、永続化の契約を pgstore から詰めることを確かめる。どれか 1 つを詰め忘れるとこのテストが落ちる。
// 値はすべて 0 でない相異なるリテラルにして、取り違えも検出する。
func TestWorkerDepsFillRulerConfigAndStores(t *testing.T) {
	pool := testutil.SetupDB(t)
	retractGrace := 2 * time.Hour
	cfg := &config.Config{
		Mirakcs: []config.MirakcSite{{Site: "home", URL: "http://127.0.0.1:1"}},
		Storage: policyWiringStorage(t, "tokyo", nil),
		Epg:     config.EpgConfig{RetentionGrace: 36 * time.Hour},
		Ruler:   config.RulerConfig{MaxDeletesPerPass: 17, RetractGrace: &retractGrace},
	}
	policy, err := cfg.Storage.BuildStorePolicy()
	testutil.RequireNoError(t, err, "building the storage policy")
	roots := map[string]string{"tokyo": cfg.Storage.Stores["tokyo"].Root, "nagoya": cfg.Storage.Stores["nagoya"].Root}

	deps, _, err := newWorkerDeps(context.Background(), cfg, policy, nil, mustTestMountSet(t, []string{"nagoya", "tokyo"}, roots), []string{"ruler"}, &dbHandle{pg: pool}, nil, false)
	testutil.RequireNoError(t, err, "building worker deps")

	want := ruler.Config{RetentionGrace: 36 * time.Hour, MaxDeletesPerPass: 17, RetractGrace: 2 * time.Hour}
	if !reflect.DeepEqual(deps.Ruler, want) {
		t.Errorf("RegistrationConfig.Ruler = %+v, want %+v", deps.Ruler, want)
	}
	if deps.RulerStores.RulerPass == nil {
		t.Error("RegistrationConfig.RulerStores.RulerPass is nil")
	}
	if deps.RulerStores.ProgramSearch == nil {
		t.Error("RegistrationConfig.RulerStores.ProgramSearch is nil")
	}
}

// TestWorkerDepsFillIngestConfigAndStores は、ingest の設定値と永続化の契約が起動経路で詰まることを確かめる。
// 設定値は newWorkerDeps が RegistrationConfig.Ingest に、契約は置き場ごとの newStoreScopedDeps が StoreWorkerConfig.Ingest に詰める。
// どれか 1 つを詰め忘れるとこのテストが落ちる。値はすべて 0 でない相異なるリテラルにする。
func TestWorkerDepsFillIngestConfigAndStores(t *testing.T) {
	pool := testutil.SetupDB(t)
	cfg := &config.Config{
		Mirakcs:      []config.MirakcSite{{Site: "home", URL: "http://127.0.0.1:1"}},
		Storage:      policyWiringStorage(t, "tokyo", nil),
		RecordingHLS: config.RecordingHLSConfig{Enabled: true},
		Ingest:       config.IngestConfig{StallTimeout: 45 * time.Second},
	}
	policy, err := cfg.Storage.BuildStorePolicy()
	testutil.RequireNoError(t, err, "building the storage policy")
	roots := map[string]string{"tokyo": cfg.Storage.Stores["tokyo"].Root, "nagoya": cfg.Storage.Stores["nagoya"].Root}

	deps, _, err := newWorkerDeps(context.Background(), cfg, policy, nil, mustTestMountSet(t, []string{"nagoya", "tokyo"}, roots), []string{"ingest"}, &dbHandle{pg: pool}, nil, false)
	testutil.RequireNoError(t, err, "building worker deps")
	want := ingest.Config{RecordingHLSEnabled: true, StallTimeout: 45 * time.Second}
	if !reflect.DeepEqual(deps.Ingest, want) {
		t.Errorf("RegistrationConfig.Ingest = %+v, want %+v", deps.Ingest, want)
	}

	scoped := mustNewStoreScopedDeps(t, pool, cfg, policy, "tokyo", roots["tokyo"], nil)
	if scoped.Ingest.Precheck == nil {
		t.Error("StoreWorkerConfig.Ingest.Precheck is nil")
	}
	if scoped.Ingest.RecordTarget == nil {
		t.Error("StoreWorkerConfig.Ingest.RecordTarget is nil")
	}
}
