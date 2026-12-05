package main

import (
	"fmt"
	"net/http"
	"testing"

	"github.com/fetburner/rokuban/internal/db/dbtest"
	"github.com/fetburner/rokuban/internal/testutil"
)

// TestServerStreamerMountsRecordingTS は streamer ロールの全置き場に録画 TS ルートが載ることを実サーバー経路で見る。
// 壊し方: server.go から tsMounts の mounter 登録を消すと、期待する 410 が 404 になる。
func TestServerStreamerMountsRecordingTS(t *testing.T) {
	for _, tc := range []struct {
		name      string
		stores    []string
		extraArgs []string
	}{
		{name: "single store", stores: []string{"main"}},
		{name: "every mounted store", stores: []string{"main", "secondary"}, extraArgs: []string{"--stores", "main,secondary"}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			pool := testutil.SetupDB(t)
			storeYAML := ""
			for _, name := range tc.stores {
				storeYAML += fmt.Sprintf("    %s:\n      kind: fs\n      root: %q\n", name, t.TempDir())
			}
			originals := ""
			for i, name := range tc.stores {
				if i == len(tc.stores)-1 {
					originals += fmt.Sprintf("    - store: %s\n", name)
				} else {
					originals += fmt.Sprintf("    - store: %s\n      match:\n        site: default\n", name)
				}
			}
			config := fmt.Sprintf("  stores:\n%s  originals:\n%s  derived: main\n", storeYAML, originals)
			base := startTestServerWithPool(t, "streamer", config, pool, tc.extraArgs...)

			id := dbtest.Recording(t, pool)
			assetID := dbtest.MediaAsset(t, pool, id, func(p *dbtest.MediaAssetParams) {
				p.RelPath = "server-recording-ts-test.m2ts"
			})
			for _, name := range tc.stores {
				dbtest.MediaAssetCopy(t, pool, assetID, func(p *dbtest.MediaAssetCopyParams) {
					p.Store = name
					p.RelPath = "server-recording-ts-test.m2ts"
				})
			}

			for _, storeName := range tc.stores {
				resp, err := http.Get(fmt.Sprintf("%s/api/media/stores/%s/recordings/%d/ts/v8", base, storeName, id))
				if err != nil {
					t.Fatal(err)
				}
				_ = resp.Body.Close()
				if resp.StatusCode != http.StatusGone {
					t.Errorf("store %q status = %d, want 410 (handler mounted)", storeName, resp.StatusCode)
				}
			}
		})
	}
}
