package config

// ライブ視聴の設定。

import (
	"fmt"
)

// LiveConfig はライブ視聴（mirakc の放送 TS の中継）の設定。
//
// **DB を引かない。** 中継は 1 リクエストで閉じ、認可はリバースプロキシに委ねるので、
// config だけで完結する（docs/configuration.md「config と DB の境界」）。
type LiveConfig struct {
	// Enabled が false ならライブ視聴のルートを一切登録しない。既定 false。
	Enabled bool `yaml:"enabled"`

	// TunerPriority は mirakc への各ライブ要求に載せる X-Mirakurun-Priority。
	//
	// ruler が生成する schedule の既定 priority（10）より低く保つことで、チューナー
	// 枯渇時に mirakc が録画側を常に勝たせる（docs/recording/delegation.md §2
	// 「チューナー調停」、issue #91 の決定コメント）。0 なら既定値（1）。
	//
	// **`TunerPriority < rules.priority` はここでは検証しない。** 前者は config
	// （この構造体）、後者は DB（ユーザーが自由に編集できる）で、両者を跨いで
	// 検証する権威がどちらの層にも無い。ルールの priority を既定 10 未満に下げる
	// 運用では、この既定値のままだとライブが録画に勝つ（docs/api/media/live.md
	// §チューナーの調停 参照）。
	TunerPriority int `yaml:"tuner_priority"`
}

func (c *LiveConfig) applyDefaults() {
	if c.TunerPriority == 0 {
		c.TunerPriority = 1
	}
}

// validate は live 設定の妥当性を検査する（Load 時、applyDefaults の後）。
func (c LiveConfig) validate() error {
	// **値域は enabled に関わらず見る。** `enabled: false` のまま値だけ先に
	// 書いておく構成は実在し（`config.compose.yml` が「後で true にする」形で
	// 出荷している）、そこに書き間違えた負値が入ると、ライブを有効にした日に
	// 初めて起動しなくなる。設定ファイルの誤りは書いた時点で出す。
	if c.TunerPriority < 0 {
		return fmt.Errorf("live.tuner_priority must be >= 0, got %d", c.TunerPriority)
	}
	return nil
}
