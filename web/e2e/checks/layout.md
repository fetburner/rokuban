> [web/e2e/README.md](../README.md) の一部。索引から辿る

### ホームの保存位置フレーム（`home-resume-frame.mjs`）

Go の製品ビルダーが作る目印付き MP4 から映像 track を正規化し、非カット版と `keepRanges` で連結したカット版を配る。Chromium と WebKit で、ホームの先頭に出す 1 本が frame 492 の目印を表示すること、動画を再生せず、表示中のコマが出るまで固定サムネイルを残すことを測る。動画取得が失敗したときに固定画像へ戻ることと、絵を押すと録画詳細へ移ることも見る。表示中の frame を canvas の画素で読み、`currentTime` だけを根拠にしない。`keepRanges` の写像を外す変異では、カット版の目印判定が落ちる。

主画像の読み込みが終わるまで、動画を要求しないことも見る。主画像の応答を 1.5 秒止め、主画像の要求が終わる 500ms 以上前に動画の要求が出たら落とす。500ms の余裕を置くのは、Playwright のイベントが Node に届く順が、実際の順と数 ms ずれることがあるためである。主画像を待たずに要求すれば、動画の要求は主画像の完了より約 1.5 秒前に出るので、この余裕があっても回帰は見つかる。主画像が 500 を返したときも、その後に動画を要求することを見る。

8 秒の打ち切りの後に、動画の受信が続かないことも見る。遅い回線に見立てて、手元のサーバーから動画を 1 秒に 2KB ずつ返す。接続がすべて閉じた状態が 2 秒続くまで見る。打ち切りから 4 秒経っても閉じなければ、受信が続いているとみなす。打ち切りから 2 秒以内に接続が閉じること、打ち切り後の送信が 2KB 以下であること、固定画像のまま変わらないことを判定する。この条件では変更前も打ち切りから 16 秒の間にコマへの切り替えは起きなかったので、回帰は接続と送信量の判定で見つける。

CI（ubuntu-latest、Chromium）で打ち切りから 16 秒見続けたときの前後の値は次のとおり。fixture は 49,929B である。変更前は 16 秒後も接続が開いたままだったので、4 秒で観測を打ち切っても回帰は見つかる。

| 版 | 打ち切りまでの送信 | 打ち切り後 16 秒の送信 | 接続 |
|---|---|---|---|
| 変更前（src 属性を外すだけ） | 15,360B | 33,792B | 16 秒後も開いたまま |
| 変更後（外した後に load()） | 15,360B | 0B | 打ち切りと同時に閉じた |

```sh
E2E_URL=http://localhost:4173 node e2e/run.mjs home-resume-frame
E2E_URL=http://localhost:4173 E2E_BROWSER=webkit node e2e/run.mjs home-resume-frame
```

ffmpeg / ffprobe / Go と Chromium / WebKit を使うローカル判定である。Safari / iPhone は確認対象にしない。

### ホームの先頭に出す 1 本が決まる時点（`home-hero-decision.mjs`）

続きからと完了録画の応答を判定側が保留して、1 本ずつ解放する。片方だけが返った時点では決めないことと、決めた後に別の録画へ入れ替わらないことを、応答の順・空・失敗の組み合わせで見る。先頭に出す 1 本の画像の要求が、期待した録画の 1 件だけであることも見る。完了録画の方を新しくしてあるので、続きからを待たずに決める実装は別の録画を出して落ちる。

時間の値はログに出すだけで合否に使わない。回線と CPU を絞った本番ビルドの時系列は `performance/home-timeline.mjs` が測る。後者は性能の観測なので CI では回さない。

```sh
E2E_URL=http://localhost:4173 node e2e/run.mjs home-hero-decision
```

### ホームの録画中の行が出る時点（`home-recording-strip.mjs`）

続きからと完了録画の応答を判定側が保留し、録画中の応答だけを先に返す。主役を 500ms 遅らせたときは、録画中の行が主役より先に出ないことと、出た後に 40px 以上動かないことを見る。押し下げなら主役と新着の高さの分だけ動き、フォントの差し替えで動く数 px は許す。

主役を保留し続けたときと、続きからが 500 を返すときは、どちらも行が骨組みの間に出ることと、骨組みから 1.9 秒より前には出ないことを見る。500 のときは、行が出た時点で失敗表示が出ていないことも見る。失敗を待ち切って出す実装は、行より先に失敗表示が出るので落ちる。

CLS と移動量はログに出すだけで合否に使わない。回線と CPU を絞った本番ビルドの CLS は `performance/home-timeline.mjs` が測る。

```sh
E2E_URL=http://localhost:4173 node e2e/run.mjs home-recording-strip
```

### ボトムタブの高さと本文の下パディング（`programs-bottom-nav.mjs`）

