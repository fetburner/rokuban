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

### 録画の音声切替（`recording-audio.mjs`）

先読みがたまった録画で音声を選んだとき、先読みを聴き終えるのを待たずに、聞こえる音が替わることを見る。実 Chrome の WebAudio で測り、設定メニューの選択肢が押された瞬間から、左右とも選んだ音だけになるまでの時間を遅れとする。上限は 1 秒である。サーバーも DB も要らず、CI の browser-e2e で回る。

フィクスチャは 2 つで、どちらも ffmpeg で作る。主が 440Hz、副が 880Hz である。

- **音声 2 本**: 1 本目が主、2 本目が副
- **二重音声 1 本**: 1 本の AAC の中に主と副を入れる（`channel_configuration` は 0、SCE が 2 つ）。ffmpeg は二重音声を符号化できないので、モノラル 2 本を符号化し、スクリプトが 1 本にまとめる。先頭の約 1 秒はモノラルである

確認する項目:

- 先読みが 6 秒以上ある状態で 副 → 標準 → 主 → 副 と選ぶと、毎回 1 秒以内に替わる。最初の切替は先読みより長く聴き、前の音へ戻らないことを見る。音は 0.3 秒、映像は 1 秒を超えて途切れない
- 切替の間に TS の要求が増えない
- 続けて 5 回選ぶと、最後に選んだ音になる
- 一時停止中に選んでも再生は始まらず、再開から 1 秒以内に選んだ音だけになる（音声 2 本だけ）
- バッファの外へのシークと同じ task で選ぶと、シーク先で選んだ音になる（音声 2 本だけ）

```sh
E2E_URL=http://localhost:4173 node e2e/run.mjs recording-audio
```

Chromium 158 の headless では、遅れは音声 2 本で 0.28〜0.30 秒、二重音声で 0.29〜0.31 秒だった。先読みの後から替わる player（変更前の同梱版）に差し替えると、最初の切替に音声 2 本で 8.8 秒、二重音声で 8.9 秒かかり、両方の判定が落ちる。一時停止中とシークの直後の判定は、この差し替えでは落ちない。

### 放送 TS のインターレース解除（`ts-deinterlace.mjs`）

合成のインターレース TS を実 Chrome で再生し、解除した canvas を画素で判定する。jsdom には WebGL2 も、映像のフレームを知らせるコールバックも無く、解除の結果を測れないためである。

fixture は ffmpeg で作り、地上波と同じ 1440×1080・SAR 4:3（表示 16:9）・BT.709 にする。上半分は縦縞が横に流れる絵で、59.94p をフィールドに織り込んで 29.97i にする。下半分は止まった横の濃淡である。Chrome は SAR 4:3 の映像を、表示の幅ではなく符号化の幅でテクスチャにする。SAR を 1:1 にすると両者が同じ幅になり、判定は絵の横の縮みを見逃す。

確認する項目:

- ① 解除の canvas が、映像の上に映像と同じ矩形で出る
- ② 素の映像（canvas を隠した画面）に縞が出る。fixture が縞を作れていることの確認である
- ③ canvas が見えている画面の縞の量が、素の映像の 1/3 未満である。縞の量は、上半分の中央を写した輝度について、上下の行の平均との差を平均して測る
- ④ 下半分の濃淡の、列ごとの明るさが素の映像と揃う（差の平均が 4 未満）

この fixture でも映像は 16 フレームで止まり、判定は止まった絵で行う（上の「未解決: 合成のインターレース fixture で映像が止まる」）。実 Chrome 158 では次の値になった。

| 測ったこと | 結果 |
|---|---|
| 縞の量 | 素の映像 63.10、解除後 0.40 |
| ④ の差の平均 | 0.04 |
| shader が全行を今のフレームから写す変異 | ③ が 62.37 で落ちる |
| 列をテクスチャへ 1:1 で写す変異 | ④ が 31.72 で落ちる |

③ は、`requestVideoFrameCallback` の通知が飛んだときに直前に描いた絵を前のフレームに使う欠陥を、通知の届き方しだいでしか検出しない。fixture の縞は 1 フレームで 20 px 動き、周期が 40 px なので、偶数フレーム離れた絵はほぼ同じに見える。この絵を前のフレームに使うと、シェーダーは動きを 0 と見て前のフレームの行を編み込み、縞が素の映像のまま残る。奇数フレーム離れていれば動きを検出するので、縞は残らない。

手元の mac（実 Chrome 158）では通知がフレームごとに届き、この欠陥を入れても ③ は 0.40 で通る。CI の Linux では、映像が止まるまでに 3〜6 回しか描かず、最後の 2 回の描画の間隔（`presentedFrames` の差）は実行ごとに変わる。この欠陥を入れた実装を CI で 12 回実行すると、間隔が偶数の 4 回だけ ③ が 61.63〜61.86 で落ち、奇数の 8 回は 0.35 で通った（素の映像は 61.92）。`presentedFrames` の連続を確かめる今の実装は、CI で 28 回実行し、すべて 0.35 で通った。連続の確認は、`deinterlace.test.ts` の「presentedFrames が前回の +1 のときだけ履歴を使う」が検査する。確認を外すと、このテストが落ちる。

```sh
cd web
pnpm build
pnpm preview --port 4391 --strictPort &
E2E_URL=http://localhost:4391 node e2e/run.mjs ts-deinterlace
```


### 字幕と文字スーパー（`ts-captions.mjs`）

字幕と文字スーパーが実 Chrome で描かれることを、canvas の不透明な画素の数で判定する。録画はリポジトリに置かないので、CI では回さない。字幕のある実録画を渡して、手で実行する。

判定は次の通り。

- 完了した録画・録画中の録画・ライブのそれぞれで、字幕を入にすると 60 秒の間に字幕の canvas の不透明な画素が 0 より多くなる。切にすると、60 秒の間 0 のままになる
- どの窓も、映像の時刻が 60 秒進むまで測る。実時間で 90 秒たっても届かなければ NG とする。入力が途中で切れると窓が短くなり、判定が空振りするためである
- 字幕の canvas がインターレース解除の canvas より上にある。`document.elementsFromPoint` の並びで判定する。どちらの canvas も `pointer-events: none` なので、判定の間だけ `auto` にする
- 文字スーパーは、入で画素が 0 より多くなれば描けたとする。0 のままなら NG にせず「未確認」と出す。文字スーパーの PES は、出す文字が無い間も管理データだけで届くので、PES の件数では判定しない。切では、60 秒の間 0 のままであることを判定する
- `private_stream_1` と `private_stream_2` ごとに、イベントの件数と `pts` が `null` の件数を出す

録画の TS のパスは `CLIP` で渡す。

```sh
cd web
pnpm build
pnpm preview --port 4391 --strictPort &
E2E_URL=http://localhost:4391 CLIP=/path/to/recording.ts node e2e/run.mjs ts-captions
```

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

⑪・⑫・⑲ は原本 TS の再生を測る。録画 API の `playbackUrl`（取り込み済み、encoded 無し）を、ffmpeg が作る MPEG-2 映像 + AAC 音声の 120 秒の TS で配り、`Mpeg2TsPlayer` が再生する。`Mpeg2TsPlayer` は MPEG-2 を H.264 へ変換するので、スクリプト全体を実 Chrome（`channel: 'chrome'`）で起動する。Playwright 同梱の Chromium は H.264 を再生できない。⑬ は欠番である。原本 TS には画質の選択が無いので、画質（hd / sd）を替えて source を読み直す判定を消した。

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
