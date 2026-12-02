import path from 'path'
// vite ではなく vitest/config の defineConfig を使う。vite 単体の型には
// `test` フィールドが無いため、vitest の設定をここに同居させるにはこちらが必要。
import { defineConfig } from 'vitest/config'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'

export default defineConfig({
  plugins: [react(), tailwindcss()],
  // The player's worker finds its WebAssembly through `new URL(..., import.meta.url)`.
  // Prebundling would move that URL out from under it.
  optimizeDeps: { exclude: ['@mpeg2toh264/player'] },
  resolve: {
    alias: {
      '@': path.resolve(__dirname, './src'),
    },
  },
  server: {
    // Shared Go/TypeScript test vectors live at the repository root.
    fs: { allow: [path.resolve(__dirname, '..')] },
    proxy: {
      '/api': 'http://localhost:40773',
      '/healthz': 'http://localhost:40773',
    },
  },
  test: {
    environment: 'jsdom',
    setupFiles: ['./src/test/setup.ts'],
    // 実行環境の TZ に依存する落ち方をなくすため、テストプロセス全体の
    // ローカルタイムゾーンを固定する（issue #274）。番組表の窓の起点は、本番の
    // `dayOrigin(0)` が「今」を時刻境界に切り捨てて作る。実行時の壁時計が
    // 現地 23 時台だと、起点 + 1 時間が暦日をまたいでしまい、テストが
    // TZ によって間欠的に落ちていた。固定先を JST にしたのは恣意的な選択では
    // なく、深夜 23:13 の実挙動を固定する回帰テスト
    // （`pages/programs-day-url.integration.test.tsx`）が JST を前提に
    // 書かれているため。
    env: { TZ: 'Asia/Tokyo' },
    coverage: {
      provider: 'v8',
      include: ['src/lib/**', 'src/components/**'],
      reporter: ['text'],
    },
  },
})
