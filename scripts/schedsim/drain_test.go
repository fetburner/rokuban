package main

import "testing"

// TestDrainWaitWaitsForTheGapBetweenRecordings は、録画中と、止めてから起き直す間に始まる
// 録画を避けて、最初の空きまで待つことを見る。
func TestDrainWaitWaitsForTheGapBetweenRecordings(t *testing.T) {
	in := single(
		Slot{ChannelType: "GR", Channel: "16", Start: 10, End: 40},
		Slot{ChannelType: "GR", Channel: "21", Start: 40, End: 70},
		Slot{ChannelType: "GR", Channel: "22", Start: 80, End: 90},
	)
	in.Tuners = []Tuner{tunerGR, tunerAll}
	attempts := Execute(in, indices(3), nil)
	for _, tt := range []struct{ at, want int }{
		{9, 0},   // 起き直す 10 分までに始まる録画は無い
		{10, 60}, // 10 分に始まる録画と続く 1 本が終わる 70 分まで待つ
		{20, 50}, // 録画中
		{79, 0},  // 起き直す 80 分までに始まる録画は無い
		{80, 10}, // 80 分に始まる録画が終わる 90 分まで待つ
		{90, 0},
	} {
		if got := DrainWait(in, attempts, tt.at, 200, 1); got != tt.want {
			t.Errorf("DrainWait at %d = %d, want %d", tt.at, got, tt.want)
		}
	}
	// 起き直すのに 5 分かかるなら、10 分に始まる録画の 5 分前から止められない。
	if got := DrainWait(in, attempts, 6, 200, 5); got != 64 {
		t.Errorf("DrainWait at 6 with a 5-minute window = %d, want 64", got)
	}
	if got := DrainWait(in, attempts, 20, 60, 1); got != -1 {
		t.Errorf("DrainWait without a gap = %d, want -1", got)
	}
}
