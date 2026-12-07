#!/bin/sh
# golangci-lint を go.mod の Go で動かす。手元の Go が golangci-lint をビルドした Go より新しいと、
# 標準ライブラリの export data を読めず typecheck エラーになり、本物の指摘が隠れる。
set -eu
cd "$(dirname "$0")/.."
GOTOOLCHAIN="go$(awk '/^go /{print $2}' go.mod)" exec "$(go env GOPATH)/bin/golangci-lint" "$@"
