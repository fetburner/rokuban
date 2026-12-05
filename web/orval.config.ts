import { defineConfig } from 'orval'

// zod の出力設定（`override.zod` を含む）はここに足す。アプリ用の操作別生成と E2E 用の完全版の挙動を揃えるため
const zodInput = '../openapi.yaml'
const zodOutput = {
  client: 'zod' as const,
  mode: 'single' as const,
  override: { zod: {} },
}

const operationZod = (
  operationId: string,
  target: string,
  generate: { param: boolean; query: boolean; header: boolean; body: boolean; response: boolean },
) => ({
  input: {
    target: zodInput,
    // operationId selects which OpenAPI operation is generated; it does not
    // duplicate any request or response constraints from the contract.
    filters: { operationIds: [operationId] },
  },
  output: {
    ...zodOutput,
    target,
    override: { ...zodOutput.override, zod: { ...zodOutput.override.zod, variant: 'mini' as const, generate } },
  },
})

export default defineConfig({
  // URL クエリの検証は openapi.yaml から生成した zod スキーマに任せる
  // （`src/api/zod/*.ts`）。手書きのパーサと openapi.yaml の制約
  // （`minimum` / `pattern` / `enum`）を二重管理しないため。
  // 全操作の `zod.ts` は E2E fixture の契約検査に残し、アプリは使う操作だけを
  // 生成する。Orval 8.49.0 で zod client に mode:'split' を指定しても出力は
  // 単一ファイルのままだった（実生成で確認）。そのため operationId の filter と
  // 操作ごとの生成先で分け、generate で response など本番で使わない部分を生成しない。
  rokubanZod: {
    input: zodInput,
    output: {
      ...zodOutput,
      target: './src/api/zod.ts',
    },
  },
  rokubanZodListPrograms: operationZod('listPrograms', './src/api/zod/list-programs.ts', {
    param: false,
    query: true,
    header: false,
    body: false,
    response: false,
  }),
  rokubanZodListRecordings: operationZod('listRecordings', './src/api/zod/list-recordings.ts', {
    param: false,
    query: true,
    header: false,
    body: false,
    response: false,
  }),
  rokubanZodSearchPrograms: operationZod('searchPrograms', './src/api/zod/search-programs.ts', {
    param: false,
    query: false,
    header: false,
    body: true,
    response: false,
  }),
  rokubanZodPutRecordingPlaybackPosition: operationZod(
    'putRecordingPlaybackPosition',
    './src/api/zod/put-recording-playback-position.ts',
    {
      param: false,
      query: false,
      header: false,
      body: true,
      response: false,
    },
  ),
  rokuban: {
    input: '../openapi.yaml',
    output: {
      target: './src/api/generated.ts',
      client: 'react-query',
      mode: 'single',
      override: {
        mutator: {
          path: './src/api/client.ts',
          name: 'customInstance',
        },
      },
    },
  },
})
