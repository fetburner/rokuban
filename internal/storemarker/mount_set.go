package storemarker

import (
	"fmt"
)

// MountedStore identifies one filesystem store mounted in this process.
// Name is the configured store name; Root is its local filesystem root.
type MountedStore struct {
	Name string
	Root string
}

// RequireMarker verifies that this root still contains the marker for Name.
// The check is performed at the point of I/O; constructing a MountedStore does
// not attest that the root currently refers to the named filesystem.
func (m MountedStore) RequireMarker(operation string) error {
	return RequireMediaStoreMarker(m.Root, m.Name, operation)
}

// MountSet keeps the mounted filesystem stores in CLI order. Its private slice
// is the source for lookup, root maps, and the ingest fallback order.
type MountSet struct {
	stores []MountedStore
}

// NewMountSet copies and validates the ordered mounts. An empty set is valid
// for processes that only use the database and remote object stores.
func NewMountSet(stores []MountedStore) (MountSet, error) {
	ordered := append([]MountedStore(nil), stores...)
	seen := make(map[string]struct{}, len(ordered))
	for i, mounted := range ordered {
		if mounted.Name == "" {
			return MountSet{}, fmt.Errorf("mounted store at index %d has an empty name", i)
		}
		if mounted.Root == "" {
			return MountSet{}, fmt.Errorf("mounted store %q has an empty root", mounted.Name)
		}
		if _, exists := seen[mounted.Name]; exists {
			return MountSet{}, fmt.Errorf("mounted store %q is repeated", mounted.Name)
		}
		seen[mounted.Name] = struct{}{}
	}
	return MountSet{stores: ordered}, nil
}

// Stores returns a copy of the CLI-ordered mounts.
func (s MountSet) Stores() []MountedStore {
	return append([]MountedStore(nil), s.stores...)
}

// Names returns mounted store names in CLI order.
func (s MountSet) Names() []string {
	if len(s.stores) == 0 {
		return nil
	}
	names := make([]string, len(s.stores))
	for i, mounted := range s.stores {
		names[i] = mounted.Name
	}
	return names
}

// Roots returns a new map of mounted store names to their local roots.
func (s MountSet) Roots() map[string]string {
	roots := make(map[string]string, len(s.stores))
	for _, mounted := range s.stores {
		roots[mounted.Name] = mounted.Root
	}
	return roots
}

// Lookup finds a mounted store by configured name.
func (s MountSet) Lookup(name string) (MountedStore, bool) {
	for _, mounted := range s.stores {
		if mounted.Name == name {
			return mounted, true
		}
	}
	return MountedStore{}, false
}

// First returns the first mounted store in CLI order.
func (s MountSet) First() (MountedStore, bool) {
	if len(s.stores) == 0 {
		return MountedStore{}, false
	}
	return s.stores[0], true
}
