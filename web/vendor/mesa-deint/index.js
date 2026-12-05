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
 * `uOut` is the size of the output in pixels; columns are resampled to it.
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
uniform vec2 uOut;
out vec4 outColor;

const vec3 LUMA = vec3(0.2126, 0.7152, 0.0722);

// The texel left of this output column, and how far towards the next one.
int gX;
float gW;

vec3 texel(sampler2D t, int x, int y) {
  ivec2 size = textureSize(t, 0);
  return texelFetch(t, ivec2(clamp(x, 0, size.x - 1), clamp(y, 0, size.y - 1)), 0).rgb;
}

vec3 at(sampler2D t, int y) {
  return mix(texel(t, gX, y), texel(t, gX + 1, y), gW);
}

// Mesa samples between texels for a cheap low-pass; this takes two
// neighbours across instead.
float lp(sampler2D t, int y) {
  vec3 next = mix(texel(t, gX + 1, y), texel(t, gX + 2, y), gW);
  return dot(at(t, y) + next, LUMA) * 0.5;
}

void main() {
  ivec2 size = textureSize(uCur, 0);
  // The texture can be narrower than the output: anamorphic video may be
  // uploaded at its coded width. Columns are resampled linearly; rows map
  // one to one, since the fields live in them.
  float fx = gl_FragCoord.x * float(size.x) / uOut.x - 0.5;
  gX = int(floor(fx));
  gW = fx - floor(fx);
  int y = size.y - 1 - int(gl_FragCoord.y * float(size.y) / uOut.y);
  if ((y & 1) == uKeep) {
    outColor = vec4(at(uCur, y), 1.0);
    return;
  }
  int up = y - 1 < 0 ? y + 1 : y - 1;
  int down = y + 1 >= size.y ? y - 1 : y + 1;
  vec3 linear = (at(uCur, up) + at(uCur, down)) * 0.5;
  if (!uHistory) {
    outColor = vec4(linear, 1.0);
    return;
  }
  vec3 weave = at(uPrev, y);
  float kept = abs(lp(uCur, up) + lp(uCur, down) - lp(uPrev, up) - lp(uPrev, down)) * 0.5;
  float missing = abs(lp(uPrev, y) - lp(uCur, y));
  float w = clamp((max(kept, missing) - 0.02353) * 31.875, 0.0, 1.0);
  outColor = vec4(mix(weave, linear, w), 1.0);
}
`;
