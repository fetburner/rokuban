#!/usr/bin/env bash
# 実 ffmpeg / ffprobe を呼ぶ Go のテストを、本番と同じイメージ（Dockerfile.full。Debian trixie の
# FFmpeg 7.1.5）の中で回す（#2509）。CI の test-shard は ubuntu-latest の FFmpeg 8.x で回るので、
# 7.1.5 でだけ出る退行（8.x にしか無いオプションやフィルタ、出力の差）はそこでは見つからない。
#
#   docker buildx bake --set '*.platform=linux/amd64' -f docker-bake.hcl image full --load \
#     --set image.tags=rokuban:test --set full.tags=rokuban:test-full
#   ROKUBAN_TEST_DATABASE_URL=postgres://... scripts/image-ffmpeg-test.sh
#
# CI はテストバイナリをイメージのビルドと重ねて組む。先に --build-only DIR を裏で走らせて DIR/bin に組み、
# ROKUBAN_FFMPEG_TEST_BINARIES=DIR を渡して本体を走らせると、組み終わり（DIR/status）を待ってからそれを使う。
#
# 手順:
#   1. 対象パッケージのテストバイナリを CGO_ENABLED=0 で組む（イメージに Go は無い）。
#   2. バイナリを読み取り専用で mount し、イメージの実行ユーザー（nobody）のまま、パッケージごとのコンテナで
#      同時に回す。go test がパッケージを並行に回すのと同じで、DB を使うテストはテストごとに別の DB を作る。
#      DB を使うテストもあるので、ホストの Postgres へ --network host でつなぐ。
#      ROKUBAN_REQUIRE_FFMPEG=1 を渡し、ffmpeg が見つからないときに黙って skip させない。
#   3. 受け入れの TestCutEncode_RealFFmpeg_LengthAndAVSync が SKIP ではなく PASS したことを確かめる。
#
# -race は付けない（cgo が要り、イメージに C のランタイムを足すことになる）。race の検査は test-shard が持つ。
set -euo pipefail

cd "$(dirname "${BASH_SOURCE[0]}")/.."

# 実 ffmpeg を呼ぶテストを持つパッケージ。どれも Redis は使わない。
packages=(./internal/encode ./internal/ffargs ./internal/streamer ./internal/thumbnail)

# --build-only DIR はテストバイナリを DIR/bin に組み、終わりの状態を DIR/status に書いて終わる。
if [ "${1:-}" = --build-only ]; then
  out=${2:?--build-only needs a directory}
  mkdir -p "$out/bin"
  start=$SECONDS
  status=0
  CGO_ENABLED=0 go test -c -o "$out/bin/" "${packages[@]}" || status=$?
  echo "built ${#packages[@]} test binaries in $((SECONDS - start))s (exit $status)"
  echo "$status" >"$out/status"
  exit "$status"
fi

image=${ROKUBAN_FFMPEG_TEST_IMAGE:-rokuban:test-full}
: "${ROKUBAN_TEST_DATABASE_URL:?ROKUBAN_TEST_DATABASE_URL is required (the tests create their databases there)}"

work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
mkdir "$work/bin" "$work/log"
# mktemp -d は 0700 で作る。イメージの nobody からバイナリを読めるようにする。
chmod 755 "$work" "$work/bin"

echo "image: $(docker run --rm --entrypoint ffmpeg "$image" -hide_banner -version | sed -n 1p)"

start=$SECONDS
if [ -n "${ROKUBAN_FFMPEG_TEST_BINARIES:-}" ]; then
  prebuilt=$ROKUBAN_FFMPEG_TEST_BINARIES
  # 裏で組んでいるバイナリを待つ。組み立てが 10 分で終わらなければ失敗にする。
  for _ in $(seq 600); do
    [ -f "$prebuilt/status" ] && break
    sleep 1
  done
  if [ "$(cat "$prebuilt/status" 2>/dev/null)" != 0 ]; then
    echo "building the test binaries in $prebuilt failed or did not finish:" >&2
    cat "$prebuilt/build.log" >&2 || true
    exit 1
  fi
  cp "$prebuilt"/bin/*.test "$work/bin/"
  echo "waited $((SECONDS - start))s for ${#packages[@]} prebuilt test binaries: $(tail -n 1 "$prebuilt/build.log" 2>/dev/null)"
else
  CGO_ENABLED=0 go test -c -o "$work/bin/" "${packages[@]}"
  echo "built ${#packages[@]} test binaries in $((SECONDS - start))s"
fi

# run_binary は 1 本のテストバイナリをイメージの中で回し、終わりの状態と所要秒を書く。
run_binary() {
  local name=$1 start=$SECONDS status=0
  docker run --rm --network host \
    -v "$work/bin:/fftest:ro" \
    -e ROKUBAN_TEST_DATABASE_URL \
    -e ROKUBAN_REQUIRE_FFMPEG=1 \
    -e TMPDIR=/tmp \
    --entrypoint "/fftest/$name" "$image" \
    -test.count=1 -test.v >"$work/log/$name.log" 2>&1 || status=$?
  echo "$status $((SECONDS - start))" >"$work/log/$name.status"
}

# 1 本ずつ回すと、最長の encode と残りの合計（CI で 50 秒前後）を待つ。同時に回して最長の 1 本で済ませる。
start=$SECONDS
pids=()
for bin in "$work"/bin/*.test; do
  run_binary "$(basename "$bin")" &
  pids+=("$!")
done
for pid in "${pids[@]}"; do
  wait "$pid"
done
echo "ran ${#pids[@]} test binaries in $((SECONDS - start))s"

failed=0
for bin in "$work"/bin/*.test; do
  name=$(basename "$bin")
  log="$work/log/$name.log"
  read -r status seconds <"$work/log/$name.status"
  if [ "$status" -eq 0 ]; then
    echo "ok   $name (${seconds}s, $(grep -c -- '--- PASS' "$log") passed, $(grep -c -- '--- SKIP' "$log") skipped)"
  else
    echo "FAIL $name (${seconds}s, exit $status)"
    cat "$log"
    failed=1
  fi
done
if [ "$failed" -ne 0 ]; then
  exit 1
fi

# 受け入れのテストが本当に 7.1.5 で走ったこと。skip されていれば落とす。
if ! grep -q -- '--- PASS: TestCutEncode_RealFFmpeg_LengthAndAVSync ' "$work/log/encode.test.log"; then
  echo "TestCutEncode_RealFFmpeg_LengthAndAVSync did not pass in $image:" >&2
  grep -A3 -- 'TestCutEncode_RealFFmpeg_LengthAndAVSync' "$work/log/encode.test.log" >&2 || true
  exit 1
fi
# 実 ffmpeg のテストの結果を残す（7.1.5 で何が走ったかをログから読めるように）。
grep -h -- '--- \(PASS\|SKIP\): Test\w*Real' "$work"/log/*.log || true
