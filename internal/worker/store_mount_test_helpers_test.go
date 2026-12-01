package worker

import (
	"testing"

	"github.com/fetburner/rokuban/internal/storemarker"
)

func testMountedStore(name, root string) storemarker.MountedStore {
	if root == "" {
		root = "/test-stores/" + name
	}
	return storemarker.MountedStore{Name: name, Root: root}
}

func mustTestMountSet(t testing.TB, mounts ...storemarker.MountedStore) storemarker.MountSet {
	t.Helper()
	set, err := storemarker.NewMountSet(mounts)
	if err != nil {
		t.Fatalf("NewMountSet(): %v", err)
	}
	return set
}

func mustTestMountSetNames(t testing.TB, names ...string) storemarker.MountSet {
	t.Helper()
	mounts := make([]storemarker.MountedStore, len(names))
	for i, name := range names {
		mounts[i] = testMountedStore(name, "")
	}
	return mustTestMountSet(t, mounts...)
}
