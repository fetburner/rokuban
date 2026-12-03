import { Component, Suspense, type ReactNode } from 'react'

import { ErrorState } from '@/components/page'

type Props = {
  children: ReactNode
  loading: ReactNode
  failureMessage: string
}

type State = { error: Error | null }

// ModuleErrorBoundary は子の描画中に投げられた例外（import の失敗を含む）を受ける。
class ModuleErrorBoundary extends Component<Pick<Props, 'children' | 'failureMessage'>, State> {
  state: State = { error: null }

  static getDerivedStateFromError(error: Error): State {
    return { error }
  }

  retry = () => window.location.reload()

  render() {
    if (this.state.error) {
      return (
        <ErrorState onRetry={this.retry} retryLabel="再読み込み">
          {this.props.failureMessage}
        </ErrorState>
      )
    }
    return this.props.children
  }
}

export function LazyModuleBoundary({ children, loading, failureMessage }: Props) {
  return (
    <ModuleErrorBoundary failureMessage={failureMessage}>
      <Suspense fallback={loading}>{children}</Suspense>
    </ModuleErrorBoundary>
  )
}
