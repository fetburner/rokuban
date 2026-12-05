> [live.md](../live.md) の実機確認について。索引から辿る

### 実機確認について

ライブの確認対象は実 Chrome（macOS）だけである。普段の視聴が Mac の Chrome だけなので、Safari・iPad・Windows の HW デコードでは放送 TS の再生を測っていない。ライブの視聴は LAN の中で行う前提で、地上波は約 17 Mbps、BS は約 24 Mbps の放送 TS をそのまま流す。

ブラウザの判定は Playwright の `channel: 'chrome'` で行う。同梱の Chromium は H.264 / AAC をデコードできないので、実再生の判定には使わない。

<details><summary>根拠</summary>

- 実 Chrome の指定: `web/e2e/lib.mjs`
- 同梱 Chromium の非対応: 実 Chrome での再生の確認（[録画再生](../recordings/playback.md) の判定と同じ理由）
</details>
