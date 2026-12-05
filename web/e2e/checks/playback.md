# 録画再生のブラウザ確認

### 録画の原本 TS（`recording-playback-timeline.mjs`）

実ブラウザで、原本 TS を `Mpeg2TsPlayer` に読ませ、録画時間軸から seek することを確認する。原本 TS の URL は `Recording.media.playbackUrl`（`/api/media/stores/{store}/recordings/{id}/ts/v{gen}`）である。Go の fixture test が目印入りの原本 TS を作るので、Go と ffmpeg が要る。

fixture は MPEG-2 映像（インターレース符号化、GOP 15）と AAC 音声の TS である。最初の映像フレームを音声より 0.7 秒遅らせる。放送では音が絵より先に始まることがあり、`zeroAtFirstVideo` を渡さない player は時刻 0 を音声の先頭に置くため、すべての目印が約 0.72 秒遅れて見える。期待する時刻は、フレームの PTS から最初の映像フレームの PTS を引いた秒で、ffprobe と ffmpeg の復号から求める。GOP を 60 フレームにしたインターレースの fixture では、`follow` の player の再生が約 5 秒で止まった（実 Chrome で測定。下の「未解決」と同じ原因かは未確認）。

**実 Chrome だけで確認する。** Playwright 同梱の Chromium は H.264 / AAC を再生できず、`Mpeg2TsPlayer` は MPEG-2 を H.264 へ変換して MSE に渡す。WebKit は対象にしない。player の型定義によると、MediaSource を持つのは Chrome では worker、WebKit ではページで、経路が違うので Chrome の結果は WebKit に当てはまらない。Playwright WebKit で通るかは未検証である。`E2E_BROWSER` を chrome 以外にすると、スクリプトは判定せずに失敗する。

録画中の途中シークでは、ページ遷移の前に時計を固定し、録画開始との差を 13 秒にする。起動が遅れて時間軸が伸びると、目印のフレームに当たる整数 px が見つからないことがあるためである。固定した時計は同じ context の後続ページにも残るので、この判定だけ専用の BrowserContext で行う。録画済み時間も同じ固定時刻との差で検査する。実 Chrome 158 では右端が 13.00 秒になり、先頭 2 つの目印を整数 px で選べた。

確認する項目:

- `playbackUrl` が空のとき TS を要求せず、空状態を出す。recordings SSE で `playbackUrl` が届くと再生開始操作を出し、押すまで TS を要求しない
- `playbackUrl` を直接読み、録画中の時間軸と seek を実メディアで測る。途中シークは目印のフレームの秒に着地して表示も目印になり、末尾への操作は見えている範囲の末尾に収まる
- ファイルが伸びる間は追従する。見えている長さ（全体の 45%、約 10 秒）の末尾付近で待ち、ファイルを全長にすると seekable が伸び、最初の長さを越えて再生が進む。伸びた先の目印も期待の時刻で表示する。末尾に着いたかは、見えている長さの 1.5 秒手前までで判定する。再生は見えている長さの 0.9〜1.5 秒手前で止まった（実測。原因は未調査）
- ingest commit の前後で同じ URL を維持する。player を作り直さず（`loadstart` が増えない）、位置が戻らず、別の URL を要求せず、follow が外れて終端で `ended` になる
- 世代 URL が 410 になり API が一時的に空を返す場合、新世代の URL を取得して、停止直前の位置（±1 秒）から、操作なしで再生が進む。録画詳細と、ライブ画面の「最初から」の 2 経路で測る
- 編集モードの境界操作は、フレームの番号を焼いた原本 TS（下記）で、取り込み済み（follow なし）と取り込み中（follow あり）の両方を測る。境界を選ぶと止まって境界のフレームが映り、「境界の直後」の説明が出る。区間の終端の境界で ±1 フレームすると隣のフレームが映る（開始境界では測らない。1 フレームの区間の開始を進めると区間が消えて選択が移る）。長押し 1.5 秒で 5〜8 フレーム動き、離した後に最後の境界のフレームへ着地し、元に戻す 1 回で押す前の境界へ戻る。「境界まで」は境界のフレームで止まる。「境界から」は `play()` を呼んだ瞬間の `currentTime` が選んだフレームの中にあり、約 3 秒で止まる。400×800 の帯では、再生ボタン・時刻・3 つのモードボタン・速度ボタンが映像の枠内に収まり、重ならない
- I キー: 止めたまま目印でなく番号のフレームへシークして I を押すと、保存される CM の終わりがそのフレームの ms になる（再生時刻だけを 1 フレーム前にずらしても変わらない）。再生中は、映像の通知の後の task で I を送り、同じ task で読んだ表示中のフレームの番号の ms と、選択中の境界の表示が 6 回とも一致する
- 合成のインターレースの原本 TS を取り込み済みで読み、止めたままシークして I を押すと、保存される CM の終わりがシーク先の 0.5 秒以内になる。映像が止まる状態でも、遠い境界を保存しない判定である

```sh
cd web
pnpm build
pnpm preview --port 4173 --strictPort &
E2E_URL=http://localhost:4173 node e2e/run.mjs recording-playback-timeline
```

#### 連番の原本 TS

編集モードの判定は、映像の各フレームに番号を焼いたプログレッシブの原本 TS で行う。この fixture では、再生中も止めたままのシークでも、表示の番号と player が報告する時刻が 1 フレーム以内で一致する。

fixture は ffmpeg が作る MPEG-2 と、0.7 秒先行する AAC 音声である。番号（12 bit）は上端の 20 px の箱の白黒で焼く。ページ側が `drawImage` で箱の中心を読んで番号に戻すので、目印の 9 フレーム以外でも、いま見えているフレームを判定できる。実 Chrome 158 で次を測った。MediaSource を worker に置いても main に置いても同じで、取り込み済みと取り込み中の両方である。

| 測ったこと | 結果 |
|---|---|
| 再生 2.5 秒の `requestVideoFrameCallback` | 75 回。`mediaTime` から求めた番号と、同じ callback で読んだ表示の番号の差は 0 |
| 再生中の `currentTime` と `mediaTime` の差 | 1 フレーム以内 |
| 止めたままのシーク（9 か所） | 表示の番号がシーク先と一致。`mediaTime` も一致 |

実装を壊して落ちることを確かめたのは次の 5 つである。境界を動かす関数からシークを外すと、±1 フレームと長押しの着地が、取り込み済みと取り込み中の両方で落ちる（4 件）。「境界まで」の再シークを外すと、2 件が落ちる。I キーが表示中のフレームを見ず、再生位置だけで境界を作る形にすると、止めたままと再生中の判定が落ちる（4 件）。`mediaTime` と `currentTime` の乖離の判定を外すと、インターレースの I キーの判定が落ちる。再生中だったかを error の前に観測せず、作り直された video の `paused` から読む形にすると、世代切替の再開の 2 件が落ちる。

