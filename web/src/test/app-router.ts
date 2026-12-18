import type { QueryClient } from '@tanstack/react-query'
import { createMemoryHistory, createRouter } from '@tanstack/react-router'

import { routeTree } from '@/routes'

/**
 * createLoadedAppRouter は、アプリの routeTree を initialEntries で開いたルーターを作り、
 * 最初の画面を描ける状態になるまで待つ。
 *
 * 画面は遅延読み込みなので、待たずに描くと画面モジュールの初回の読み込みが
 * テスト本体の findBy の待ち時間（既定 1 秒）に入り、遅い CI で落ちる。
 *
 * `context` を渡すと、ルーターは本番（`main.tsx`）と同じく context に queryClient を持つ。
 * ルートの loader が queryClient を使う画面を確かめるときに渡す。
 */
export async function createLoadedAppRouter(
  initialEntries: string[],
  { context }: { context?: { queryClient: QueryClient } } = {},
) {
  const router = createRouter({
    routeTree,
    ...(context && { context }),
    history: createMemoryHistory({ initialEntries }),
  })
  await router.load()
  return router
}