`--bottom-nav-height`（`web/src/index.css`）がボトムタブの実際の描画高さと一致しているかを 390×844 の実ブラウザで見る。jsdom は `getBoundingClientRect` を計算しない（常に 0 を返す）ので、ここで見る値はどれもユニットテストでは原理的に取れない。

**タブは `fixed` のオーバーレイのままとし、ここで保証するのは到達可能性だけである**。ページ全体スクロール + `fixed` なタブでは、途中のスクロール位置で行がタブの裏に入ることを仕様として受け入れる。重なり量の観測・判定は行わない（`docs/frontend/scroll.md`「ボトムタブの裏に隠れる行」）。

このスクリプトが見ているのは別の欠陥である。`--bottom-nav-height` から nav の上辺の境界線ぶん（1px）が落ちており、`main` の `padding-bottom`（64px）がタブの実寸（65px）に足りていなかった。**この状態でも最下端での余白はちょうど 0px で、隠れていた画素は無かった**（実測）。落ちていたのは計算の正しさと 1px ぶんの余裕だけで、見た目に現れる症状ではない。

見るのは:

- ① `main` の計算済み `padding-bottom`（= `--bottom-nav-height`）がボトムタブの実際の描画高さ（border 込み）と一致すること。**境界線ぶんを落とすと 64px 対 65px で落ちる**（実測で確認済み）
- ② 最下端までスクロールしたとき、`main` の内容ボックスの下端がタブの上端より下に来ていないこと。①に加えて「`main` が文書の最下端の箱である」ことも見る。同じ変異で 780px 対 779px で落ちる
- ③ 最下端でタブの上端をまたいでいる行が無いこと。**これは余裕ゼロの回帰確認で、境界線落ちに対する検出力は無い**（上記のとおり修正前も余白 0px で通る）。①②が捉えない別種の失敗に対する網として置いてある。`min-h-14` → `min-h-16` の変異では①②③すべてが落ちることを確認済み

`design-support.mjs` の `createOpen` と同じ手（`/api/**` を `page.route` で丸ごと差し替え、時刻は `page.clock.setFixedTime` で固定）。⓪（配っている bundle と `dist/` の一致）も自分で確認する。

```sh
pnpm build && pnpm preview --port 4173 --strictPort &
E2E_URL=http://localhost:4173 node e2e/run.mjs programs-bottom-nav
```

### 横向き端末の左右セーフエリア（`safe-area-inline.mjs`）

CDP の `Emulation.setSafeAreaInsetsOverride` で `env(safe-area-inset-*)` に非ゼロの値を入れ、`getBoundingClientRect` の寸法だけで判定する。CSS の文字列一致は見ない。

- 1280×800 と 390×844（inset 0）: inset が 0 のときレイアウトが変わらないこと
- 844×390（左右 59・下 21）: 横向き iPhone。`md` 以上なのでサイドバー配置になり、サイドバー左端が 59、本文・ヘッダー右端が 785（844-59）、ボトムタブは非表示
- 700×390（左右 47）: `md` 未満の横向き。本文・ヘッダーが 47..653、ボトムタブの `ul` も 47..653

override が効かなかった場合（CDP メソッドの欠落など）は、無視して通さず ng を積む。未検証: 実機の Safari が返す inset の実値と、回転時の再計算。横向き iPhone での確認は実機で行う。

```sh
pnpm build && pnpm preview --host 127.0.0.1 --port 4173 --strictPort &
E2E_URL=http://127.0.0.1:4173 node e2e/run.mjs safe-area-inline
```

### 固定ヘッダーとページ内 z-10 要素の重なり（`header-stacking.mjs`）

録画詳細のポスター上の「視聴済みにする」は `absolute z-10` を持つ。祖先に stacking context が無いので、`PageHeader` が同じ `z-10` だと DOM 順で後ろのボタンがヘッダーの手前に描かれる。録画詳細を 400px / 1280px 幅でスクロールし、ボタンの矩形をヘッダーの中央に重ねた位置で `document.elementFromPoint` がヘッダー内を返すことを実ブラウザで確認する。ボタンの祖先に stacking context が無いこと、判定点がボタン矩形に入っていること、ブレーカー帯とヘッダーが重ならないことは前提として検査し、成立しなければ落とす。DOM は書き換えない。録画一覧も同じ幅でスクロールし、ヘッダーが残りページ内要素と重ならないことを見る。jsdom は描画順と hit testing を測れない。

API をスタブするため mirakc と DB は要らない。①は `PageHeader` を `z-10` に戻すと落ちる。

```sh
pnpm build && pnpm preview --port 4173 --strictPort &
E2E_URL=http://localhost:4173 node e2e/run.mjs header-stacking
```

### 読み込み中のレイアウトシフト（`cls.mjs`）

CLS（Cumulative Layout Shift）はレイアウトそのものの指標なので、jsdom（`getBoundingClientRect()` が常に 0 を返す）では原理的に測れない。Lighthouse で検索に要改善域の CLS が出たことの唯一の判定手段になる。

