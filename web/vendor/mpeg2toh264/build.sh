#!/usr/bin/env bash
# Rebuild the vendored player and its Rust crate license inventory from one pinned checkout.
set -euo pipefail

here="$(cd "$(dirname "$0")" && pwd)"
root="$(cd "$here/../../.." && pwd)"
src="$root/.cache/mpeg2toh264-src"
repo=https://github.com/fetburner/mpeg2toh264
commit=8f06b50216a34c1429c7e691c47d554bdb48d886

if [ ! -d "$src/.git" ]; then
  mkdir -p "$root/.cache"
  git clone "$repo" "$src"
fi
git -C "$src" remote set-url origin "$repo"
git -C "$src" fetch -q origin
git -C "$src" checkout -q -f "$commit"
git -C "$src" clean -fdxq -e target -e node_modules

(
  cd "$src"
  cargo test --locked --quiet -p mpeg2toh264
  ./tools/build-wasm.sh
  npm ci --no-audit --no-fund
  npm run test:range-eof
  npm run build --workspace @mpeg2toh264/player
)

# Construct the complete replacement away from the checked-in output. A failed build,
# inventory generation, or copy leaves the prior dist and license data untouched.
stage="$(mktemp -d "$here/player/.generated.XXXXXX")"
trap 'rm -rf "$stage"' EXIT
mkdir -p "$stage/dist"
rsync -a --exclude '*.map' "$src/packages/player/dist/" "$stage/dist/"
cp "$src/LICENSE" "$stage/LICENSE"
node "$here/write-rust-licenses.mjs" "$src" "$stage/rust-crates.json"

# Replace all generated output only after every build and inventory step succeeded.
rm -rf "$here/player/dist"
mv "$stage/dist" "$here/player/dist"
mv "$stage/LICENSE" "$here/player/LICENSE"
mv "$stage/rust-crates.json" "$here/player/rust-crates.json"
echo "vendored $commit into $here/player"
