package storemarker

import (
	"fmt"
)

// MountedStore は、このプロセスにマウントした FS 置き場を 1 つ表す。
// Name は設定上の置き場名、Root はその置き場のローカルファイルシステムの root である。
type MountedStore struct {
	Name string
	Root string
}

// RequireMarker は、この root がまだ Name の目印を含むかを検査する。
// 検査は I/O の時点で行う。MountedStore を構築しても、root が今もその名前の
// ファイルシステムを指すことは証明されない。
func (m MountedStore) RequireMarker(operation string) error {
	return RequireMediaStoreMarker(m.Root, m.Name, operation)
}

// MountSet は、マウントした FS 置き場を `--stores` の順に保持する。
// 非公開のスライスが唯一の正本で、Stores・Names・Roots はそこから導く。
type MountSet struct {
	stores []MountedStore
}

// NewMountSet は順序付きのマウントを複製し、検査する。空の集合は有効で、
// DB とリモートの object store だけを使うプロセスが使う。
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

// Stores は `--stores` の順に並んだマウントの複製を返す。
func (s MountSet) Stores() []MountedStore {
	return append([]MountedStore(nil), s.stores...)
}

// Names は、マウントした置き場の名前を `--stores` の順に返す。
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

// Roots は、置き場の名前からそのローカル root への新しい map を返す。
func (s MountSet) Roots() map[string]string {
	roots := make(map[string]string, len(s.stores))
	for _, mounted := range s.stores {
		roots[mounted.Name] = mounted.Root
	}
	return roots
}
