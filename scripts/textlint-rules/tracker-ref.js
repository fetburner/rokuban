// textlint のローカルルール。docs:lint が `textlint --rulesdir scripts/textlint-rules` で読む。
//
// docs に issue 番号（`#123`）とタスク番号（`E14-20` / `M6-5`）を書かせない。出自は git と
// GitHub が持っていて、番号を書くと読んだ人がその issue を見に行く。番号を消して意味が通らない
// 文は、番号ではなく理由そのものを書く。未解決の穴は本文に「未解決: …」とだけ書き、追跡番号は
// open issue 側に置く。
//
// 数えるもの: Str ノード（地の文）の中の、英数字・`/`・`.`・`-`・`]` に続かない `#` + 2 桁以上の
// 数字と、英数字・`-` に続かない `E` / `M` + 数字 + `-` + 数字。インラインコードとコードブロックは
// Str ではないので数えない（画面の文言の例は `ルール #99` のようにコードで書く）。外部の issue
// （`EPGStation#724`）は `#` の直前が英字なので数えない。既存は 0 件なので許容は持たない。
'use strict';

const PATTERN = /(?<![\w/.\-\]])#\d{2,}\b|(?<![\w-])[EM]\d+-\d+\b/g;

module.exports = function (context) {
  const { Syntax, RuleError, report, getSource, locator } = context;
  return {
    [Syntax.Str](node) {
      const src = getSource(node);
      for (const m of src.matchAll(PATTERN)) {
        report(
          node,
          new RuleError(
            `issue 番号・タスク番号（${m[0]}）を docs に書かない。番号を消して意味が通らなければ理由そのものを書き、未解決の穴は「未解決: …」とだけ書く`,
            { padding: locator.range([m.index, m.index + m[0].length]) },
          ),
        );
      }
    },
  };
};
