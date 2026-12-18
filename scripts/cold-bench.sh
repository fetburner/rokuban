#!/usr/bin/env bash
# 使い捨ての PostgreSQL クラスタを一時ディレクトリに作り、冷えたキャッシュの測定
# （TestRecordingQuery_ColdCacheBenchmark）を流して、終わったらクラスタごと消す。
#
# 測定はこのクラスタを何度も再起動する。ほかのクラスタやホストのキャッシュには触れない。
# root で動かすときは、initdb と pg_ctl を ROKUBAN_COLD_BENCH_RUN_AS（既定は postgres）の権限で実行する。
#
# 使い方: scripts/cold-bench.sh [go test に足す引数...]
#   PG_BIN       initdb と pg_ctl のあるディレクトリ。既定は pg_config --bindir
#   COLD_BENCH_SHARED_BUFFERS  共有バッファの大きさ。既定は 128MB（PostgreSQL の既定値）
set -euo pipefail

cd "$(dirname "$0")/.."

pg_bin=${PG_BIN:-}
if [[ -z $pg_bin ]]; then
  if command -v pg_config >/dev/null; then
    pg_bin=$(pg_config --bindir)
  else
    pg_bin=$(dirname "$(command -v pg_ctl)")
  fi
fi
for tool in initdb pg_ctl; do
  if [[ ! -x $pg_bin/$tool ]]; then
    echo "cold-bench: $pg_bin/$tool not found (set PG_BIN)" >&2
    exit 1
  fi
done

run_as=()
run_user=
if [[ $(id -u) == 0 ]]; then
  run_user=${ROKUBAN_COLD_BENCH_RUN_AS:-postgres}
  run_as=(runuser -u "$run_user" --)
fi

work=$(mktemp -d "${TMPDIR:-/tmp}/rokuban-cold-bench.XXXXXX")
pgdata=$work/data
socket=$work/socket
mkdir -p "$socket"
if [[ -n $run_user ]]; then
  chown -R "$run_user" "$work"
fi

cleanup() {
  if [[ -f $pgdata/postmaster.pid ]]; then
    "${run_as[@]}" "$pg_bin/pg_ctl" -D "$pgdata" -m immediate -w stop >/dev/null 2>&1 || true
  fi
  rm -rf -- "$work"
}
trap cleanup EXIT

"${run_as[@]}" "$pg_bin/initdb" -D "$pgdata" -U postgres --auth=trust -E UTF8 --locale=C.UTF-8 --no-sync >/dev/null
# 測定はこの印のファイルがあるクラスタだけを初期化・再起動する（recording_cold_bench_test.go の coldBenchMarkerContent）。
printf 'rokuban cold-cache benchmark: this cluster is disposable\n' |
  "${run_as[@]}" tee "$pgdata/rokuban-cold-bench" >/dev/null
# TCP では待ち受けず、一時ディレクトリのソケットだけで待ち受ける。データの投入を速くするため fsync を切る
# （読み込みの測定には効かない）。track_io_timing で、共有バッファへの読み込みにかかった時間を EXPLAIN に出す。
cat <<EOF | "${run_as[@]}" tee -a "$pgdata/postgresql.conf" >/dev/null
listen_addresses = ''
unix_socket_directories = '$socket'
shared_buffers = ${COLD_BENCH_SHARED_BUFFERS:-128MB}
track_io_timing = on
fsync = off
synchronous_commit = off
full_page_writes = off
EOF
"${run_as[@]}" "$pg_bin/pg_ctl" -D "$pgdata" -l "$pgdata/cold-bench.log" -w start >/dev/null
"${run_as[@]}" "$pg_bin/psql" -h "$socket" -U postgres -d postgres -qc 'CREATE DATABASE rokuban_cold_bench'

ROKUBAN_COLD_BENCH_DATABASE_URL="postgres:///rokuban_cold_bench?host=$socket&user=postgres" \
ROKUBAN_COLD_BENCH_PGDATA=$pgdata \
ROKUBAN_COLD_BENCH_PG_CTL=$pg_bin/pg_ctl \
ROKUBAN_COLD_BENCH_RUN_AS=$run_user \
  go test ./internal/api/ -run '^TestRecordingQuery_ColdCacheBenchmark$' -count=1 -v -timeout 60m "$@"
