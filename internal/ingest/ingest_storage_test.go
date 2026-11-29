package ingest

import (
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/fetburner/rokuban/internal/mediapath"
	"github.com/fetburner/rokuban/internal/testutil"
)

func TestProbeIngestStorage_CompletesOperationSequenceAndCleansUp(t *testing.T) {
	t.Parallel()
	mediaDir := t.TempDir()

	testutil.RequireNoError(t, ProbeIngestStorage(mediaDir), "ProbeIngestStorage")

	entries, err := os.ReadDir(filepath.Join(mediaDir, "sites"))
	testutil.RequireNoError(t, err, "reading probe directory")
	for _, entry := range entries {
		if mediapath.IsIngestTempFile(entry.Name()) {
			t.Errorf("probe left temporary file %q", entry.Name())
		}
	}
}

// TestProbeIngestStorage_WritesUnderSitesNotRoot は probe が media_dir の root では
// なく ingest が実際に書く sites/ 配下へ書き込むことを固定する。root が
// 実行ユーザーで書けず sites/ 配下だけ書ける k8s 構成（fsGroup が root にしか
// 効かない CSI ドライバ）で、この境界を間違えると fail-fast そのものが偽陽性で
// worker を CrashLoop させる。
func TestProbeIngestStorage_WritesUnderSitesNotRoot(t *testing.T) {
	t.Parallel()
	mediaDir := t.TempDir()

	testutil.RequireNoError(t, ProbeIngestStorage(mediaDir), "ProbeIngestStorage")

	rootEntries, err := os.ReadDir(mediaDir)
	testutil.RequireNoError(t, err, "reading media_dir")
	for _, entry := range rootEntries {
		if mediapath.IsIngestTempFile(entry.Name()) {
			t.Errorf("probe left temporary file directly under media_dir root: %q", entry.Name())
		}
	}
	if _, err := os.Stat(filepath.Join(mediaDir, "sites")); err != nil {
		t.Fatalf("probe did not create the sites/ directory it writes under: %v", err)
	}
}

// TestProbeIngestStorage_ReportsLinkAndFsyncFailures は probe が link と親 dir
// fsync のエラーを返し、作った temp を片付けることを固定する。
func TestProbeIngestStorage_ReportsLinkAndFsyncFailures(t *testing.T) {
	t.Run("link failure surfaces and cleans up", func(t *testing.T) {
		mediaDir := t.TempDir()
		injectedErr := errors.New("injected probe link failure")
		fileOps := defaultIngestFileOperations()
		fileOps.linkFile = func(string, string) error { return injectedErr }

		err := probeIngestStorage(mediaDir, fileOps)
		if !errors.Is(err, injectedErr) {
			t.Fatalf("ProbeIngestStorage error = %v, want wrapped injected link failure", err)
		}
		assertNoIngestTempFiles(t, mediaDir)
	})

	t.Run("parent fsync failure surfaces and cleans up", func(t *testing.T) {
		mediaDir := t.TempDir()
		injectedErr := errors.New("injected probe parent fsync failure")
		fileOps := defaultIngestFileOperations()
		originalSync := fileOps.syncParentDir
		fileOps.syncParentDir = func(path string) error {
			if err := originalSync(path); err != nil {
				return err
			}
			return injectedErr
		}

		err := probeIngestStorage(mediaDir, fileOps)
		if !errors.Is(err, injectedErr) {
			t.Fatalf("ProbeIngestStorage error = %v, want wrapped injected parent fsync failure", err)
		}
		assertNoIngestTempFiles(t, mediaDir)
	})
}

func TestProbeIngestStorage_RejectsMissingOrNonDirectory(t *testing.T) {
	t.Parallel()
	missing := filepath.Join(t.TempDir(), "missing")
	if err := ProbeIngestStorage(missing); err == nil {
		t.Fatal("ProbeIngestStorage(missing) returned nil")
	} else if !strings.Contains(err.Error(), "storage.media_dir") {
		t.Errorf("error = %q, want storage.media_dir context", err)
	}

	filePath := filepath.Join(t.TempDir(), "media-file")
	testutil.RequireNoError(t, os.WriteFile(filePath, []byte("not a directory"), 0o644), "writing non-directory probe target")
	if err := ProbeIngestStorage(filePath); err == nil {
		t.Fatal("ProbeIngestStorage(file) returned nil")
	} else if !strings.Contains(err.Error(), "not a directory") {
		t.Errorf("error = %q, want not-a-directory context", err)
	}
}
