import { lazy, type ComponentProps } from 'react'

import { LazyModuleBoundary } from '@/components/lazy-module-boundary'
// 型だけを import する。値として import すると、編集のコードが詳細・ライブ画面の chunk に入り、
// 編集を開く前から読み込まれる（e2e/lazy-routes.mjs「詳細画面はチャプター編集のコードを要求しない」）。
import type { RecordingChapterEditor } from '@/components/recording-chapter-editor'

const LazyRecordingChapterEditor = lazy(() =>
  import('@/components/recording-chapter-editor').then((m) => ({ default: m.RecordingChapterEditor })),
)

/** LazyChapterEditor はチャプター編集の chunk を開いたときだけ読み込む。読み込み中と失敗の表示を含む。 */
export function LazyChapterEditor(props: ComponentProps<typeof RecordingChapterEditor>) {
  return (
    <LazyModuleBoundary
      loading={<div role="status" aria-label="チャプター編集を読み込み中" className="min-w-0 md:col-start-2 md:row-span-2" />}
      failureMessage="チャプター編集を表示できませんでした"
    >
      <LazyRecordingChapterEditor {...props} />
    </LazyModuleBoundary>
  )
}
