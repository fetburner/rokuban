import { ErrorState, PageHeader } from '@/components/page'

/** RouteError は画面（ルート）の描画が失敗したときの既定のエラー画面。チャンクの読み込み失敗もここに来る。 */
export function RouteError() {
  return (
    <>
      <PageHeader title="画面を表示できませんでした" />
      <ErrorState onRetry={() => window.location.reload()} retryLabel="再読み込み">
        画面の表示に失敗しました
      </ErrorState>
    </>
  )
}
