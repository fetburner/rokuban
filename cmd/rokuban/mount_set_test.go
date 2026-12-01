package main

import (
	"testing"

	"github.com/fetburner/rokuban/internal/storemarker"
)

func mustTestMountSet(t testing.TB, names []string, roots map[string]string) storemarker.MountSet {
	t.Helper()
	stores := make([]storemarker.MountedStore, len(names))
	for i, name := range names {
		stores[i] = storemarker.MountedStore{Name: name, Root: roots[name]}
	}
	set, err := storemarker.NewMountSet(stores)
	if err != nil {
		t.Fatalf("NewMountSet(): %v", err)
	}
	return set
}
