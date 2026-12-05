> [live.md](../live.md) の実機確認について。索引から辿る

### 実機確認について

確認するのは macOS の実 Chrome だけである。Safari・iPhone・iPad と、Windows の HW デコードは確認しない。普段の視聴は Mac の Chrome だけで、player は ManagedMediaSource にも対応しているが、それらの環境では測っていない。

実再生・計器・遅延の判定は、実 Chrome（Playwright の `channel: 'chrome'`）で行う。同梱の Chromium は H.264/AAC をデコードできない。

<details><summary>根拠</summary>

- ブラウザ診断の置き場: `web/e2e/`、`web/e2e/README.md`
- 実 Chrome の起動: `createPlaywrightAdapter('chrome')`（`web/e2e/lib.mjs`）

</details>
