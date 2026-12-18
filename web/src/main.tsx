import { StrictMode, useEffect } from 'react'
import { createRoot } from 'react-dom/client'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { RouterProvider, createRouter } from '@tanstack/react-router'

import { RouteError } from './components/route-error'
import { ToastProvider } from './components/toaster'
import { useServerEvents } from './lib/events'
import { scheduleJapaneseFont } from './lib/japanese-font'
import { routeTree } from './routes'
import './index.css'

const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      // staleTime は「stale と判定する期限」であって再取得を起こすタイマーでは
      // ない。mount / focus のたびに取り直す幅を抑えるだけの値で、SSE の
      // 取りこぼしを回復するのは lib/events.ts の定期 invalidate の方。
      staleTime: 30_000,
      refetchOnWindowFocus: true,
    },
  },
})

const router = createRouter({
  routeTree,
  context: { queryClient },
  defaultErrorComponent: RouteError,
  defaultPreload: 'intent',
})

// 最初の画面（遅延読み込みの JS を含む）を描いてから、そのデータの描画を待つ。
scheduleJapaneseFont(queryClient, () => import('./fonts-ja.css'), {
  screenReady: (ready) => router.subscribe('onRendered', ready),
})

declare module '@tanstack/react-router' {
  interface Register {
    router: typeof router
  }
}

function App() {
  useEffect(() => {
    const colorScheme = window.matchMedia('(prefers-color-scheme: dark)')
    const syncColorScheme = () => document.documentElement.classList.toggle('dark', colorScheme.matches)
    syncColorScheme()
    colorScheme.addEventListener('change', syncColorScheme)
    return () => colorScheme.removeEventListener('change', syncColorScheme)
  }, [])

  useServerEvents()
  return <RouterProvider router={router} />
}

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <QueryClientProvider client={queryClient}>
      <ToastProvider>
        <App />
      </ToastProvider>
    </QueryClientProvider>
  </StrictMode>,
)
