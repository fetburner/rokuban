package config

import "fmt"

// LiveConfig はライブ視聴の設定。ライブは mirakc の放送 TS を中継するだけで、
// 変換（ffmpeg）もセッションも持たない。DB も引かない。
type LiveConfig struct {
	// Enabled が false ならライブ視聴のルートを登録しない。既定 false。
	Enabled bool `yaml:"enabled"`

	// TunerPriority は mirakc への各ライブ要求に載せる X-Mirakurun-Priority。
	//
	// ruler が生成する schedule の既定 priority（10）より低く保つことで、チューナー
	// 枯渇時に mirakc が録画側を常に勝たせる（docs/recording/delegation.md §2
	// 「チューナー調停」）。0 なら既定値（1）。
	//
	// `TunerPriority < rules.priority` はここでは検証しない（前者は config、後者は
	// DB で、両者を跨いで検証する権威がどちらの層にも無い）。
	TunerPriority int `yaml:"tuner_priority"`
}

func (c *LiveConfig) applyDefaults() {
	if c.TunerPriority == 0 {
		c.TunerPriority = 1
	}
}

// validate はライブ設定の妥当性を検査する（Load 時、applyDefaults の後）。
// 値域は enabled に関わらず見る（書いた時点で誤りを出す）。
func (c LiveConfig) validate() error {
	if c.TunerPriority < 0 {
		return fmt.Errorf("live.tuner_priority must be >= 0, got %d", c.TunerPriority)
	}
	return nil
}
