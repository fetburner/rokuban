package main

import (
	"github.com/fetburner/rokuban/internal/config"
	"github.com/fetburner/rokuban/internal/streamer"
)

// convertLiveConfig は config.LiveConfig を streamer.LiveConfig に写す。
//
// streamer は internal/config を import しないので、フィールドごとの変換が要る。
func convertLiveConfig(c config.LiveConfig) streamer.LiveConfig {
	return streamer.LiveConfig{
		Enabled:       true,
		TunerPriority: c.TunerPriority,
	}
}