ブラウザの Layout Instability API（`PerformanceObserver({type: 'layout-shift'})`）で `hadRecentInput === false` の `value` を単純合計する。**これは Lighthouse が実際に報告する CLS の近似であって同一ではない**。Lighthouse は session window でグルーピングしてその最大値を採るが、ここでは windowing をせず全期間の単純合計を見る。単純合計は session window の最大値より大きくなることしかないので、ここで 0.10 以下なら Lighthouse の値も 0.10 以下になる。逆方向の保証はしない、未検証。

見るのは検索（`/search`。`components/condition-fields.tsx`）の 2 点:

- ① モバイル幅（390x844）でサービス一覧の取得を遅延させた状態（Lighthouse のスロットル下を模す）で読み込み中の CLS が 0.10 以下
- ② デスクトップ幅（1280x900）で①と同じ遅延を掛けた状態で 0.10 以下。ラボ計測は検索デスクトップも 0.087（しきい値の一歩手前）を報告しており、`ConditionFields` の対策の根拠はビューポート依存の議論（「押される側が折り目の外に出る」）なので、モバイルだけでは踏んでいない

検索画面の詳細条件は初期状態で閉じているが、`cls.mjs` は開閉ボタンを押してからサービス一覧を待つ。これで、サービス節が表示中の詳細フォームを非同期に押す従来のシナリオを保ったまま、初期表示を短くした変更の影響も測れる。

サービス数は 24 局（地上波 + BS + CS 相当）にしてある --- 2 局だけでは 390px でもチップが 1 行に収まってしまい、直す前の実装でも再現しない。

**サービス一覧の遅延（`NETWORK_DELAY_MS`）は 500ms より確実に大きくすること**。Chrome はクリック等の離散入力から 500ms 以内の layout-shift を全部 `hadRecentInput: true` にし、`installClsObserver` はそれを合計から除く。`measureSearch` は「詳細条件を表示」をクリックしてから遅延後にサービス一覧が届く。そのため遅延が 500ms 未満だと、届いたときのシフトが毎回この入力窓に収まって除外され、残留ノイズしか測れなくなる。

レビュー指摘では、旧 400ms で①の実測が 0.00066 → 0.000008 まで落ち、下記の変異検出が機能しなくなっていた。いまは 1500ms にしてある。直す前の `condition-fields.tsx`（`ServiceFields` が `TextMatchFields` の直後）を当てると①が 0.257（②は 0.039）で、①が実際に落ちることを確認済み。

**詳細節を開いた現在の実測は①が 約 0.03、②が 約 0.016。** 検索・クリア操作を全条件の後ろへ移した状態でも、どちらも 0.10 のしきい値を下回る。

**検索条件にサイトチップ（`SiteFields`）を足した後も測り直したが値は変わらない（今回の実測では①が 約 0.03、②が 約 0.016）**。この `SiteFields` はレジストリの解決した `GET /api/sites` のキャッシュを再利用する同期的な節である。しかも、レジストリと下書きの和集合が 2 つ以上のときしか描画しない。このフィクスチャは単一サイトかつ下書きが空なので DOM に一切増えない。

**ホーム（`/`）はここでは見ない**。ラボ計測はホームのデスクトップでも 0.111（スロットル時のみ）を報告している。原因は「4 セクションの表示順は固定なのに解決順は不定で、後続セクションが先に見えている状態で先行セクションが実データごと上に挿し込まれる」形である。対策には `docs/frontend/home.md`「セクションの可視性は個別に」を変える設計判断が要る。判定手段（この形のフィクスチャ）ごとその判断のあとに足す --- しきい値を超えたまま緑にできない判定を置くと、この受け入れ全体が「常に赤いので誰も見ない」ものになる。

`lib.mjs` の `installApiStubs` と同じ手（`/api/**` を `page.route` で丸ごと差し替え）で mirakc も DB も要らない。⓪（配っている bundle と `dist/` の一致）も自分で確認する。

```sh
pnpm build && pnpm preview --port 4173 --strictPort &
E2E_URL=http://localhost:4173 node e2e/run.mjs cls
```

### 畳んだサイドバーの項目名（`sidebar-tooltips.mjs`）

1280px の Chromium で畳んだレールをホバーし、初回の表示が 250〜500ms に入ることを確認する。隣接項目は 180ms 以内に出る。Tab フォーカスでも表示し、展開後は両操作で表示しない。リンクの読み上げ名が 1 件で、tooltip が `aria-describedby` に結ばれていないことも調べる。API は Playwright で差し替えるため、サーバーと DB は要らない。

```sh
pnpm build && pnpm preview --port 4173 --strictPort &
E2E_URL=http://localhost:4173 node e2e/run.mjs sidebar-tooltips
```
