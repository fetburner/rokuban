# Stage 1 / 2 は build platform で動かす（--platform=$BUILDPLATFORM）。
# フロントエンドの成果物は ISA に依存せず、Go は GOARCH でクロスコンパイルするので、
# amd64 runner で arm64 を組むときも QEMU で動くのは Stage 3 の RUN だけになる。
# Stage 1: フロントエンドビルド
FROM --platform=$BUILDPLATFORM node:24.20.0 AS frontend
RUN corepack enable
WORKDIR /build/web
COPY web/package.json web/pnpm-lock.yaml ./
COPY web/vendor/ ./vendor/
RUN --mount=type=cache,target=/root/.local/share/pnpm/store \
    pnpm install --frozen-lockfile
COPY web/ ./
COPY openapi.yaml /build/
RUN pnpm build

# Stage 2: Go バイナリビルド
# 依存のコンパイル結果は通常の layer に置き、runner をまたいで再利用する（docs/overview.md §Go の依存のコンパイル結果）。
FROM --platform=$BUILDPLATFORM golang:1.27.1 AS gobase
WORKDIR /build
# コンパイルに効く設定はここに置き、依存の段（backend-deps）と本体の段（backend）が継ぐ。
# 足すフラグは GOFLAGS としてここに置く。理由は docs/overview.md §Go の依存のコンパイル結果。
ARG TARGETARCH
ENV CGO_ENABLED=0 GOARCH=${TARGETARCH}

# 取り込むのは本番バイナリのビルド入力だけ（docs/overview.md §Go のビルド層の入力）。
FROM gobase AS backend-src
COPY go.mod go.sum ./
COPY cmd/rokuban/ cmd/rokuban/
COPY internal/ internal/
COPY web/embed.go web/

# Stage 2a: 本体が読む依存パッケージの一覧を arch ごとに作る。web/dist は .dockerignore で除いてあり、
# そのままでは go:embed のパターンに一致するファイルが無く go list が失敗するので、ここで web/dist/.gitkeep を作る。
FROM backend-src AS backend-deplist
# go list の出力は依存グラフの帰りがけ順なので、import の付け替えだけで行の順序が変わる。
# 順序が変わると COPY --from のファイル内容も変わり、依存の集合が同じでも backend-deps のキャッシュが外れる。
# そこで一覧を並べ替えて固定する。パイプは使わない（dash に pipefail が無く、go list の失敗が隠れる）。
RUN --mount=type=cache,target=/go/pkg/mod \
    mkdir -p web/dist && touch web/dist/.gitkeep && \
    go list -deps \
      -f '{{if not (and .Module .Module.Main)}}{{.ImportPath}}{{end}}' ./cmd/rokuban > /tmp/deps.txt && \
    LC_ALL=C sort -u /tmp/deps.txt > /deps.txt

# Stage 2b: 依存のコンパイル結果。ソースは継がず、go.mod・go.sum・一覧だけを入力にする。
FROM gobase AS backend-deps
COPY go.mod go.sum ./
COPY --from=backend-deplist /deps.txt /deps.txt
RUN --mount=type=cache,target=/go/pkg/mod \
    xargs go build < /deps.txt

# Stage 2c: 2b の GOCACHE を書き込み可能な bind でマウントする（書き込みは捨てられる）。
FROM backend-src AS backend
COPY --from=frontend /build/web/dist/ web/dist/
ARG VERSION=dev
RUN --mount=type=cache,target=/go/pkg/mod \
    --mount=type=bind,from=backend-deps,source=/root/.cache/go-build,target=/root/.cache/go-build,rw \
    go build -ldflags "-s -w -X github.com/fetburner/rokuban/internal/api.version=${VERSION}" -o /rokuban ./cmd/rokuban

# Stage 3: Debian trixie slim — curl (healthcheck) と ca-certificates を含む
# この段の中身は Dockerfile.full の最終段にも書く（Dockerfile.full の冒頭のコメント）。
# 足したり変えたりしたら両方を直す。scripts/dockercontext のテストが食い違いを落とす。
FROM debian:trixie-slim
RUN --mount=type=cache,target=/var/cache/apt,sharing=locked \
    --mount=type=cache,target=/var/lib/apt,sharing=locked \
    apt-get update && apt-get install -y --no-install-recommends \
      ca-certificates curl
COPY --from=backend /rokuban /usr/local/bin/rokuban
COPY LICENSE THIRD_PARTY_NOTICES /usr/share/doc/rokuban/
# storage.media_dir の既定値（config.example.yml）に合わせたマウント点。
# 空の named volume をマウントすると Docker がマウント点の所有権を volume 側へ
# コピーするので、ここで nobody 所有にしておけば media_dir に書く全ループ
# （最初に走るのは RunOnStart の catalog_export）が nobody から書ける。
# 実測: CI の "Media and scratch dirs are writable as nobody" と
# "catalog_export wrote to the media volume" ステップ。
# 効かない条件（書き込み済み volume / bind mount）と復旧手順は
# docs/runbook/troubleshooting.md の「media_dir に書けない」。
RUN mkdir -p /mnt/media && chown nobody:nogroup /mnt/media
USER nobody
EXPOSE 40773
ENTRYPOINT ["rokuban"]
