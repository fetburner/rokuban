package contracttest

import (
	"testing"
	"time"

	"github.com/fetburner/rokuban/internal/store"
)

// StorageWritesFixture は観測の後の書き込みの差（ListStorageWritesSinceObservation）の契約テストの入力である。
type StorageWritesFixture struct {
	// Open は storeName の置き場に束縛した観測の読み書きを返す。"" は置き場で絞らない読み手。
	Open func(storeName string) store.StorageObservation
	// AddCopy は新しい録画に原本の論理資産（大きさ sizeBytes）を作り、その置き場に 1 行のコピーを作って、その ID を返す。
	// コピーの状態と時刻はそのまま書く（公開や削除の遷移は通さない）。
	AddCopy func(t *testing.T, storeName, state string, sizeBytes int64, createdAt time.Time, deletedAt *time.Time) int64
	// ActivatePending は pending のコピーを、派生物の公開と同じ文で active にする（公開の tx の時刻で created_at を書き直す）。
	ActivatePending func(t *testing.T, copyID int64)
	// SetObservedAt は storage_sync の行の観測時刻だけを書き換える。
	SetObservedAt func(t *testing.T, storeName, root string, at time.Time)
}

// NewStorageWritesFixture は検査ごとに独立した DB の入力を作る。
type NewStorageWritesFixture func(t *testing.T) StorageWritesFixture

// RunStorageWritesSinceObservation は、観測の後に置き場へ書いた量と消した量の差を、PostgreSQL と MySQL で同じに数えることを固定する。
// 境界（観測と同じ時刻の行は数えない）、pending を書いた量に数えないこと、消した量を引くこと、
// 原本の root の観測を起点にすること、置き場ごとに分けることを、1 つの表で確かめる。
func RunStorageWritesSinceObservation(t *testing.T, newFixture NewStorageWritesFixture) {
	t.Helper()
	t.Run("counts writes and deletions strictly after the media observation", func(t *testing.T) {
		t.Parallel()
		f := newFixture(t)
		ctx := t.Context()
		observed := time.Date(2026, 1, 2, 3, 4, 5, 123456000, time.UTC)
		before, after, later := observed.Add(-time.Hour), observed.Add(time.Second), observed.Add(2*time.Second)
		at := func(v time.Time) *time.Time { return &v }

		for _, row := range []struct {
			place string
			root  string
			at    time.Time
		}{
			// 起点は原本の root の観測である。scratch の観測時刻は見ない。
			{"tokyo", "media", observed},
			{"tokyo", "scratch", observed.Add(time.Hour)},
			{"takamatsu", "media", observed},
			// 原本の root を観測していない置き場は返さない。
			{"osaka", "scratch", observed},
			// 観測の後に何も書いていない置き場は 0 を返す。
			{"nagoya", "media", observed},
		} {
			if err := f.Open(row.place).UpsertStorageSync(ctx, store.StorageObservationInput{Root: row.root, Path: "/" + row.root, TotalBytes: 1, AvailableBytes: 1}); err != nil {
				t.Fatalf("UpsertStorageSync(%s, %s): %v", row.place, row.root, err)
			}
			f.SetObservedAt(t, row.place, row.root, row.at)
		}

		// 観測の前に pending で作り、観測の後に公開したコピー。公開の文が created_at を書き直すので、全量を書いた量に数える。
		reservedBefore := f.AddCopy(t, "tokyo", "pending", 2048, before, nil)

		for _, c := range []struct {
			place     string
			state     string
			size      int64
			createdAt time.Time
			deletedAt *time.Time
		}{
			{"tokyo", "active", 1, before, nil},                           // 観測より前に書いた
			{"tokyo", "active", 2, observed, nil},                         // 観測と同じ時刻に書いた（観測に入っている）
			{"tokyo", "active", 4, after, nil},                            // 観測の後に書いた: +4
			{"tokyo", "pending", 8, after, nil},                           // 書き終えていない
			{"tokyo", "deleted", 16, before, at(after)},                   // 観測の後に消した: -16
			{"tokyo", "deleted", 32, before, at(observed)},                // 観測と同じ時刻に消した（観測に入っている）
			{"tokyo", "deleted", 64, after, at(later)},                    // 観測の後に書いて消した: 0
			{"tokyo", "deleting", 128, after, nil},                        // 削除途中でも書いた量に数える: +128
			{"tokyo", "deleted", 256, before.Add(-time.Hour), at(before)}, // 観測より前に消した
			{"takamatsu", "active", 512, after, nil},                      // 別の置き場の書き込み
			{"osaka", "active", 1024, after, nil},                         // 原本の root を観測していない置き場
		} {
			f.AddCopy(t, c.place, c.state, c.size, c.createdAt, c.deletedAt)
		}

		want := map[string]int64{"nagoya": 0, "takamatsu": 512, "tokyo": 4 - 16 + 128}
		check := func(scope string, wantStores []string) {
			t.Helper()
			rows, err := f.Open(scope).ListStorageWritesSinceObservation(ctx)
			if err != nil {
				t.Fatalf("ListStorageWritesSinceObservation(%q): %v", scope, err)
			}
			if len(rows) != len(wantStores) {
				t.Fatalf("ListStorageWritesSinceObservation(%q) = %+v, want stores %v", scope, rows, wantStores)
			}
			for i, row := range rows {
				if row.Store != wantStores[i] || row.NetBytes != want[row.Store] || !row.ObservedAt.Equal(observed) {
					t.Errorf("ListStorageWritesSinceObservation(%q)[%d] = %+v, want store %s net %d observed %s",
						scope, i, row, wantStores[i], want[wantStores[i]], observed)
				}
			}
		}
		check("", []string{"nagoya", "takamatsu", "tokyo"})
		check("tokyo", []string{"tokyo"})
		check("osaka", nil)

		// 公開する前の pending は数えず、公開した後は全量を数える。
		f.ActivatePending(t, reservedBefore)
		want["tokyo"] += 2048
		check("tokyo", []string{"tokyo"})
	})
}
