# formatdeps

放送形式（原本のコンテナ・放送種別・コーデック・供給元・品質・視聴）への依存を、固定した commit から数える調査スクリプト。製品にも CI にも組み込まない。判断の理由は `docs/recording/delegation.md` §1「原本の形式を足すときに変えてよい範囲」にある。

作業ツリーではなく git の blob を読むので、同じ commit なら同じ結果になる。依存は Node 22 の標準ライブラリと git だけ（`go list` はモジュールの取得を要するので使わない）。

```console
$ node scripts/formatdeps/formatdeps.mjs inventory --commit <SHA>   # 形式依存の候補を path:line で列挙し、単位×層×分類で集計
$ node scripts/formatdeps/formatdeps.mjs deps --commit <SHA>        # 形式固有パッケージを import している側を層つきで列挙
$ node scripts/formatdeps/formatdeps.mjs cost <BASE> <HEAD>         # 差分を層に振って数える。frozen を触ると終了コード 1
$ node --test scripts/formatdeps/formatdeps.test.mjs
```

`--json` で全件を JSON で出す。

## 読み方

- `inventory` のパターンは候補を拾うだけで、境界内か漏れかは層と人の読みで決める。分類記号は F 原本形式 / S 放送種別・サービス同定 / C コーデック・字幕 / A 供給元 API / Q 品質・時刻 / P 視聴能力。
- 層（`LAYERS`）は上から順に最初に当たったものを採る。`adapter` は形式・供給元に固有の実装、`wiring` は組み立て、`frozen` は形式の追加で変えない共通層（予約・状態遷移・転送・削除ポリシー・ジョブ制御）、`common` はそれ以外の共通層。新しい形式固有パッケージは `adapter` に足すまで `common` に落ちるので、足すこと自体が判断の記録になる。
- `cost` の「新しい import」は、共通層（`common` / `frozen`）の本番コードから `adapter` のパッケージへの辺のうち、BASE に無かったもの。テストからの辺は数えない。
- Go の build 制約は評価せず、`//go:build` の行をそのまま `deps` の列に出す。タグ付きファイルの依存を落とさないためである。
