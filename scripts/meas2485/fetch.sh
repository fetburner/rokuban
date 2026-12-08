#!/usr/bin/env bash
# #2485 の計測用（マージしない）。lane が読み込むパッケージの依存を、指定の GOMODCACHE で go list して時間を出す。
# 使い方: fetch.sh <lane> <label> <gomodcache> [GOPROXY]
set -euo pipefail
lane=$1 label=$2 dir=$3 proxy=${4:-}
args=(-deps -test)
case $lane in
  race) pkgs=(./... gotest.tools/gotestsum) ;;
  e2e) pkgs=(./internal/worker) ;;
  mysql) pkgs=(./internal/mysqldb ./internal/mysqltest ./internal/store/mysqlstore ./internal/notifier/mysqlsource) ;;
  s3fixture) args=(-deps -tags s3conformance); pkgs=(./internal/streamer/conformance) ;;
  all) pkgs=() ;;
esac
export GOMODCACHE=$dir
if [[ -n $proxy ]]; then export GOPROXY=$proxy; fi
t0=$(date +%s.%N)
if [[ $lane == all ]]; then go mod download; else go list "${args[@]}" "${pkgs[@]}" > /dev/null; fi
t1=$(date +%s.%N)
mib=$(du -sm "$dir" | cut -f1)
files=$(find "$dir" -type f | wc -l)
echo "MEAS lane=$lane label=$label sec=$(echo "$t1 - $t0" | bc) mib=$mib files=$files attempt=$GITHUB_RUN_ATTEMPT"
