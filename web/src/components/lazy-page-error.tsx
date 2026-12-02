import { ErrorState, PageHeader } from '@/components/page'

export function LazyPageError() {
  return (
    <>
      <PageHeader title="画面を読み込めませんでした" />
      <ErrorState onRetry={() => window.location.reload()} retryLabel="再読み込み">
        画面の読み込みに失敗しました
      </ErrorState>
    </>
  )
}
