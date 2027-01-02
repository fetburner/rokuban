# Rokuban

Rokuban は EPGStation をゼロベースで再設計するクラウドネイティブ録画サーバーである。録画実行は mirakc に全面委譲し、Go 単一バイナリでオーケストレーションと I/O に徹する。

## コマンド

```bash
go tool sqlc generate         # SQL → Go コード生成（マイグレーションからスキーマを読む）
scripts/schemadump.sh         # 全マイグレーション適用後のスキーマを internal/db/schema.sql に書く（Docker で PG 17 を起動する）。関数・view の現行定義はこのファイルで読む
go generate ./internal/api/   # openapi.yaml → 生成ハンドラ/型。生成物はコミットする
go build ./...
go test ./...
scripts/golangci-lint.sh run   # go.mod の Go で動かす。素の golangci-lint は、手元の Go が新しいと typecheck エラーで本物の指摘を隠す
go run github.com/rhysd/actionlint/cmd/actionlint@v1.7.12  # ワークフローを検査。run: 内の ShellCheck 検査には PATH 上の shellcheck が必要（CI では実施）
npm run third-party-notices  # Go/Web 本番依存の notice を生成
npm run third-party-notices -- --check  # 生成済み notice が最新か検査
```

actionlint は go.mod の tool にしない。tool は本体と依存の版を共有し、oapi-codegen 側の `go.yaml.in/yaml/v4` v4.0.0 では actionlint 1.7.12 がコンパイルできないためである。版は `.github/workflows/actionlint.yml` の action が同梱する actionlint に揃える。

```bash
cd web
pnpm install
pnpm test      # Vitest
pnpm lint      # oxlint。warning 件数は --max-warnings で固定してある
pnpm build     # tsc -b && vite build。型エラーはここで出る
pnpm exec orval  # openapi.yaml → web/src/api/ の型付きクライアントと Zod スキーマ
```

## テストの前提

`go test ./...` には Postgres と Redis が要る。

| 対象 | 必要なもの | ローカルでの値 |
|---|---|---|
| DB を使うテスト | `ROKUBAN_TEST_DATABASE_URL` | `postgres://localhost:5432/postgres?sslmode=disable` |
| asynq adapter のテスト | `ROKUBAN_TEST_REDIS_URL` | `redis://localhost:6379/0` |
| MySQL を使うテスト | `ROKUBAN_TEST_MYSQL_DSN`（無いと skip。`ROKUBAN_REQUIRE_MYSQL=1` で skip せず落ちる） | CI では MySQL のジョブだけが両方を設定する |