#### 未解決: 合成のインターレース fixture で映像が止まる

ffmpeg で作った合成のインターレース fixture では映像が数フレームで止まるが、実録画 1 本では止まらなかった。放送録画一般の性質としては確かめておらず、原因も未確認である。

目印入りの fixture（インターレース、GOP 15、B 2 枚、音声あり）を、アプリと同じ `zeroAtFirstVideo` で読むと、実 Chrome 158 では次になる。

- 再生しても `totalVideoFrames` が 17 で止まり、`requestVideoFrameCallback` は 11 回で止まる。`currentTime` と音声は進む。画素も動かない
- 止めたままのシークは、目印 9 つのうち冒頭の 12 秒までの 5 つで古い絵を出す。`mediaTime` は 11.9453 のまま変わらない。連番では、表示は 332 番で `mediaTime` は 358 番だった。12 秒を超えた 4 つは表示も `mediaTime` も正しい
- 取り込み中（`follow` あり）は、止めたままのシークが正しい。再生は同じく止まる。このとき buffered は冒頭だけで、シーク先から変換し直しているように見えるが、未確認である
- MediaSource を worker に置いても main に置いても同じで、取り込み済みと取り込み中の差は上の通り。`zeroAtFirstVideo` を外す（0.7 秒ずれる）、映像だけにする、プログレッシブにする、のどれでも止まらない。`openGopRecovery`・`splitFieldSamples`・`pictureWorkers`・`oversample` を替えても止まる
- main の MediaSource に渡る fMP4 を保存して ffprobe で見ると、止まるときだけ 15 番目の映像標本（2 つ目の GOP の I 画面）で DTS が逆行していた（0.4004 秒の次が 0.3837 秒）。プログレッシブでは同じ標本の DTS が重なるだけで、止まらない。止まる機構は未確認である

インターレースの実録画 1 本（1440×1080、MPEG-2 と AAC。音声が映像より 0.36 秒先に始まる）では、止まらなかった。vendored player を 20 秒連続で再生し、5 秒ごとに `getVideoPlaybackQuality()` と `requestVideoFrameCallback` を数えた。

| 条件 | 20 秒後の結果 |
|---|---|
| `zeroAtFirstVideo: true`、MediaSource は既定 | `totalVideoFrames` 603、dropped 4、`requestVideoFrameCallback` 595 回。`mediaTime` は `currentTime` に追従（19.953 / 19.97） |
| 同じ設定で MediaSource を main に置く | 同じ値 |
| `zeroAtFirstVideo: false` | `totalVideoFrames` 592 |

合成 fixture と実録画の差（GOP の長さ、B フレームの数、音声の先行量が 0.7 秒と 0.36 秒）のどれが効くかは未調査である。録画の編集は止まった映像に対して境界を作るので、放送録画で止まる録画があるかは、録画ごとに確かめる必要がある。アプリは、`mediaTime` が `currentTime` から 0.5 秒を超えて離れたら捨てる（`useDisplayedFrameSeconds`）。この判定は、上の止めたままの I キーの判定が測る。取り込み済みのインターレースの録画は、診断として 2 秒の再生で進んだフレーム数をログに出す（判定には使わない）。

#### 未解決: シークの最中に次のシークが来ると seeking のまま止まる

前のシークのバッファが捨てられる前に次のシークが来ると、再生はシーク中のまま進まなくなる。player が次のシーク先をバッファの中と見て、読み直しを頼まないためである。

player は、シーク先が `video.buffered` の中なら MSE に任せ、外なら worker に読み直しを頼む。worker は読み直しの前にバッファを全部捨てる。捨てた後には次のシーク先のデータが無く、video は `seeking` のまま止まる。

CI（Linux の実 Chrome 158）では、追従中に末尾へシークした直後に 2 秒手前へシークすると、7 回中 1 回この状態になった。`readyState` は 1 で、ファイルが伸びた後の 30 秒も止まったままだった。手元の実 Chrome では、2 回のシークの間隔を 0〜100 ms にして 135 回試しても起きなかった。1 回目のシークの `seeking` のリスナーの中で 2 回目のシークを入れると、1 回目の試行で起きた。シーク前のバッファは 1.35〜8.94 秒、2 回目のシーク先は 7.81 秒だった。

判定は、末尾へのシークがバッファを捨て終えてから次のシークをする。利用者がシークバーを続けて動かしたときに起きるかは未検証である。

### LivePlayer の 503 文言・離脱ヒント（`live-player-modes.mjs`）

ライブの離脱ヒントと、ライブの 503 文言を、短い実メディアを再生する実ブラウザで測る。mirakc と実録画は要らない。

`/api/**` と HLS は `page.route` で差し替える。fixture は ffmpeg が作った 20 秒の HLS で、Chromium の hls.js が再生する。jsdom には `navigator.sendBeacon` が無く fetch に落ちるため、離脱ヒントの実送信は実ブラウザでしか測れない。

- `visibilityState` を `visible` にした `visibilitychange` は、leave を 1 件も増やさない。hidden の判定を外す変異（visible でも送る）を落とす
- `visibilityState` を `hidden` にした `visibilitychange` と `pagehide` は、ライブの `/live/leave` へ POST を 1 件ずつ送る
- playlist の 503 は、ライブがチューナー不足の見出し・本文・案内を表示する

```sh
E2E_URL=http://localhost:4173 node e2e/run.mjs live-player-modes
E2E_VALIDATE_FIXTURES_ONLY=1 node e2e/run.mjs live-player-modes
```

`E2E_VALIDATE_FIXTURES_ONLY=1` は局と番組の fixture を Zod 契約で検査するだけでブラウザを起動しない。CI の `browser-e2e` ジョブが実ブラウザ判定を回す。

### 録画 HLS の再起動境界（`recording-segmented-vod.mjs`）

録画再生は、録画時刻上の固定長セグメントを合成 playlist で配り、位置が離れたら ffmpeg を 1 つ前の格子点から起動し直す方式である。この方式の合否は jsdom では測れない。止まらずに再生できるか、継ぎ目で音が切れないかを実ブラウザで判定する。アプリの実装より先に判定手段を置いている。

アプリは playlist を格子から先に合成するので、ffmpeg をどこで再起動したかを知らない。そのため再起動境界に `#EXT-X-DISCONTINUITY` を付けられない。内蔵フィクスチャも付けない。

