# vendor/mesa-deint

ブラウザ再生のインターレース解除に使う fragment shader。Mesa の `src/gallium/auxiliary/vl/vl_deint_filter.c`（`create_deint_frag_shader`、commit `8510af74`、MIT）を GLSL ES 3.00 に移植した。Mesa が VA-API / VDPAU の後処理に使う動き適応型で、上流の `@mpeg2toh264/yadif`（LGPL）の代わりに使う。著作権表示は `LICENSE` にあり、`THIRD_PARTY_NOTICES` にも載る。

移植で変えたこと:

- 入力: Mesa はフィールドごとの層を持つ平面（Y・U・V を別々に）を読む。ここでは `<video>` から取った RGB の織り込まれたフレームを行の偶奇で読む。
- 動きの判定: Mesa は平面ごとに判定する。ここでは輝度（BT.709 の係数）で 1 回判定し、同じ重みを RGB に掛ける。
- 低域通過: Mesa はテクセルの間を標本化して 2×2 を平均する。ここでは横の 2 画素を平均する（縦は、残すフィールドの上下 2 行の平均が同じ役をする）。
- 出力: フレームごとに 1 枚。最初に表示されるフィールドを残し、前のフレームだけで計算する。そのため次のフレームを待たない。
- 前のフレームが無いとき（読み込み直後・シーク直後）は、すべて補間する（`uHistory`）。差分が 0 になって weave に倒れ、止めた絵に縞が残るのを避けるため。

閾値（6/255 で weave、14/255 で補間、その間は線形に混ぜる）は Mesa と同じ。
