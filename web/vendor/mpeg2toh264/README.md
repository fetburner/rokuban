# vendor/mpeg2toh264

Rokuban の Web 本番依存として、MPEG-2 放送 TS を扱う [@mpeg2toh264/player](https://github.com/fetburner/mpeg2toh264) を同梱する。npm には公開されていないため、ビルド済みの `player/dist` をコミットする。画面からは E17-4 で利用する予定で、この取り込みだけでは画面の挙動は変わらない。

## 入手元と理由

Rokuban fork の `rokuban` ブランチは [tsukumijima/mpeg2toh264](https://github.com/tsukumijima/mpeg2toh264) の `main` を土台にしている。otya128 版では、パケット欠けで途切れた AAC フレームの後続バイトが次の PES と結合し、Chrome の音声デコーダーが `PIPELINE_ERROR_DECODE` で停止することがあった。tsukumijima 版はこの欠けをまたぐ再生を改善している。Rokuban 固有の変更は、録画中のファイルへの追従である。ビルド対象は [commit `8f06b50216a34c1429c7e691c47d554bdb48d886`](https://github.com/fetburner/mpeg2toh264/commit/8f06b50216a34c1429c7e691c47d554bdb48d886) に固定する。この変更では `follow: true` のとき応答終端や HTTP 416 で読み取りを終えず、再度開いて読み続ける。長さも更新する。`follow: false` の挙動は変えない。

## 再ビルドと上流更新

`build.sh` は固定した fork の commit を `.cache/mpeg2toh264-src` に checkout し、Rust テスト、WASM ビルド、Node の入力読み込みテスト、player ビルドの順に実行する。どれかが失敗したら、コミット済みの player と notice を更新しない。Rust の wasm ターゲット、`wasm-bindgen` CLI 0.2.126、Node.js、npm が必要。検証した rustc は 1.99.0 で、rustc 自体は固定していない。Cargo home と source checkout のパスは WASM ビルドで `/cargo` と `/mpeg2toh264` に remap する。別の版では出力のバイト列が変わる可能性がある。

上流を更新するときは、fork の `rokuban` ブランチを tsukumijima の新しい `main` へ追随させ、Rokuban の追従変更を載せた commit を作る。その完全な commit SHA を `build.sh` の pin とともに更新し、再ビルドしてテスト・notice を確認する。WASM に入る Rust crate の一覧とライセンス全文も、同じソース checkout と Cargo.lock から `build.sh` が再生成する。

## 確認

- `node web/vendor/mpeg2toh264/smoke/follow.mjs` は Chrome で、伸びていく 40 秒の TS を配り、`follow: false` と `follow: true` の再生を比較する。ffmpeg、ffprobe、Google Chrome、`web/` での依存インストールが必要。既定では実 Chrome を画面付きで起動する。CI や画面のない環境では `MPEG2TOH264_CHROME_PATH=/path/to/chrome MPEG2TOH264_HEADLESS=1` を明示して実行できる。
- 壊した dist で検査するには、別途作った dist を `MPEG2TOH264_PLAYER_DIST=/path/to/broken/dist` に指定する。失敗して終了コード 1 になることを確認する。
- `dist` に含む worker は WASM を data URL として内包する。source map は同梱しない。