フィクスチャの HLS は、製品の `buildSegmentTransformArgs`（`internal/streamer/segment_transform.go`）が組む引数で作る。ffmpeg を起動するのは Go のテストで、`recording-segmented-fixture.mjs` が `go test` で呼び、出力を playlist でつなぐ。環境変数 `ROKUBAN_SEGMENTED_PLAYBACK_FIXTURE_DIR` が無いとき、そのテストは何も書き出さない。

JS で ffmpeg の HLS の引数を組むのをやめたのは、製品の引数と時間軸の扱いが食い違ったまま判定が通るためである。実際に、製品には無い 2 つのずれが正例に入っていた。素材の最初のフレームが複製され、本物のフレームが 1 枠後ろに見えたこと。第 1 run だけ時間軸が 21.3 ms ずれて、境界に 12 ms の重なりができたことである。

素材の `source.ts` は 60 秒の合成 TS で、映像は 29.97 fps（30000/1001）にしてある。実際の録画と同じく、2 秒の格子にフレームが割り切れない（59.94 フレーム）条件を入れるためである。映像にフレーム番号を 11 bit の箱で焼き、音声は左 440 Hz・右 880 Hz の 2ch AAC とする。セグメントは 2 秒で、標準・主・副の 3 rendition を持つ。製品の出力は TS セグメントである。`E2E_FMP4=1` のときだけ、比較用の fMP4 も作る。

時間軸の起点は、素材の最初の映像 PTS（`OriginPTS`）である。Go のテストが `ffprobe` で読み、`SegmentTransformInput` に渡す。この素材は AAC の priming のため映像が音声より 21.3 ms 遅れて始まる（音声 1.400 秒、映像 1.4213 秒）。製品の引数は `trim` と `-output_ts_offset` で映像を起点に揃えるので、先頭フレームの複製が起きない。

playlist は JS が合成する。`EXTINF` は格子の長さ（最後だけ残り）、`#EXT-X-PROGRAM-DATE-TIME` は格子の位置から付ける。`master.m3u8` の BANDWIDTH は 20 Mbps に固定する。先読みの範囲は hls.js の設定 `maxBufferLength`（秒）・`maxBufferSize`（バイト）と BANDWIDTH で決まる。

ffmpeg が書く master の BANDWIDTH は約 1.87 Mbps である。この値だと、先読みの計算値（60 MB × 8 / 1.87 Mbps ≒ 257 秒）が 60 秒の録画を超え、遠距離シークがバッファの内側になりうる。1.8 Mbps では 60 秒がすべて先に要求された観測がある。

- `direct` は `startNumber = 0` の run 1 本で通して作る
- `restarted` は、その run の番号 0〜5 のセグメントと、`startNumber = 5` で起動し直した run の番号 6 以降をつなぐ。境界は 12 秒の格子点である。製品は要求の 1 つ前の番号から変換を始めるので、要求 6 の変換が `startNumber = 5` になる形に合わせてある
- `off-grid`（負例）は、`restarted` の引数から seek・`trim`・`-output_ts_offset` の位置を、格子点ではない 11 秒へ書き換える
- `no-offset`（負例）は、`restarted` の引数から `-output_ts_offset` を外す
- `audio-gap`（負例）は、`restarted` の標準音声のフィルタに、再起動直後（run の 2 秒後）の AAC 1 フレーム分（1024 samples、約 21 ms）の無音を足す
- 映像セグメントの遅延（負例）は、境界の映像セグメントの応答を、再生位置が境界の手前に来るまで保留して作る。`stall` と呼ぶ
- `restarted-k16` は診断用で、既定では回さない（`E2E_CASES=ts/restarted-k16`）。`startNumber = 16`（境界 34 秒）で起動し直す。最初のフレームと T のずれが 1 フレームに近い位置である

#### 時間軸の起点と再起動のずれ

hls.js 1.7.3 と WebKit は、音声の無い映像 variant で、時間軸の 0 を最初の映像フレームに置いた。これは観測であって約束ではない。

hls.js は、各トラックの先頭の DTS の最小を起点にする（`node_modules/hls.js/src/remux/mp4-remuxer.ts` の `generateIS`）。このフィクスチャの映像 variant は音声を持たないので、`mediaTime` はフレーム番号 k に対して k × 1001/30000 秒になった。ほかのバージョンやブラウザでは未検証である。

29.97 fps では、再起動の位置によって、最初のフレームが T から 0〜1 フレーム後ろにずれる。`-force_key_frames` の expr の `t` はエンコーダに届いた最初のフレームから数えるので、以前の `setpts=PTS-STARTPTS` ではキーフレームの格子がそのずれに引きずられた。エンコーダの既定の time base（frame rate の逆数）への丸めも、起動位置で向きが変わった。そのため、番号 16 の再起動では境界の 1019 が描かれず、`media-grid` が −32.0 ms になって判定を通らなかった。

製品の引数は、最初のフレームだけを T に置き、残りは元の PTS から T を引く。エンコーダの time base は 90 kHz、`-fps_mode:v passthrough` にした。Chrome 155 / hls.js 1.7.3 では、どちらの再起動でも境界のフレームは欠けなかった。`restarted`（番号 5）は 359〜361、`restarted-k16`（番号 16）は 1018〜1020 が続けて描かれた。境界の後の `media-grid` はどちらも 0.0 ms だった。WebKit では測り直していない。

#### 判定

判定は 6 つある。

- 再生が止まらない。再生中に `currentTime` が 500 ms 以上進まない回数を数える。シーク後に時刻が進むまでは数えない
- 境界の ±0.5 秒で、焼いたフレーム番号が `mediaTime` と、`mediaTime` が `currentTime` と、それぞれ ±1 フレームで一致する。不一致は 1 枚でも落とす
- 内容が壁時計に対して飛ばず、戻らず、止まらない。連続する frame callback の間で、フレーム番号の進みが表示時刻の差 × 29.97 + 3 を超えない。callback の間隔が 250 ms を超えない。境界の ±0.5 秒に 20 枚以上が描かれる。`currentTime` ごと内容が飛ぶブラウザでは、marker・`mediaTime`・`currentTime` が一致したままになるので、この判定でしか見えない
- 境界の ±0.8 秒で、AudioWorklet が 128 サンプル（48 kHz なら約 2.7 ms）ごとの左右 RMS を全サンプルについて求め、無音が 2 回続かない。標準音声の周波数が 440 Hz / 880 Hz のままである
- 主・副・標準の切替で、WebAudio の左右周波数が変わる
- 遠距離シークで、seeked の位置がシーク先 ±1 フレームである。seeked 後の一時停止中に `drawImage(video)` でフレーム番号を最大 2 秒間、50 ms ごとに読み直す。シーク先 ±1 フレームでなければ最後の marker と読み直し回数を出して落とす。再生後、シーク先 ±0.5 秒の rVFC `mediaTime` が 3 枚目までに現れ、再生時刻が進むことも確かめる。シーク先のセグメントをシーク前に要求していない（サーバーの要求ログで見る）。フレームが 1 枚も描かれない失敗には、callback 数・読み飛ばし数・`frameError`・最初と末尾の 3 枚の値を付ける。

