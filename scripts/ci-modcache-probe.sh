#!/usr/bin/env bash
# #2485 の測定用（一時的。判断後に消す）。空の GOMODCACHE から、
#   need: このジョブが使うパッケージ（PROBE_PKGS。go tool で使う tool も含めて渡す。タグは PROBE_TAGS）の依存だけを取得
#   all:  go mod download で全モジュールを取得
# する時間を、毎回新しい空のディレクトリで 3 回ずつ測る。順番の偏りを避けるため回ごとに入れ替える。
# 実際の GOMODCACHE・GOCACHE には触らない（どちらも一時ディレクトリを使う）。
set -euo pipefail
read -r -a pkgs <<< "${PROBE_PKGS:?}"
tags=()
if [[ -n "${PROBE_TAGS:-}" ]]; then
  tags=(-tags "$PROBE_TAGS")
fi
root="$(mktemp -d "${RUNNER_TEMP:-/tmp}/modprobe.XXXXXX")"
run_one() {
  local kind=$1 iter=$2 dir
  dir="$root/$kind-$iter"
  mkdir -p "$dir/mod" "$dir/cache"
  local start end
  start=$(date +%s.%N)
  if [[ $kind == need ]]; then
    GOMODCACHE="$dir/mod" GOCACHE="$dir/cache" GOFLAGS=-modcacherw go list "${tags[@]}" -deps -test "${pkgs[@]}" > /dev/null
  else
    GOMODCACHE="$dir/mod" GOCACHE="$dir/cache" GOFLAGS=-modcacherw go mod download
  fi
  end=$(date +%s.%N)
  local mib zips
  mib=$(du -sm "$dir/mod" | cut -f1)
  zips=$(find "$dir/mod/cache/download" -name '*.zip' | wc -l)
  printf 'MODPROBE job=%s kind=%s iter=%d sec=%.2f size_mib=%s zips=%s\n' "${PROBE_JOB:?}" "$kind" "$iter" "$(echo "$end - $start" | bc)" "$mib" "$zips"
  rm -rf "$dir"
}
for i in 1 2 3; do
  if (( i % 2 )); then run_one need "$i"; run_one all "$i"; else run_one all "$i"; run_one need "$i"; fi
done
rm -rf "$root"
