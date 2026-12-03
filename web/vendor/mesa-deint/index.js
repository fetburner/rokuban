// Motion-adaptive deinterlacing, ported to GLSL ES 3.00 from Mesa's
// src/gallium/auxiliary/vl/vl_deint_filter.c (create_deint_frag_shader) at
// commit 8510af74d8c599c9f33b28ed958283745da853f2. See LICENSE for the notice
// that comes with it, and README.md for what was changed in the port.

/**
 * FRAGMENT_SHADER rebuilds the rows of one field of a woven frame.
 *
 * Inputs: `uCur` is frame N and `uPrev` frame N-1, both woven (both fields in
 * one picture, rows counted from the top). `uKeep` is the parity of the rows
 * kept from frame N -- the field shown first, 0 for top. `uHistory` is false
 * when there is no usable previous frame, which interpolates every row.
 *
 * As in Mesa, the missing rows weave in the field just before (frame N-1's
 * rows of that parity) where nothing moved and interpolate from the kept
 * field where something did. Motion is the larger of two differences: the
 * kept field against the same field one frame back, and the missing field
 * before against the one after. Below 6/255 it weaves, above 14/255 it
 * interpolates, and in between it blends.
 */
export const FRAGMENT_SHADER = `#version 300 es
precision highp float;
precision highp int;

uniform sampler2D uCur;
uniform sampler2D uPrev;
uniform int uKeep;
uniform bool uHistory;
out vec4 outColor;

const vec3 LUMA = vec3(0.2126, 0.7152, 0.0722);

vec3 at(sampler2D t, int x, int y) {
  ivec2 size = textureSize(t, 0);
  return texelFetch(t, ivec2(clamp(x, 0, size.x - 1), clamp(y, 0, size.y - 1)), 0).rgb;
}

// Mesa samples between texels for a cheap low-pass; this takes the two
// neighbours across instead.
float lp(sampler2D t, int x, int y) {
  return dot(at(t, x, y) + at(t, x + 1, y), LUMA) * 0.5;
}

void main() {
  ivec2 size = textureSize(uCur, 0);
  int x = int(gl_FragCoord.x);
  int y = size.y - 1 - int(gl_FragCoord.y);
  if ((y & 1) == uKeep) {
    outColor = vec4(at(uCur, x, y), 1.0);
    return;
  }
  int up = y - 1 < 0 ? y + 1 : y - 1;
  int down = y + 1 >= size.y ? y - 1 : y + 1;
  vec3 linear = (at(uCur, x, up) + at(uCur, x, down)) * 0.5;
  if (!uHistory) {
    outColor = vec4(linear, 1.0);
    return;
  }
  vec3 weave = at(uPrev, x, y);
  float kept = abs(lp(uCur, x, up) + lp(uCur, x, down) - lp(uPrev, x, up) - lp(uPrev, x, down)) * 0.5;
  float missing = abs(lp(uPrev, x, y) - lp(uCur, x, y));
  float w = clamp((max(kept, missing) - 0.02353) * 31.875, 0.0, 1.0);
  outColor = vec4(mix(weave, linear, w), 1.0);
}
`;
