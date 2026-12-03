#!/usr/bin/env bash
# Rebuild the vendored @mpeg2toh264/player from the pinned commit of the fork.
#
# The fork's rokuban branch is upstream otya128/mpeg2toh264 with Rokuban's
# fixes on top. Its clone lives under the repository's .cache/ (ignored by
# git) and is reset to the pinned commit before it is built. The result is
# copied into player/, which is what the web package depends on and what gets
# committed.
set -euo pipefail

here="$(cd "$(dirname "$0")" && pwd)"
root="$(cd "$here/../../.." && pwd)"
src="$root/.cache/mpeg2toh264-src"
repo=https://github.com/fetburner/mpeg2toh264
commit=5c7d1ad9672c7a52f5e0a86697407ecf6b57e94b

if [ ! -d "$src/.git" ]; then
  mkdir -p "$root/.cache"
  git clone "$repo" "$src"
fi
# A clone made from upstream does not have the fork's commits.
git -C "$src" remote set-url origin "$repo"
git -C "$src" fetch -q origin
git -C "$src" checkout -q -f "$commit"
git -C "$src" clean -fdxq -e target -e node_modules

(
  cd "$src"
  # The fork's fixes carry their own tests; a build that breaks the library
  # stops here.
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
