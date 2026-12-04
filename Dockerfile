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
FROM --platform=$BUILDPLATFORM golang:1.27.1 AS backend
WORKDIR /build
COPY go.mod go.sum ./
RUN --mount=type=cache,target=/go/pkg/mod \
    go mod download
# 取り込むのは本番バイナリのビルド入力だけ（docs/overview.md §Go のビルド層の入力）。
COPY cmd/rokuban/ cmd/rokuban/
COPY internal/ internal/
COPY web/embed.go web/
COPY --from=frontend /build/web/dist/ web/dist/
ARG VERSION=dev
ARG TARGETARCH
RUN --mount=type=cache,target=/go/pkg/mod \
    --mount=type=cache,target=/root/.cache/go-build \
    CGO_ENABLED=0 GOARCH=${TARGETARCH} go build -ldflags "-s -w -X github.com/fetburner/rokuban/internal/api.version=${VERSION}" -o /rokuban ./cmd/rokuban

# Stage 3: Debian trixie slim — curl (healthcheck) と ca-certificates を含む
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
