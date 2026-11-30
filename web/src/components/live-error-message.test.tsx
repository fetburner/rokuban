import { describe, expect, it } from 'vitest'
import { render, screen } from '@testing-library/react'

import { LiveErrorMessage } from '@/components/live-error-message'
import { playbackStrategy } from '@/lib/playback-mode'

describe('LiveErrorMessage', () => {
  const errorMessages = playbackStrategy({ mode: 'live', site: 'default', networkId: 1, serviceId: 2 }).errorMessages

  it('unreachable は destructive 表示にせず確認手順を示す', () => {
    const { container } = render(
      <LiveErrorMessage error={{ kind: 'unreachable' }} errorMessages={errorMessages} />,
    )

    expect(screen.getByText(/自宅サーバーが起動しているか/)).toBeInTheDocument()
    expect(container.firstElementChild).not.toHaveClass('text-destructive')
  })

  it('capacity とサーバー本文を表示する', () => {
    render(
      <LiveErrorMessage
        error={{ kind: 'capacity', message: 'busy response' }}
        errorMessages={errorMessages}
      />,
    )

    expect(screen.getByText('いま視聴できません（チューナー不足または同時視聴数の上限）。')).toBeInTheDocument()
    expect(screen.getByText('チャンネルを切り替えた直後は、前のチャンネルの解放待ちの可能性があります。30 秒ほど待って再読み込みしてください。')).toBeInTheDocument()
    expect(screen.getByText('busy response')).toBeInTheDocument()
  })
})
