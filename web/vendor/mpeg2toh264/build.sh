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

# Construct the complete replacement away from checked-in output. Build, tests,
# and inventory generation all finish before any existing artifact is moved.
stage="$(mktemp -d "$here/player/.generated.XXXXXX")"
backup=""
swapping=0
backed_up=()
installed=()
backed_up_count=0
installed_count=0
rollback() {
  if [ "$swapping" -eq 1 ]; then
    if [ "$installed_count" -gt 0 ]; then
      for path in "${installed[@]}"; do
        rm -rf "$here/player/$path"
      done
    fi
    if [ "$backed_up_count" -gt 0 ]; then
      for path in "${backed_up[@]}"; do
        if [ -e "$backup/$path" ]; then mv "$backup/$path" "$here/player/$path"; fi
      done
    fi
  fi
  rm -rf "$stage"
  if [ -n "$backup" ]; then rm -rf "$backup"; fi
}
trap rollback EXIT
mkdir -p "$stage/dist"
cp -a "$src/packages/player/dist/." "$stage/dist/"
find "$stage/dist" -type f -name '*.map' -delete
cp "$src/LICENSE" "$stage/LICENSE"
node "$here/write-rust-licenses.mjs" "$src" "$stage/rust-crates.json"

# Swap all generated artifacts together; restore the previous set on any move failure.
backup="$(mktemp -d "$here/player/.previous.XXXXXX")"
swapping=1
for path in dist LICENSE rust-crates.json; do
  if [ -e "$here/player/$path" ]; then
    mv "$here/player/$path" "$backup/$path"
    backed_up+=("$path")
    backed_up_count=$((backed_up_count + 1))
  fi
done
for path in dist LICENSE rust-crates.json; do
  mv "$stage/$path" "$here/player/$path"
  installed+=("$path")
  installed_count=$((installed_count + 1))
done
swapping=0
echo "vendored $commit into $here/player"