HTML Standard は一時停止中の video が current playback position のフレームを表すと定めている。Canvas の `drawImage(video)` も呼び出し時点のフレームを使う。

CI の ts/direct では、9s の seeked 直後、一時停止・非 seeking・readyState 2 の状態で marker=0（黒）を読んだ測定がある。そのため seeked 直後の一度だけで内容を判定せず、一時停止中にシーク先の内容を読み直す。

再生後の seek-frame 判定では、シーク先 ±0.5 秒の rVFC `mediaTime` が 3 枚目までに現れることと、再生時刻が進むことを見る。rVFC の draft は callback と映像提示の同期を best effort としているため、callback ごとの marker と `mediaTime` の組はシーク先の映像内容判定には使わない。内容は一時停止中の `drawImage(video)` で判定する。

根拠: [HTML Standard: video element](https://html.spec.whatwg.org/multipage/media.html#the-video-element)、[Canvas: drawing images](https://html.spec.whatwg.org/multipage/canvas.html#drawing-images)、[requestVideoFrameCallback draft](https://wicg.github.io/video-rvfc/)。

hls.js が non-fatal で報告する次の 4 つは、内容の欠けか停止の現れとして失敗にする。`bufferSeekOverHole`・`bufferNudgeOnStall`・`bufferStalledError`・`bufferAppendNoProgress` である。

負例は、期待する名前の失敗で落ちたときだけ「期待どおり」とする。名前は `[timecode]`・`[content-jump]`・`[frame-freeze]`・`[seek-frame]`・`[seek-buffered]`・`[audio-gap]`・`[stall]`・`[hls-gap]` のように、各失敗の先頭に付く。待ちが尽きて例外になったものは `[progress]` であり、検出とは数えない。期待する名前は次のとおりである。

- `off-grid` は `[timecode]`・`[content-jump]`・`[frame-freeze]` のどれか
- `no-offset` は `[seek-frame]`・`[content-jump]`・`[frame-freeze]` のどれか
- `audio-gap` は `[audio-gap]`
- `stall` は `[stall]`
- `event/shrink` は `[playlist-shrink]`
- `event/extinf-change` は `[playlist-mutated]`

負例は期待する名前が出た時点で待ちを打ち切るので、その後の `[progress]` は出ない。判定は変わらない。

`no-offset` は、Chrome の hls.js では境界を通して再生するだけでは検出できなかった。境界の ±0.5 秒は判定を通り、遠距離シークの後で着地が 48.6 秒になって `[seek-frame]` になり、`bufferAppendNoProgress` が出て再生が進まなかった（`[progress]`）。原因は調べていない。ほかの条件での挙動は未検証である。

再生経路は、アプリと同じ `Hls.isSupported()` の判定を使う。対応時は hls.js で再生し、非対応ならテストを失敗させる。実行ごとに経路を出力する。hls.js の設定もアプリと同じである。

```sh
cd web
node e2e/recording-segmented-fixture.mjs      # フィクスチャだけ作る（Go の TestWriteSegmentedPlaybackFixture を呼ぶ）
node e2e/run.mjs recording-segmented-vod       # E2E_BROWSER=chrome（既定）
E2E_DUMP_FRAMES=1 E2E_CASES=ts/restarted node e2e/run.mjs recording-segmented-vod   # 境界のフレームを出す
E2E_CASES=ts/no-offset node e2e/run.mjs recording-segmented-vod
```

`E2E_CASES` はカンマ区切りのケース名で、一致するケースだけを回す。一致が 0 件なら失敗にする。診断用のケースは、名前を書いたときだけ回る。

fMP4 の比較では、製品の変換引数からコンテナと出力ファイル名だけを替える。再起動境界に `DISCONTINUITY` は付けず、`EXT-X-MAP` も切り替えない。全区間に連続版の init を使い、TS と同じ判定を回す。

```sh
E2E_FMP4=1 node e2e/run.mjs recording-segmented-vod  # TS と fMP4 の両方
E2E_FMP4=1 E2E_CASES=fmp4/direct,fmp4/restarted node e2e/run.mjs recording-segmented-vod
```

`E2E_FIXTURE_DIR` で生成先を変えられる。同時に実行するときは、実行ごとに別のディレクトリを渡す。同じ場所では生成中のファイルを消し合う。

fMP4 の `tfdt` は、既定ではその run の先頭を 0 にし、`-output_ts_offset` を含まない。12 秒の境界に置く再起動の run の fragment が 2.01 秒の時刻を持ち、Chrome では境界のフレームが 15 枚になって音声も途切れた。比較用の fMP4 には `-hls_segment_options movflags=+frag_discont` を付け、元の時刻を `tfdt` に書かせる。付けると連続版と再起動版の `tfdt` が一致した（境界の fragment はどちらも 1209000）。

Chrome 155.0.8059.85 / hls.js 1.7.3 / ffmpeg 9.0.2 では、fMP4 の連続版・再起動版と負例 4 つが TS と同じく期待どおりになった。Safari 27.0.1 では、fMP4 の連続版・再起動版の映像の判定が通った。音声は WebAudio で測れなかった（下記）。

#### 録画中の EVENT playlist

録画中の playlist は、載せた行を後から変えずに伸び、commit の後に同じ URL のまま最後の短いセグメントと ENDLIST が付く。内蔵のフィクスチャでこの形を再現し、伸びている間に上の 6 つの判定を回してから、終端まで再生する。

内蔵の `event/growing` は、`ts/restarted` のセグメントから伸びる playlist を作る。

- 最初は境界の手前へシークできる行数を載せ、`E2E_EVENT_GROW_INTERVAL_MS`（既定は 1 秒）ごとに 1 行足す
- 遠距離シークの行き先を選ぶ前に、行き先の候補とその後ろ 2 行までを判定の側から一度に載せる。行が増えるのを実時間で待たない
- 遠距離シークの判定が済んでから、最後の行の EXTINF を 1 秒にし、`#EXT-X-ENDLIST` を付ける。最後の TS も 1 秒に切り詰め、EXTINF と長さをそろえる。それまでに載せるのは `E2E_EVENT_SEGMENT_COUNT`（既定 30）から 1 を引いた行数までである
- 行数の上限はフィクスチャの 30 本である。足りなければ起動時に必要な行数を出して止まる

既定の間隔を 1 秒にしてよい理由: 判定が見ている性質（行が変わらないこと、ENDLIST、総尺、ended）は行が増える速さに依らない。伸びている最中は `[event-growth]` で確かめる。アプリと同じ `new Hls({ startPosition })` で、`liveMaxLatencyDuration` は設定していない（`web/src/components/live-player.tsx` の `new Hls(` で確認）。

判定は次の順に進む。

1. 再生位置が進み、同じ media playlist をプレーヤーが 2 回以上要求し、ENDLIST の前に行が増えたことを待つ。待たずに判定すると、取得が始まる前に「止まらない」「行が変わらない」が通ってしまう
2. プレーヤーが要求した playlist の応答だけを記録し、判定のための要求は足さない。前回の応答の各行の URI・EXTINF・PROGRAM-DATE-TIME が、次の応答の同じ位置にあることを確かめる。行が減れば `[playlist-shrink]`、既出の行が変われば `[playlist-mutated]` にする
3. 上の 6 つの判定を、ENDLIST が配られる前に終える。先に配られたか、最初の応答にすでに付いていたら `[event-growth]` にする
4. 遠距離シークの行き先は、先読みの外で、まだ要求しておらず、後ろに 2 行が載っているセグメントの先頭から選ぶ
5. ENDLIST を含む応答をプレーヤーが取った後、`video.duration` がその playlist の総尺に届くのを待つ。終端の 3 セグメント手前へシークし、再生が着地から終端までの大半（3 セグメント - 1 秒）進んで `video.ended` になることを確かめる。外れたら `[ended]` にする

負例は 2 つある。`event/shrink` は、240 行の playlist を commit の応答で 182 行に縮める。commit の後に載せ済みの行が縮んだ実録画の不具合を再現する。`event/extinf-change` は、commit の応答で先頭の行の EXTINF を変える。どちらも通常の判定と同じ手順で回し、期待する名前が 1 つでも出れば期待どおりとする。

Chrome 159.0.8154.58 / macOS の手元で、`recording-segmented-vod` を 3 回続けて回し、3 回とも期待どおりだった。`event/growing` は 1 回 18.2〜18.3 秒だった。負例の `event/shrink`・`event/extinf-change` は期待した名前で落ち、1 回 8.2〜8.4 秒だった。

```sh
E2E_BROWSER=chrome E2E_CASES=event/growing,event/shrink,event/extinf-change node e2e/run.mjs recording-segmented-vod
```

#### アプリの URL に向ける

録画の master を持つ URL に向けると、正例の判定だけをその URL に回す。負例は内蔵フィクスチャでしか作れない。

URL は `E2E_MASTER_URL` で渡す。

録画中の master を渡すと、「録画中の EVENT playlist」と同じ手順で、伸びている間から ENDLIST の後まで判定を回す。最初に取った media playlist に ENDLIST があれば、完成した録画として今までどおり判定する。`E2E_EVENT_ENDLIST_TIMEOUT_MS`（既定 90 秒）は、シーク先が載るまでと ENDLIST が付くまでの待ちの上限である。

録画中の URL は、録画開始から 1 分以上経ったものに向ける。遠距離シークの行き先（先読みの外で、後ろに 2 行）がすでに載っているためである。録画終了の 2 分以上前に始める。6 つの判定を ENDLIST の前に終えるためで、先に付くと `[event-growth]` になる。

```sh
E2E_MASTER_URL=http://localhost:40773/<録画の master.m3u8> \
E2E_BROWSER=chrome E2E_SEGMENT_SECONDS=2 E2E_BOUNDARY_SECONDS=12 E2E_FAR_SEEK_SECONDS=52 \
E2E_EVENT_ENDLIST_TIMEOUT_MS=180000 node e2e/run.mjs recording-segmented-vod
```

- `E2E_SEGMENT_SECONDS` はセグメント長で、既定は 2 である。判定を始める位置を決める
- `E2E_BOUNDARY_SECONDS` は、古い実行のセグメントから新しい実行のセグメントへ切り替わる秒で、既定は 12 である。ffmpeg を起動し直した位置（内蔵では 10 秒）ではない
- `E2E_FAR_SEEK_SECONDS` は遠距離シークの秒で、既定は 52 である。完成した録画では、アプリの master の BANDWIDTH から先読みの目安を `maxBufferSize × 8 / BANDWIDTH` 秒（`maxBufferLength` が大きければそちら）と見積もり、その外を選ぶ。録画中の録画では、この秒と先読みの端の遅い方を下限にして、playlist に載っていて未要求のセグメントを選ぶ。完成した録画で先読みの内側を選ぶと `[seek-buffered]` で分かる
- ハーネスのページとメディアは同一オリジンでなければならない。オリジンが違うと、hls.js の XHR が CORS で止まり、`createMediaElementSource` が無音になる。そのためローカルのサーバーが、`E2E_MASTER_URL` のオリジンへ同じパスで中継する

アプリの実装の受け入れでは、フィクスチャが作る `source.ts` を録画として登録し、その録画の master を `E2E_MASTER_URL` に渡す。`source.ts` は `<os.tmpdir()>/rokuban-e2e-recording-segmented-v3/generated/source.ts` にある。境界の秒は、アプリが新しい ffmpeg の出力へ切り替わる位置に合わせる。

#### ブラウザごとの違い

Chrome と Playwright WebKit は、どちらも `Hls.isSupported()` が真なら hls.js で再生する。WebKit は hls.js 経路の診断用で、Safari / iPhone は確認対象にしない。ブラウザごとの測定差は、この E2E を hls.js 経路で実行してから記録する。


### S3 の署名付き URL への 302（`s3-302.mjs`）

rokuban が S3 の署名付き URL へ 302 で飛ばした動画を、実 Chrome と Playwright WebKit で測る。測るのは Range 要求の宛先・署名の期限切れ・字幕・シークと再開位置である。

fixture が再現するのは配信の条件である。ローカルの RustFS に 90 秒の H.264 MP4 と WebVTT を置き、fixture のリダイレクターが署名付き URL へ 302 を返す。S3 宛ての要求は別 port のプロキシが RustFS へ転送し、要求先・Range・status を記録する。

プロキシは動画の応答を、動画のビットレートの 3 倍の速度に絞る。絞らないとブラウザが fixture をまるごと先読みし、シークがキャッシュから返って Range 要求が出ない可能性がある。シークの直前に `video.buffered` がシーク先を含んでいれば、測定の前提が崩れた旨の失敗にする。

判定用ページは再開位置をブラウザ内に保存し、302 の後に読み込んだ動画で再生位置を復元する。製品のプレイヤーも `recording-player.tsx` の `onLoadedMetadata` で `currentTime` に代入して位置を戻すので、ブラウザから見た経路は同じである。プレイヤーの戻し方を変えたら、このページも見直す。これはブラウザの動作の測定で、製品 API の保存契約は対象外である。

正例 bucket には `http://127.0.0.1:4174` を許可する `PutBucketCors` を設定し、字幕の負例 bucket には設定しない。プロキシは Origin を変えずに転送する。S3 が bucket の設定に従って応答し、ブラウザはその応答（`Access-Control-Allow-Origin` など）で読み込みの可否を決める。`E2E_S3_DISABLE_CORS=1` は正例 bucket の CORS 設定を省き、通常の再生判定が失敗することを確かめる。

必要なものは Node の固定版、Go、ffmpeg、Docker である。RustFS は CI の `browser-s3-302` と同じ公式イメージで起動する。ダイジェストの権威は `.github/workflows/ci.yml` にある。

```sh
RUSTFS_IMAGE="$(sed -n 's/^  RUSTFS_IMAGE: &rustfs_image //p' .github/workflows/ci.yml)"
test -n "$RUSTFS_IMAGE"
docker run --rm --name rokuban-s3-302-rustfs \
  --publish 9000:9000 \
  --env RUSTFS_ACCESS_KEY=rokuban \
  --env RUSTFS_SECRET_KEY=rokuban-test-secret \
  --env RUSTFS_VOLUMES=/data \
  "$RUSTFS_IMAGE" /data
```

別のターミナルから `web/` で実行する。

```sh
node e2e/run.mjs s3-302                                # 実 Chrome
E2E_BROWSER=webkit node e2e/run.mjs s3-302            # Playwright WebKit 診断
E2E_S3_DISABLE_CORS=1 node e2e/run.mjs s3-302          # 正例 bucket の CORS を外す負例
E2E_S3_VIDEO_TTL_SECONDS=2 node e2e/run.mjs s3-302     # 動画の署名の期限を 2 秒にする負例
```

負例の 2 つは、どちらも非 0 で終わる。落ちる判定は次のとおりである。

- `E2E_S3_DISABLE_CORS=1`（正例 bucket の CORS を外す）: 正例 bucket の 2xx 応答に `Access-Control-Allow-Origin` が無い。`bucket CORS for ...` が指摘する。動画が読めないので metadata の待ちも時間切れになり、その例外は CORS の判定の後に出る。字幕の cue の判定には届かない。
- `E2E_S3_VIDEO_TTL_SECONDS=2`（動画の署名の期限を短くする）: 通常の署名 URL でのシークの判定（`normal signed URL seek did not complete`）で落ちる。

字幕の負例（CORS を掛けない `BAD_BUCKET`）は、この bucket に CORS を掛けると落ちる。落ちる判定は `subtitle track unexpectedly loaded without bucket CORS` と `the negative bucket has CORS` の 2 つである。

期限切れの判定は結果の記録で、良し悪しは決めない。結果は 3 つに分けて出力する。元の URL へ戻れば `refreshed-at-origin`、403 を受けて video が error を出せば `media-error`、403 を受けても error が無ければ `403-without-error` である。期限後の Range 要求・S3 の最終の応答・error かシークの完了のどれかが観測できないときは、失敗にする。3 つのどれにも当たらないときも失敗にする。

CI の `browser-s3-302` は実 Chrome で回す。Playwright WebKit はローカル診断用である。

### S3 の中継（`s3-proxy.mjs`）

中継での再生、バッファ外へのシーク、停止後の再開を実ブラウザで確認する。

CI では RustFS の MP4 を `delivery: proxy` の streamer 経由で実 Chrome に再生させる。保存位置への移動と再生、一時停止の後の再開も確認し、シーク開始から `seeked` までの時間を出力する。各シーク前に位置がバッファ外であることを確かめ、streamer の新しい Range 要求も数える。Playwright WebKit でも、ローカル診断として同じ判定を回せる。

一時停止からの再開は 2 つの状態で見る。1 つ目はすぐ再開する場合で、一時停止中も応答は開いたまま止まり、再開で同じ応答を読み続ける。2 つ目は、ブラウザが一時停止中の応答を手放した後の再開である。手元の Chrome 159 では、640×360 の video（ビューポート 960×640 の 37.5%）を一時停止したまま置いたとき、進行中の Range 応答を打ち切った。打ち切りの後、streamer から RustFS までの接続も閉じた。

2 つ目の判定は固定の時間を待たない。streamer の進行中のメディア応答が 0 になり、一時停止時に開いていた S3 の GET が途中で閉じ、proxy の接続も 0 になったことを確かめてから再開する。再開後は次を見る。

- `bytes=N-`（N は 0 より大きい）の Range GET が streamer に届く。
- streamer から proxy への同じ開始位置の GET が、手放した後に開いた proxy 側の接続に乗る。RustFS は 206 を返し、Content-Range も同じ位置から始まる。
- 再生が、手放した時点のバッファの末尾より 1 秒先まで進む。手元に残ったデータの再生だけでは、ここまで進めない。

打ち切りまでの時間は Chrome が決め、手元の Chrome 159 では 15.0 秒だった。打ち切りから 166.3 秒後（一時停止から約 181 秒後）に再開するまでの間、Chrome の netlog にも CDP にも proxy にも接続や要求のイベントは無かった。それより長い一時停止は測っていない。打ち切りが 60 秒以内に来なければ、この状態を作れていないので判定を落とす。

同じ Chrome 159 で video を全面（960×640 のビューポート全体）に広げると、60 秒止めても応答は打ち切られなかった。応答は開いたまま止まり、再開で続きを読んだ。640×360 と全面の間の大きさは測っていない。判定のページが video を 640×360 に固定しているのは、2 つ目の状態を作るためである。

Playwright WebKit は一時停止中も応答を最後まで受け取り、手放さなかった。2 つ目の状態が起きないので、WebKit ではこの判定を飛ばし、その旨を出力する。

この判定が見ないものは次のとおりである。

- 長く止まった応答を、本番の nginx の期限や streamer の IdleTimeout が切るか（未検証）。フィクスチャには、止まった応答を切る期限が無い。
- 応答の途中で上流が切れた後の回復。手元で一度だけ測ったときは、Chrome が受信済みの末尾から Range GET をやり直し、再生が続いた。
- ブラウザから streamer への接続が新しいかどうか（確かめていない）。

必要なのは `s3-302.mjs` と同じ RustFS、PostgreSQL、ffmpeg、ブラウザの準備である。CI の `browser-s3-302` は S3 streamer conformance バイナリを用意し、`node e2e/run.mjs --needs s3` を実行する。ローカルではその CI のサービスを起動し、リポジトリのルートから次を実行する。

```sh
go build -tags s3conformance -o /tmp/rokuban-s3streamer-conformance ./internal/streamer/conformance
cd web
E2E_STREAMER_FIXTURE_BINARY=/tmp/rokuban-s3streamer-conformance node e2e/run.mjs s3-proxy
E2E_BROWSER=webkit E2E_STREAMER_FIXTURE_BINARY=/tmp/rokuban-s3streamer-conformance node e2e/run.mjs s3-proxy
```

CI は実 Chrome で回し、Playwright WebKit は `E2E_BROWSER=webkit` を付けたローカル診断用である。

### 暗号化した S3 の中継（`s3-crypt-proxy.mjs`）

転送が使う送信 API で暗号化した MP4 を RustFS に置き、streamer の中継を実 Chrome で再生する。

実行環境と fixture バイナリは S3 の中継と同じである。ローカルでは `web/` で次を実行する。

```sh
E2E_STREAMER_FIXTURE_BINARY=/tmp/rokuban-s3streamer-conformance node e2e/run.mjs s3-crypt-proxy
```

| 判定 | 観測するもの |
|---|---|
| 転送の再開 | 途中で止めた送信の offset が進み、完了前のキーは取得できない。その位置から再開して全長を確定する |
| 暗号化 | RustFS を直接読み、動画のキーに番組名や拡張子が出ないことを確認する。本文には crypt のヘッダがあり、平文の名前と動画から採ったバイト列が出ない |
| 中継と再生 | streamer の HEAD が平文サイズと Range 対応を直接返し、Chrome の動画が再生される |
| バッファ外へのシーク | Chrome が指定時刻へ移動して再生を続ける。streamer と RustFS の双方に新しい Range GET が届く |

### シークバーのプレビュー（`seek-tiles.mjs`）

動画の下のスクラブ帯でポインタを動かしたとき、その位置に対応するタイル画像が出ることを実ブラウザで見る。位置は「ポインタの x → 帯の中の割合 → 再生位置 → タイルの格子位置」で決まるが、**jsdom の `getBoundingClientRect()` は常に 0 を返すので、この経路は単体テストでは 1 歩も進まない**。`recording-player.test.tsx` が見るのは「タイルの問い合わせが始まること」「タッチでは始めないこと」だけで、位置の正しさはここが唯一の判定手段になる。

見るのは 9 点:

- ① ホバー位置に対応するタイルが出る。**列の折り返し（タイル 3 → 9）と行送り（タイル 10）を別々の位置で固定する** --- 3 だけだと列数を 10 から 5 にしても同じ答えになる（実測で確認済み）
- ② プレビューが帯の幅に収まり、帯そのものを覆わない
- ③ ポインタが帯から離れると消え、映像の上では出ない（両方向を見る）
- ④ タイルが 404 の録画ではプレビューが出ず、再生面（`src` と `duration`）は従来のまま
- ⑤ 帯をクリックすると、その位置でプレビューに出ていたタイルの時刻へ飛ぶ。**動画の配信は Range に応じる**（実物の streamer と同じ）。応じないと Chromium は動画を seekable にせず、クリックが 0 秒から動かない。比べるのは「見えていたタイルの background-position」と「飛んだ先の時刻のタイル」である
- ⑥ 帯が 1 枚ぶん（320px）より狭い画面（幅 340px）でも、プレビューが帯の幅に収まる
- ⑦ タッチ（`hasTouch` / `isMobile`）ではタップで飛ぶだけで、プレビューは出ない。タップが帯に届いたことを飛んだ先の時刻で確かめる（届かなければ「出ない」は空虚に通る）
- ⑧ 400px（light / dark）と 600px（light）で、プレビュー面積を映像の 16% 以下に抑え、ラベルを 14px 以上で表示して時刻・チャプター行から離す
- ⑨ 原本 120 秒、`keepRanges = [[0, 30000), [40000, 120000)]` の合成カット版（110 秒）を使う。cut 軸 25.5 秒は原本 25.5 秒のタイル #2、50.5 秒は原本 60.5 秒のタイル #6 を出す。ラベルは cut 軸の `0:25` / `0:50` を出す。クリック後の `video.currentTime` も cut 軸の 50.5 秒である。整数秒の境界は CSS ピクセルへの丸めで手前のタイルに入るため、各 10 秒格子の途中を指す。cut 版でもタイルを問い合わせ、404 ならプレビューを出さず再生面を保つ

判定用の動画は ffmpeg で作る（動画の長さが要る）。**VP8/WebM を使う** --- Playwright の Chromium は H.264 を持たない構成があり、コーデックの有無で落ちると「実装が誤っている」と区別できない。ffmpeg が無い環境ではこの判定だけを skip する。

**変異で落ちることを確認済み**: プレビューを `hidden` にする（①②③が落ちる）。`SEEK_TILES_COLUMNS` を 5 にする変異も、①の位置判定で落ちる。実測の文言は「タイル #9 の background-position が -1280px -180px（期待 -2880px 0px）」である。

ホバーの受け口を帯から外枠（映像を含む）へ広げる変異は③で落ちる。クリック先だけ 0.8 倍にずらす変異は⑤⑦で落ちる（「-960px 0px を見てクリックしたが 28.0s（タイル #2）へ飛んだ」）。狭い画面で縮めない変異は⑥で落ちる（「preview 32..352 / scrub 32..308」）。

ホバーの受け口を `onMouseMove` / `onMouseLeave` に戻す変異（修正前の実装）は⑦で落ちる。追加した cut 判定は、修正前の実装でタイル問い合わせが始まらず、25.5 秒・50.5 秒のプレビューも出ずに落ちた。

タイル位置への cut → 原本写像を外し、cut 秒をそのまま格子に使う変異では⑨が落ちる。実測は「cut 50.5s のタイル位置が -1600px 0px（原本 60.5s の期待 -1920px 0px）」で、表示した tile #5 と期待する tile #6 を区別する。これは合成動画でクライアントの写像を測る判定で、実録画のタイル生成と keep 区間の時刻軸が一致することは保証しない。

**Go 側と TS 側の定数が揃っていること自体は、ここでは測れない。** 同じ値を持つファイルが 2 つある。この判定のフィクスチャは手書きで、Go が作る格子を再現していない。揃っていることは両側の単体テストでリテラル固定する。

```sh
pnpm build && pnpm preview --port 4173 --strictPort &
E2E_URL=http://localhost:4173 node e2e/run.mjs seek-tiles
```

<details><summary>根拠</summary>

- Go 側のタイル定数: `internal/worker/seek_tiles.go`
- TS 側のタイル定数: `src/lib/seek-tiles.ts`
- Go 側のタイル数: `TestSeekTileCount`
- worker のシート引数: `TestSeekTilesWorker_ComposeSheetArgs`
- TS 側の格子: `seek-tiles.test.ts`

</details>

### チャプターの目盛りと自動スキップ（`chapters.mjs`）

録画の詳細で、CM の目盛りが帯の正しい位置に出ること・通常の再生で `cut` 区間の先頭に差し掛かると終端へ飛ぶこと・手動のシークで区間の中に入ったときは飛ばないこと・境界の「前後 3 秒」が境界の手前から始まることを実ブラウザで見る。**目盛りの位置は帯の実寸に対する割合で決まり（jsdom の `getBoundingClientRect()` は常に 0）、スキップは実再生の `currentTime` の推移でしか観測できない。** 判定はここが唯一の手段になる。

フィクスチャは ffmpeg で作った 120 秒の WebM に、`[30, 40)` の `cut` な CM と `[60, 70)` の `cut` でない OP を重ねる。**再生位置は localStorage に残る**ので、判定の前に `localStorage.clear()` する（前回の続きから始まると位置の判定が揺れる）。音声トラックが無くても Chromium の自動再生ポリシーは掛かるので、 `--autoplay-policy=no-user-gesture-required` を付けて起動する。

- ① 目盛りの数と左端の座標・幅が区間の割合と一致し、`data-cut` が区間の `cut` と一致する
- ② 区間の手前 2 秒（28 秒）から再生すると、39 秒未満から終端付近へのシークを伴って 40 秒へ達する
- ③ 区間の中へシークしてから再生しても追い出されない。**cut でない OP を通り抜けても飛ばない**（両方を見る）。再生が進んでいることも確かめる（空虚な成功を防ぐ）
- ④ 編集画面で境界を選ぶと、前後再生が 28 秒を経て 31 秒へ達する。境界そのものから始まる場合や、終端へ飛ぶ場合は NG にする
- ⑤ 2 倍速でも前後再生が境界の 3 秒後で止まる。⑤-b は「境界まで」（30 秒で止まる）と「境界から」（33 秒で止まる）も 2 倍速で見る。実時間のタイマーで止める実装なら、「境界まで」は 33 秒付近まで進む

⑪・⑫・⑲ は原本 TS の再生を測る。録画 API の `playbackUrl`（取り込み済み、encoded 無し）を、ffmpeg が作る MPEG-2 映像 + AAC 音声の 120 秒の TS で配り、`Mpeg2TsPlayer` が再生する。`Mpeg2TsPlayer` は MPEG-2 を H.264 へ変換するので、スクリプト全体を実 Chrome（`channel: 'chrome'`）で起動する。Playwright 同梱の Chromium は H.264 を再生できない。録画 HLS の画質（hd / sd）を替えて source を読み直す判定（⑬）は、原本 TS に画質の選択が無いので消した（欠番）。

位置への到達と停止は最大 30 秒待ち、未到達は理由付きで NG にする。編集中の再生速度は、再生位置が進んだ `timeupdate` の間の位置差と実時間差の比で判定する。

ローカルの Chromium では、再生開始を 500ms 遅らせると固定待ちの速度判定が位置 16.41 秒で落ち、位置待ちと比の測定では通った。通常 3 回と CPU 4 倍スロットリング 2 回で、比は 1.99996〜2.00033、測定区間は実時間 1.328 秒だった。

⑩・⑫ は、再生位置が停止位置まで進まないときに止める保険タイマーを見る。保険タイマーは実時間の `setTimeout` なので、この 2 つは時計を入れた専用の BrowserContext で回し、待ちを `clock.runFor` で仮想時間に置き換える。時計は Context 全体に掛かるので、⑤ などの速度比を測る Context には入れない。`clock.install()` はページを作る前に呼ぶ。`clock.fastForward` は期限の来た timer を 1 回しか発火させないので使わない。

⑩ は録画ファイル、⑫ は原本 TS の再生である。9 秒分の `runFor` は、どちらも実時間 8〜11 ms で返った（実 Chrome で 1 回）。

保険タイマーの発火・取り消し・停止状態の解除は、次の Vitest のテストが仮想時間で検出する。

- `recording-player.test.tsx`: 「前後再生中に再生が進まなくても、残り時間 + 2 秒後の保険タイマーで止める」「前後再生を押し直すと、前の保険タイマーを取り消して押し直しから測り直す」
- `live-player.test.tsx`: 「前後再生が進まなくても保険タイマーで止め、止めた後は停止位置で止めない」「世代の切替の読み込み待ちの間に保険タイマーが止めると、遅れた canplay で再生を再開しない」。録画 TS の LivePlayer を使う

**変異で落ちることを確認済み**: 目盛りの `left` を区間の終端にする変異は①（「実際 x=480.0 w=64.0 / 期待 x=416.0 w=64.0」）。飛び先を `currentTime` に代入しない変異は②で落ちた。文言は「再生中に 39 秒未満から終端付近への seeking が無い」だった。直前位置を常に 0 にする変異は③で落ちた。停止中・再生中のシークとも、追い出された位置は 40.0 秒だった。再生速度を 1.5 倍にする変異は比 1.5002 で NG になった。`stopIfReached` を呼ばず実時間タイマーだけで止める変異は、⑤と⑤-b の「境界から」が位置 37.00 秒で落ちた。

保険タイマーの遅延に足す 2 秒（`chapter-playback.ts` の `+ 2000`）を 1000 倍にする変異では、⑩ と ⑫ が「再開: 30 秒以内に 34 秒への到達を確認できない」で落ちた。`live-player.test.tsx` の 2 件も「`pause` が 1 回呼ばれるはずが 0 回」で落ちた。

LivePlayer の `onFinish` で再開の予定を消さない変異では、世代の切替の 1 件が「`play` が 1 回のはずが 2 回」で落ちた。⑫ は世代の切替を挟まないので、この変異を検出しない。

未解決: ④ は編集画面で行うため自動スキップの区間が空で、前後再生中のスキップ抑止を外す変異を検出しない。

```sh
pnpm build && pnpm preview --port 4173 --strictPort &
E2E_URL=http://localhost:4173 node e2e/run.mjs chapters
```

⑤-b の変異確認として、`timeupdate` の停止判定（`currentTime >= stopAt`）を外した。実時間の保険タイマーだけで止まる形になり、2 倍速の「境界から」が落ちる。Chrome は「⑤-b 2 倍速の「境界から」が 33 秒で止まっていない（位置 37.00 秒 paused=true）」、WebKit は同じ判定で位置 37.01 秒だった。⑤ の前後 3 秒も同時に落ちる。「境界まで」はこの変異では落ちない。保険タイマーの停止後にも境界変換のシークし直しが走り、位置が境界に戻るためである。したがって「境界まで」の 2 倍速は、停止判定そのものではなく停止位置を見ている。
