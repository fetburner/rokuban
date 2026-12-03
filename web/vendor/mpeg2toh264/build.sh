#!/usr/bin/env bash
# Rebuild the vendored @mpeg2toh264/player from the pinned upstream commit.
#
# The upstream clone lives under the repository's .cache/ (ignored by git), is
# reset to the pinned commit, and has every patch in patches/ applied in name
# order before it is built. The result is copied into player/, which is what
# the web package depends on and what gets committed.
set -euo pipefail

here="$(cd "$(dirname "$0")" && pwd)"
root="$(cd "$here/../../.." && pwd)"
src="$root/.cache/mpeg2toh264-src"
commit=7b008c6

if [ ! -d "$src/.git" ]; then
  mkdir -p "$root/.cache"
  git clone https://github.com/otya128/mpeg2toh264 "$src"
fi
git -C "$src" checkout -q -f "$commit"
git -C "$src" clean -fdxq -e target -e node_modules

for patch in "$here"/patches/*.patch; do
  git -C "$src" apply "$patch"
done

(
  cd "$src"
  # The patches carry their own tests; a patch that breaks the library stops here.
  cargo test --quiet -p mpeg2toh264
  ./tools/build-wasm.sh
  npm ci --no-audit --no-fund
  npm run build --workspace @mpeg2toh264/player
)

rm -rf "$here/player/dist"
mkdir -p "$here/player/dist"
rsync -a --exclude '*.map' "$src/packages/player/dist/" "$here/player/dist/"
cp "$src/LICENSE" "$here/player/LICENSE"
echo "vendored $commit into $here/player"
