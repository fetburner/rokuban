import { fireEvent, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'

import type { Recording } from '@/api/generated'
import { recordingMedia } from '@/test/recording-media'
import { RecordingRow } from '@/components/recording-row'
import { renderInRouter } from '@/test/router'

const base = { liveCapability: 'enabled', trash: false, showSite: false, view: 'list' } as const
const originalMatchMedia = window.matchMedia
const originalClipboard = Object.getOwnPropertyDescriptor(navigator, 'clipboard')

afterEach(() => {
  if (originalMatchMedia) {
    Object.defineProperty(window, 'matchMedia', { configurable: true, value: originalMatchMedia })
  } else {
    Reflect.deleteProperty(window, 'matchMedia')
  }
  if (originalClipboard) {
    Object.defineProperty(navigator, 'clipboard', originalClipboard)
  } else {
    Reflect.deleteProperty(navigator, 'clipboard')
  }
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

function enableFinePointer() {
  Object.defineProperty(window, 'matchMedia', {
    configurable: true,
    value: vi.fn((query: string) => ({
      matches: query === '(pointer: fine)',
      media: query,
      onchange: null,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
    })),
  })
}

const recording: Recording = {
  id: 42,
  site: 'default',
  source: 'manual',
  serviceName: 'ＯＨＫ',
  channelType: 'GR',
  channel: '27',
  networkId: 32678,
  serviceId: 5168,
  eventId: 1,
  title: '共有する録画',
  startAt: '2026-01-01T12:00:00Z',
  durationMs: 1_800_000,
  status: 'finished',
  keepOriginal: 'always',
  media: recordingMedia(42),
  cmDetection: { state: 'disabled' },
  createdAt: '2026-01-01T12:30:00Z',
}

describe('RecordingRow', () => {
  it('録画中でも一覧から再生を直接開始しない', async () => {
    renderInRouter(
      <RecordingRow recording={{ ...recording, status: 'recording' }} {...base} />,
      { path: '/recordings' },
    )

    await screen.findByText('共有する録画')
    expect(await screen.findByText('録画中')).toBeInTheDocument()
    expect(screen.getByRole('link', { name: '共有する録画' })).toHaveAttribute(
      'href',
      '/recordings/42',
    )
  })

  it('選択 props を渡さなくても詳細への全面リンクとして描ける', async () => {
    renderInRouter(<RecordingRow recording={recording} {...base} />, { path: '/recordings' })

    await screen.findByText('共有する録画')
    expect(screen.getByRole('link', { name: '共有する録画' })).toHaveAttribute(
      'href',
      '/recordings/42',
    )
    expect(screen.queryByRole('option')).not.toBeInTheDocument()
    expect(screen.queryByRole('checkbox')).not.toBeInTheDocument()
  })

  it('細いポインタのメニューからリンクをコピーし、既存のごみ箱 Undo 操作を呼ぶ', async () => {
    enableFinePointer()
    const writeText = vi.fn().mockResolvedValue(undefined)
    const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      expect(new URL(String(input), 'http://localhost').pathname).toBe('/api/recordings/42')
      expect(init?.method).toBe('DELETE')
      return new Response(null, { status: 204 })
    })
    vi.stubGlobal('fetch', fetchMock)
    const user = userEvent.setup()
    vi.spyOn(navigator.clipboard, 'writeText').mockImplementation(writeText)

    renderInRouter(<RecordingRow recording={recording} {...base} />, { path: '/recordings' })

    const link = await screen.findByRole('link', { name: '共有する録画' })
    fireEvent.contextMenu(link.parentElement!, { clientX: 80, clientY: 40 })
    const menu = await screen.findByRole('menu')
    expect(menu).toHaveTextContent('開く')
    expect(screen.getByRole('menuitem', { name: '開く' })).toHaveAttribute('href', '/recordings/42')
    expect(screen.getByRole('menuitem', { name: '新しいタブで開く' })).toHaveAttribute(
      'target',
      '_blank',
    )

    await user.click(screen.getByRole('menuitem', { name: 'リンクをコピー' }))
    expect(writeText).toHaveBeenCalledWith(`${window.location.origin}/recordings/42`)
    expect(await screen.findByText('リンクをコピーしました')).toBeInTheDocument()

    fireEvent.contextMenu(link.parentElement!, { clientX: 80, clientY: 40 })
    await user.click(await screen.findByRole('menuitem', { name: 'ごみ箱へ移す' }))
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(await screen.findByText('ごみ箱に移しました')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '元に戻す' })).toBeInTheDocument()
  })

  it('selecting だけ true で selected / onToggle を省略すると未選択のチェックボックスになる', async () => {
    renderInRouter(<RecordingRow recording={recording} {...base} selecting />, {
      path: '/recordings',
    })

    const box = await screen.findByRole('checkbox', { name: '共有する録画を選択' })
    expect(box).not.toBeChecked()
    expect(screen.getByRole('option')).toHaveAttribute('aria-selected', 'false')
    expect(screen.queryByRole('link')).not.toBeInTheDocument()
  })

  it('サムネイルが 404 で error になるとプレースホルダに落ちる', async () => {
    const { container } = renderInRouter(<RecordingRow recording={recording} {...base} />, {
      path: '/recordings',
    })

    await screen.findByText('共有する録画')
    const img = container.querySelector('img')
    expect(img).toHaveAttribute('src', '/api/media/recordings/42/thumbnail?size=small&fixture=1')
    fireEvent.error(img!)
    expect(container.querySelector('img')).toBeNull()
  })

  it('行は行専用の版と小さい版を srcset で渡し、カードは小さい版だけを読む', async () => {
    const row = renderInRouter(<RecordingRow recording={recording} {...base} />, { path: '/recordings' })
    await screen.findByText('共有する録画')
    const rowImg = row.container.querySelector('img')
    expect(rowImg).toHaveAttribute(
      'srcset',
      '/api/media/recordings/42/thumbnail?size=xsmall&fixture=1 256w, /api/media/recordings/42/thumbnail?size=small&fixture=1 672w',
    )
    expect(rowImg).toHaveAttribute('sizes', '86px')
    row.unmount()

    const card = renderInRouter(<RecordingRow recording={recording} {...base} view="card" />, { path: '/recordings' })
    await screen.findByText('共有する録画')
    const cardImg = card.container.querySelector('img')
    expect(cardImg).toHaveAttribute('src', '/api/media/recordings/42/thumbnail?size=small&fixture=1')
    expect(cardImg).not.toHaveAttribute('srcset')
  })

  it('eagerThumbnail を立てた行だけ画像を eager で読み、既定は lazy', async () => {
    const eager = renderInRouter(<RecordingRow recording={recording} {...base} eagerThumbnail />, {
      path: '/recordings',
    })
    await screen.findByText('共有する録画')
    expect(eager.container.querySelector('img')).toHaveAttribute('loading', 'eager')
    eager.unmount()

    const lazy = renderInRouter(<RecordingRow recording={recording} {...base} />, {
      path: '/recordings',
    })
    await screen.findByText('共有する録画')
    expect(lazy.container.querySelector('img')).toHaveAttribute('loading', 'lazy')
  })

  it('ごみ箱ではサムネイルを要求せずプレースホルダ固定', async () => {
    const { container } = renderInRouter(<RecordingRow recording={recording} {...base} trash />, {
      path: '/recordings',
    })

    await screen.findByText('共有する録画')
    expect(container.querySelector('img')).toBeNull()
    expect(screen.queryByText('再生不可')).not.toBeInTheDocument()
    expect(screen.queryByText('完了')).not.toBeInTheDocument()
  })

  it('finished の録画に完了バッジを出さず、取り込み中は準備中と出す', async () => {
    renderInRouter(
      <RecordingRow
        recording={{ ...recording, ingest: { state: 'pending' } }}
        {...base}
      />,
      { path: '/recordings' },
    )

    await screen.findByText('共有する録画')
    expect(await screen.findByText('準備中')).toBeInTheDocument()
    expect(screen.queryByText('完了')).not.toBeInTheDocument()
  })

  it('再生元がある録画は結論バッジを出さない', async () => {
    renderInRouter(
      <RecordingRow
        recording={{
          ...recording,
          sizeBytes: 1_000,
          media: recordingMedia(42, [], { playbackUrl: true }),
        }}
        {...base}
      />,
      { path: '/recordings' },
    )

    await screen.findByText('共有する録画')
    expect(screen.queryByText('準備中')).not.toBeInTheDocument()
    expect(screen.queryByText('完了')).not.toBeInTheDocument()
    expect(screen.queryByText('再生不可')).not.toBeInTheDocument()
  })
})
