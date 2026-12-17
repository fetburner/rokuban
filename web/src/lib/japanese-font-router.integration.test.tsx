import { render, screen, waitFor } from '@testing-library/react'
import {
  RouterProvider,
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  lazyRouteComponent,
} from '@tanstack/react-router'
import { describe, expect, it, vi } from 'vitest'

/**
 * main.tsx は和文フォントの待ちを、ルーターの最初の onRendered から始める。
 * 遅延読み込みの画面では、その JS が届いて画面を描いた後に onRendered が来ることを、本物のルーターで確かめる。
 */
describe('最初の画面の準備の知らせ', () => {
  it('遅延読み込みの画面の JS が届いて描かれるまで、onRendered は来ない', async () => {
    let deliver!: () => void
    const chunk = new Promise<{ Page: () => React.JSX.Element }>((resolve) => {
      deliver = () => resolve({ Page: () => <p>録画の一覧</p> })
    })
    const rootRoute = createRootRoute()
    const recordings = createRoute({
      getParentRoute: () => rootRoute,
      path: '/recordings',
      component: lazyRouteComponent(() => chunk, 'Page'),
    })
    const router = createRouter({
      routeTree: rootRoute.addChildren([recordings]),
      history: createMemoryHistory({ initialEntries: ['/recordings'] }),
    })
    // 知らせの時点の画面の文字を残す
    const rendered = vi.fn(() => document.body.textContent)
    const unsubscribe = router.subscribe('onRendered', rendered)
    render(<RouterProvider router={router} />)

    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(rendered).not.toHaveBeenCalled()

    deliver()
    await screen.findByText('録画の一覧')
    await waitFor(() => expect(rendered).toHaveBeenCalled())
    // 知らせの時点で、画面はもう描かれている
    expect(rendered.mock.results[0]?.value).toContain('録画の一覧')
    unsubscribe()
  })
})
