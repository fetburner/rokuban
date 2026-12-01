package worker

import (
	"github.com/fetburner/rokuban/internal/storemarker"
)

func testMountedStore(name, root string) storemarker.MountedStore {
	if root == "" {
		root = "/test-stores/" + name
	}
	return storemarker.MountedStore{Name: name, Root: root}
}
