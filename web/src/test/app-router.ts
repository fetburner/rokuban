import { createMemoryHistory, createRouter } from '@tanstack/react-router'

import { routeTree } from '@/routes'

/**
 * createLoadedAppRouter は、アプリの routeTree を initialEntries で開いたルーターを作り、
 * 最初の画面を描ける状態になるまで待つ。
 *
 * 画面は遅延読み込みなので、待たずに描くと画面モジュールの初回の読み込みが
 * テスト本体の findBy の待ち時間（既定 1 秒）に入り、遅い CI で落ちる。
 */
export async function createLoadedAppRouter(initialEntries: string[]) {
  const router = createRouter({ routeTree, history: createMemoryHistory({ initialEntries }) })
  await router.load()
  return router
}
