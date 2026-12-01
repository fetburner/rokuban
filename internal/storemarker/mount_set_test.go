package storemarker

import (
	"slices"
	"testing"
)

func TestMountSetKeepsCanonicalOrderedIdentityWithoutMutableAliases(t *testing.T) {
	input := []MountedStore{{Name: "tokyo", Root: "/mnt/tokyo"}, {Name: "nagoya", Root: "/mnt/nagoya"}}
	set, err := NewMountSet(input)
	if err != nil {
		t.Fatalf("NewMountSet(): %v", err)
	}

	input[0] = MountedStore{Name: "replaced", Root: "/mnt/replaced"}
	stores := set.Stores()
	stores[1] = MountedStore{Name: "also-replaced", Root: "/mnt/also-replaced"}
	if got, want := set.Names(), []string{"tokyo", "nagoya"}; !slices.Equal(got, want) {
		t.Fatalf("Names() = %v, want %v", got, want)
	}
	if got, ok := set.First(); !ok || got != (MountedStore{Name: "tokyo", Root: "/mnt/tokyo"}) {
		t.Fatalf("First() = (%+v, %t), want first configured mount", got, ok)
	}
	if got, ok := set.Lookup("nagoya"); !ok || got != (MountedStore{Name: "nagoya", Root: "/mnt/nagoya"}) {
		t.Fatalf("Lookup(nagoya) = (%+v, %t), want configured mount", got, ok)
	}
	if _, ok := set.Lookup("replaced"); ok {
		t.Fatal("Lookup(replaced) succeeded after caller mutated the input slice")
	}
	roots := set.Roots()
	roots["tokyo"] = "/mutated"
	if got := set.Roots()["tokyo"]; got != "/mnt/tokyo" {
		t.Fatalf("Roots() leaked a mutable map alias: tokyo root = %q", got)
	}
}

func TestMountSetAllowsEmptyDBOnlyConfiguration(t *testing.T) {
	set, err := NewMountSet(nil)
	if err != nil {
		t.Fatalf("NewMountSet(nil): %v", err)
	}
	if got, ok := set.First(); ok || got != (MountedStore{}) {
		t.Fatalf("First() for empty set = (%+v, %t), want no mount", got, ok)
	}
	if len(set.Names()) != 0 || len(set.Roots()) != 0 || len(set.Stores()) != 0 {
		t.Fatal("empty MountSet returned a non-empty view")
	}
}

func TestNewMountSetRejectsInvalidIdentity(t *testing.T) {
	tests := []struct {
		name   string
		stores []MountedStore
	}{
		{name: "empty name", stores: []MountedStore{{Root: "/mnt/tokyo"}}},
		{name: "empty root", stores: []MountedStore{{Name: "tokyo"}}},
		{name: "duplicate name", stores: []MountedStore{{Name: "tokyo", Root: "/mnt/a"}, {Name: "tokyo", Root: "/mnt/b"}}},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			if _, err := NewMountSet(tt.stores); err == nil {
				t.Fatalf("NewMountSet(%+v) succeeded, want invalid identity error", tt.stores)
			}
		})
	}
}
