import { defineConfig } from 'orval'

const operationZod = (
  operationId: string,
  target: string,
  generate: { param: boolean; query: boolean; header: boolean; body: boolean; response: boolean },
) => ({
  input: {
    target: '../openapi.yaml',
    // operationId selects which OpenAPI operation is generated; it does not
    // duplicate any request or response constraints from the contract.
    filters: { operationIds: [operationId] },
  },
  output: {
    target,
    client: 'zod' as const,
    mode: 'single' as const,
    override: { zod: { generate } },
  },
})

export default defineConfig({
  // URL クエリの検証は openapi.yaml から生成した zod スキーマに任せる
  // （`src/api/zod/*.ts`）。手書きのパーサと openapi.yaml の制約
  // （`minimum` / `pattern` / `enum`）を二重管理しないため。
  // 全操作の `zod.ts` は E2E fixture の契約検査に残し、アプリは使う操作だけを
  // 生成する。Orval の mode:'split' は zod client を分割しないため、
  // operationId filter と generate location を使って不要な生成初期化を除く。
  rokubanZod: {
    input: '../openapi.yaml',
    output: {
      target: './src/api/zod.ts',
      client: 'zod',
      mode: 'single',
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
