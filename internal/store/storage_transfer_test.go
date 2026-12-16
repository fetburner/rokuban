package store

import "testing"

func TestTransferBacklogReachedLimit(t *testing.T) {
	for _, tt := range []struct {
		name   string
		assets int64
		limit  int
		want   bool
	}{
		{name: "below", assets: 2, limit: 3, want: false},
		{name: "at limit", assets: 3, limit: 3, want: true},
		{name: "above", assets: 4, limit: 3, want: true},
		{name: "disabled", assets: 4, limit: 0, want: false},
		{name: "negative", assets: 4, limit: -1, want: false},
	} {
		t.Run(tt.name, func(t *testing.T) {
			if got := TransferBacklogReachedLimit(tt.assets, tt.limit); got != tt.want {
				t.Fatalf("TransferBacklogReachedLimit(%d, %d) = %t, want %t", tt.assets, tt.limit, got, tt.want)
			}
		})
	}
}
