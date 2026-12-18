package cmdetect

import (
	"errors"
	"os"
	"path/filepath"
	"testing"

	"github.com/fetburner/rokuban/internal/originalformat"
)

// TestLinkCMInput は、CM 検出のツールへ渡す入力の準備を固定する。TS は input.ts という名前の
// symlink で原本を指し、ツールが読めない形式は TS の名前で渡さない。
// 壊し方: linkCMInput の形式の判定を外すと、第二形式でも input.ts が作られて落ちる。
func TestLinkCMInput(t *testing.T) {
	original := filepath.Join(t.TempDir(), "original.m2ts")
	if err := os.WriteFile(original, []byte("original"), 0o600); err != nil {
		t.Fatal(err)
	}

	t.Run("committed format", func(t *testing.T) {
		jobDir := t.TempDir()
		got, err := linkCMInput(jobDir, original, originalformat.Committed)
		if err != nil {
			t.Fatal(err)
		}
		if want := filepath.Join(jobDir, "input.ts"); got != want {
			t.Errorf("input path = %q, want %q", got, want)
		}
		target, err := os.Readlink(got)
		if err != nil {
			t.Fatal(err)
		}
		if target != original {
			t.Errorf("input links to %q, want the original %q", target, original)
		}
	})

	t.Run("second format", func(t *testing.T) {
		jobDir := t.TempDir()
		got, err := linkCMInput(jobDir, original, "x-rokuban-test-second")
		if !errors.Is(err, originalformat.ErrUnsupported) {
			t.Fatalf("err = %v, want ErrUnsupported", err)
		}
		if got != "" {
			t.Errorf("input path = %q, want empty", got)
		}
		entries, err := os.ReadDir(jobDir)
		if err != nil {
			t.Fatal(err)
		}
		if len(entries) != 0 {
			t.Errorf("job dir has %d entries, want none", len(entries))
		}
	})
}
