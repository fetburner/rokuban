#!/usr/bin/env bash
# Rebuild the vendored player and its Rust crate license inventory from one pinned checkout.
set -euo pipefail

here="$(cd "$(dirname "$0")" && pwd)"
root="$(cd "$here/../../.." && pwd)"
src="$root/.cache/mpeg2toh264-src"
repo=https://github.com/fetburner/mpeg2toh264
commit=c946dbdfe26531e63b83d75d7424f53a11c4ad4b

if [ ! -d "$src/.git" ]; then
  mkdir -p "$root/.cache"
  git clone "$repo" "$src"
fi
git -C "$src" remote set-url origin "$repo"
if ! git -C "$src" cat-file -e "$commit^{commit}" 2>/dev/null; then
  git -C "$src" fetch -q origin "$commit"
fi
git -C "$src" checkout -q -f "$commit"
git -C "$src" clean -fdxq -e target -e node_modules

(
  cd "$src"
  cargo test --locked --quiet -p mpeg2toh264
  cargo_home="${CARGO_HOME:-$HOME/.cargo}"
  flags=( "--remap-path-prefix=$cargo_home=/cargo" "--remap-path-prefix=$src=/mpeg2toh264" )
  encoded="${CARGO_ENCODED_RUSTFLAGS:-}"
  for flag in "${flags[@]}"; do
    if [ -n "$encoded" ]; then encoded+=$'\x1f'; fi
    encoded+="$flag"
  done
  CARGO_ENCODED_RUSTFLAGS="$encoded" ./tools/build-wasm.sh
  npm ci --no-audit --no-fund
  npm run test:range-eof
  npm run build --workspace @mpeg2toh264/player
)
if ! git -C "$src" diff --quiet -- Cargo.lock; then
  echo "the build modified Cargo.lock; restore the pinned source checkout and retry" >&2
  exit 1
fi

# Build the whole replacement first; player/ is only touched after every step succeeded.
stage="$(mktemp -d)"
trap 'rm -rf "$stage"' EXIT
cp -a "$src/packages/player/dist" "$stage/dist"
find "$stage/dist" -type f -name '*.map' -delete
cp "$src/LICENSE" "$stage/LICENSE"
node "$here/write-rust-licenses.mjs" "$src" "$stage/rust-crates.json"
rm -rf "$here/player/dist"
mv "$stage/dist" "$stage/LICENSE" "$stage/rust-crates.json" "$here/player/"
echo "vendored $commit into $here/player"
