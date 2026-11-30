package store

import "testing"

func TestNewStoragePolicyRequiresExplicitPlacement(t *testing.T) {
	policy := NewStoragePolicy([]OriginalStoreRule{{Store: "archive"}}, []string{"archive"}, "archive")
	if policy.PlacementEnabled() {
		t.Fatal("NewStoragePolicy enabled placement deletion without an explicit opt-in")
	}
	if !policy.WithPlacementEnabled(true).PlacementEnabled() {
		t.Fatal("WithPlacementEnabled(true) did not enable placement deletion")
	}
}

func TestZeroStoragePolicyHasNoStoresAndNoPlacement(t *testing.T) {
	policy := StoragePolicy{}
	if stores := policy.FSStores(); len(stores) != 0 {
		t.Fatalf("zero policy FS stores = %v, want none", stores)
	}
	if derived := policy.DerivedStore(); derived != "" {
		t.Fatalf("zero policy derived store = %q, want empty", derived)
	}
	if policy.PlacementEnabled() {
		t.Fatal("zero policy enables placement deletion")
	}
}
