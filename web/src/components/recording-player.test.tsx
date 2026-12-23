import { useState, type ComponentProps, type ReactElement } from 'react'
import { act, fireEvent, render, waitFor, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { requireValue } from '@/test/require-value'

import { RecordingPlayer as RecordingPlayerBase } from '@/components/recording-player'
import { FRAME_SECONDS } from '@/lib/chapters'
import { recordingMedia } from '@/test/recording-media'
import { renderInRouter } from '@/test/router'

/**
 * RecordingPlayer は API の `Recording.media` を `encodedAssets` と同じ順で組み立てて渡す。
 * URL は fixture 専用の形（`recordingMedia`）なので、コンポーネントが自前で組み立てると各 URL の
 * 検証が落ちる。
 */
function RecordingPlayer(
  props: Omit<ComponentProps<typeof RecordingPlayerBase>, 'media'> & { media?: ComponentProps<typeof RecordingPlayerBase>['media'] },
) {
  return <RecordingPlayerBase media={recordingMedia(props.recordingId, props.encodedAssets)} {...props} />
}

async function renderWithChapterEditor(ui: ReactElement) {
  let view!: ReturnType<typeof render>
  await act(async () => {
    view = render(ui)
    await import('@/components/recording-chapter-editor')
    await vi.dynamicImportSettled()
  })
  await view.findByTestId('chapter-span-list')
  return view
}

afterEach(() => {
  vi.useRealTimers()
  localStorage.clear()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

function stubSuccessfulAPI() {
  const fetchMock = vi.fn().mockResolvedValue({
    ok: true,
    status: 204,
    statusText: 'No Content',
    headers: new Headers(),
  })
  vi.stubGlobal('fetch', fetchMock)
  return fetchMock
}

/** jsdom の video 要素は currentTime/duration の実再生をしないので、テスト側から直接設定する。 */
function setMediaProps(
  video: HTMLVideoElement,
  props: { currentTime?: number; duration?: number; paused?: boolean },
) {
  if (props.paused !== undefined) {
    // jsdom の video は常に paused なので、再生中の経路（自動スキップ）を通すには
    // ここを偽にする必要がある。
    Object.defineProperty(video, 'paused', {
      value: props.paused,
      writable: true,
      configurable: true,
    })
  }
  if (props.currentTime !== undefined) {
    Object.defineProperty(video, 'currentTime', {
      value: props.currentTime,
      writable: true,
      configurable: true,
    })
  }
  if (props.duration !== undefined) {
    Object.defineProperty(video, 'duration', {
      value: props.duration,
      writable: true,
      configurable: true,
    })
  }
}

function openPlaybackSettings(container: HTMLElement): HTMLElement {
  const existing = container.querySelector<HTMLElement>('[data-testid="playback-settings"]')
  if (existing) return existing
  fireEvent.click(container.querySelector('button[aria-label="再生設定"]')!)
  return container.querySelector<HTMLElement>('[data-testid="playback-settings"]')!
}

/** openSubmenu は設定メニューの「›」の行（画質 / 再生速度）から下の階層へ入り、メニューを返す。 */
function openSubmenu(container: HTMLElement, label: '画質' | '再生速度'): HTMLElement {
  const menu = openPlaybackSettings(container)
  fireEvent.click(within(menu).getByRole('menuitem', { name: label }))
  return container.querySelector<HTMLElement>('[data-testid="playback-settings"]')!
}

/** radioTexts は下の階層の選択肢の表示文字列を返す。 */
function radioTexts(menu: HTMLElement): string[] {
  return within(menu).getAllByRole('menuitemradio').map((el) => el.textContent ?? '')
}

/** selectProfile は設定メニューの画質の下の階層から profile を選ぶ。 */
function selectProfile(container: HTMLElement, profile: string) {
  const menu = openSubmenu(container, '画質')
  const option = within(menu).getAllByRole('menuitemradio').find((el) => el.textContent?.includes(profile))
  fireEvent.click(option!)
}

describe('RecordingPlayer の字幕サイドカー', () => {
  it('encoded 動画に WebVTT subtitle track を付ける', () => {
    const { container } = render(
      <RecordingPlayer recordingId={7} encodedAssets={[{ profile: 'h264', sizeBytes: 123 }]} />,
    )
    const track = container.querySelector('track')
    expect(track).not.toBeNull()
    expect(track?.kind).toBe('subtitles')
    expect(track?.src).toBe('http://localhost:3000/api/media/recordings/7/file?profile=h264&track=subtitles&fixture=1')
  })

  it('subtitlesUrl の無い版には track も字幕の切り替えも出さない', () => {
    const encodedAssets = [{ profile: 'h264', sizeBytes: 123 }]
    const media = recordingMedia(7, encodedAssets)
    const { container, queryByRole } = render(
      <RecordingPlayer
        recordingId={7}
        encodedAssets={encodedAssets}
        media={{ ...media, encoded: media.encoded.map(({ profile, url }) => ({ profile, url })) }}
      />,
    )
    expect(container.querySelector('track')).toBeNull()
    const settings = openPlaybackSettings(container)
    expect(within(settings).queryByRole('menuitemcheckbox', { name: '字幕' })).toBeNull()
    expect(queryByRole('button', { name: '字幕' })).toBeNull()
  })
})

describe('RecordingPlayer のサーバー再生位置', () => {
  it('pause で原本時間軸の ms を API に保存する', async () => {
    const fetchMock = stubSuccessfulAPI()
    const { container } = render(
      <RecordingPlayer recordingId={9} encodedAssets={[{ profile: 'h264', sizeBytes: 123 }]} />,
    )
    const video = container.querySelector('video')!

    setMediaProps(video, { currentTime: 30.25, duration: 300 })
    fireEvent.pause(video)

    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1))
    expect(fetchMock).toHaveBeenCalledWith('/api/recordings/9/playback-position', expect.objectContaining({
      method: 'PUT',
      body: JSON.stringify({ positionMs: 30_250 }),
    }))
    expect(Object.keys(localStorage)).toEqual([])
  })

  it('共有 player frame は 15 秒ごとに保存し、pagehide では keepalive を使う', async () => {
    const fetchMock = stubSuccessfulAPI()
    vi.useFakeTimers()
    const { container } = render(
      <RecordingPlayer recordingId={9} encodedAssets={[{ profile: 'h264', sizeBytes: 123 }]} />,
    )
    const video = container.querySelector('video')!
    setMediaProps(video, { currentTime: 10.25, duration: 300, paused: false })

    await act(async () => {
      vi.advanceTimersByTime(15_000)
    })
    expect(fetchMock).toHaveBeenCalledWith('/api/recordings/9/playback-position', expect.objectContaining({
      method: 'PUT',
      body: JSON.stringify({ positionMs: 10_250 }),
    }))

    fetchMock.mockClear()

    fireEvent(window, new Event('pagehide'))

    expect(fetchMock).toHaveBeenCalledWith('/api/recordings/9/playback-position', expect.objectContaining({
      method: 'PUT',
      body: JSON.stringify({ positionMs: 10_250 }),
      keepalive: true,
    }))
  })

  it('2 秒未満と終端 90% では位置を消し、視聴済みにする', async () => {
    const fetchMock = stubSuccessfulAPI()
    const { container } = render(
      <RecordingPlayer recordingId={10} encodedAssets={[{ profile: 'h264', sizeBytes: 123 }]} />,
    )
    const video = container.querySelector('video')!

    setMediaProps(video, { currentTime: 1.5, duration: 300 })
    fireEvent.pause(video)
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1))
    expect(fetchMock.mock.calls[0]![0]).toBe('/api/recordings/10/playback-position')
    expect(fetchMock.mock.calls[0]![1]).toEqual(expect.objectContaining({ method: 'DELETE' }))

    fetchMock.mockClear()
    setMediaProps(video, { currentTime: 270, duration: 300 })
    fireEvent.timeUpdate(video)
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1))
    expect(fetchMock).toHaveBeenCalledWith('/api/recordings/10/watched', expect.objectContaining({ method: 'PUT' }))
  })

  it('カット版の再開 ms を復元し、pause 位置を原本時間軸へ変換する', async () => {
    const fetchMock = stubSuccessfulAPI()
    const keepRanges = [
      { startMs: 10_000, endMs: 20_000 },
      { startMs: 30_000, endMs: 50_000 },
    ]
    const { container } = render(
      <RecordingPlayer
        recordingId={13}
        resumePositionMs={15_000}
        preferredProfile="cut"
        encodedAssets={[
          { profile: 'cut', sizeBytes: 2, cut: true, keepRanges },
        ]}
      />,
    )
    const video = container.querySelector('video')!
    setMediaProps(video, { currentTime: 0, duration: 30 })
    fireEvent.loadedMetadata(video)
    expect(video.currentTime).toBe(5)

    setMediaProps(video, { currentTime: 10, duration: 30 })
    fireEvent.pause(video)
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1))
    expect(fetchMock).toHaveBeenCalledWith('/api/recordings/13/playback-position', expect.objectContaining({
      method: 'PUT',
      body: JSON.stringify({ positionMs: 30_000 }),
    }))
  })

  it('90% 到達の視聴済み PUT が通ったら onWatched を呼ぶ', async () => {
    stubSuccessfulAPI()
    const onWatched = vi.fn()
    const { container } = render(
      <RecordingPlayer
        recordingId={14}
        onWatched={onWatched}
        encodedAssets={[{ profile: 'h264', sizeBytes: 123 }]}
      />,
    )
    const video = container.querySelector('video')!
    setMediaProps(video, { currentTime: 0, duration: 300 })
    fireEvent.loadedMetadata(video)
    setMediaProps(video, { currentTime: 270, duration: 300 })
    fireEvent.timeUpdate(video)
    await waitFor(() => expect(onWatched).toHaveBeenCalledTimes(1))
  })

  describe('同じページ内の画質切替（resumePositionMs はページを開いた時点の値のまま）', () => {
    const keepRanges = [
      { startMs: 10_000, endMs: 20_000 },
      { startMs: 30_000, endMs: 50_000 },
    ]
    const assets = [
      { profile: 'h264', sizeBytes: 1 },
      { profile: 'h265', sizeBytes: 2 },
      { profile: 'cut', sizeBytes: 3, cut: true, keepRanges },
    ]

    function switchTo(container: HTMLElement, profile: string) {
      selectProfile(container, profile)
      const video = container.querySelector('video')!
      setMediaProps(video, { currentTime: 0, duration: 1000 })
      fireEvent.loadedMetadata(video)
      return video
    }

    function watch(container: HTMLElement, seconds: number) {
      const video = container.querySelector('video')!
      setMediaProps(video, { currentTime: 0, duration: 1000 })
      fireEvent.loadedMetadata(video)
      setMediaProps(video, { currentTime: seconds, duration: 1000 })
      fireEvent.pause(video)
    }

    it('非カット → 非カットは同じ原本秒から始まる', () => {
      stubSuccessfulAPI()
      const { container } = render(
        <RecordingPlayer recordingId={20} resumePositionMs={5_000} preferredProfile="h264" encodedAssets={assets} />,
      )
      watch(container, 600)
      expect(switchTo(container, 'h265').currentTime).toBe(600)
    })

    it('非カット → カットは対応するカット版の秒から始まる', () => {
      stubSuccessfulAPI()
      const { container } = render(
        <RecordingPlayer recordingId={21} resumePositionMs={5_000} preferredProfile="h264" encodedAssets={assets} />,
      )
      watch(container, 35)
      // 原本 35 s = keep[1] の 5 s 目 = カット版 10 + 5 s
      expect(switchTo(container, 'cut').currentTime).toBe(15)
    })

    it('カット → 非カットは原本の秒から始まる', () => {
      stubSuccessfulAPI()
      const { container } = render(
        <RecordingPlayer recordingId={22} resumePositionMs={5_000} preferredProfile="cut" encodedAssets={assets} />,
      )
      watch(container, 15)
      expect(switchTo(container, 'h264').currentTime).toBe(35)
    })
  })

  it('再生中に keepRanges が別世代へ変わっても、保存される原本の秒は各世代の変換表で写される', async () => {
    const fetchMock = stubSuccessfulAPI()
    const oldRanges = [
      { startMs: 10_000, endMs: 20_000 },
      { startMs: 30_000, endMs: 50_000 },
    ]
    const newRanges = [
      { startMs: 25_000, endMs: 35_000 },
      { startMs: 60_000, endMs: 80_000 },
    ]
    const props = { recordingId: 23, preferredProfile: 'cut' }
    const { container, rerender } = render(
      <RecordingPlayer {...props} encodedAssets={[{ profile: 'cut', sizeBytes: 2, cut: true, keepRanges: oldRanges }]} />,
    )
    const oldVideo = container.querySelector('video')!
    setMediaProps(oldVideo, { currentTime: 0, duration: 30 })
    fireEvent.loadedMetadata(oldVideo)
    setMediaProps(oldVideo, { currentTime: 12, duration: 30 })
    fireEvent.pause(oldVideo)
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1))
    expect(fetchMock.mock.calls[0]![1]).toEqual(expect.objectContaining({ body: JSON.stringify({ positionMs: 32_000 }) }))

    rerender(
      <RecordingPlayer {...props} encodedAssets={[{ profile: 'cut', sizeBytes: 2, cut: true, keepRanges: newRanges }]} />,
    )
    const newVideo = container.querySelector('video')!
    // 別世代のファイルなので <video> ごと作り直される。
    expect(newVideo).not.toBe(oldVideo)
    setMediaProps(newVideo, { currentTime: 0, duration: 30 })
    fireEvent.loadedMetadata(newVideo)
    // 原本 32 s は新世代の keep（25-35 s）に含まれ、カット版の 7 s 目になる。
    expect(newVideo.currentTime).toBe(7)

    fetchMock.mockClear()
    setMediaProps(newVideo, { currentTime: 12, duration: 30 })
    fireEvent.pause(newVideo)
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1))
    // 旧世代の表なら 32_000。新世代の表: 12 s = 2 つ目の keep の 2 s 目 = 原本 62 s。
    expect(fetchMock.mock.calls[0]![1]).toEqual(expect.objectContaining({ body: JSON.stringify({ positionMs: 62_000 }) }))
  })
})

// issue #236（M7-3）: 設定メニュー内の値札。サイズが取れない資産でも
// プロファイル名を選択肢から隠さない。
describe('RecordingPlayer のサイズ常置（値札、issue #236）', () => {
  it('プロファイルが 1 つのとき、画質の選択肢にサイズを付ける', () => {
    const { container } = render(
      <RecordingPlayer recordingId={20} encodedAssets={[{ profile: 'h264', sizeBytes: 1_200_000 }]} />,
    )
    expect(radioTexts(openSubmenu(container, '画質'))).toEqual(['h2641.1 MB'])
  })

  it('プロファイルが 1 つで sizeBytes が省略されているとき、プロファイル名は出すがサイズは出さない（隠さない）', () => {
    const { container } = render(
      <RecordingPlayer recordingId={21} encodedAssets={[{ profile: 'h264' }]} />,
    )
    const menu = openSubmenu(container, '画質')
    expect(radioTexts(menu)).toEqual(['h264'])
    // 選択肢（プロファイル名）自体は必ず出る --- サイズが取れないことを理由に
    // 隠すと「機能しないコントロールは置かない」の逆（機能するコントロールを
    // 隠す）になる。
    expect(container.textContent).toContain('h264')
    expect(container.textContent).not.toMatch(/\d+(\.\d+)? (B|KB|MB|GB|TB)/)
    // video 自体は描かれる（プレイヤーが消えたわけではない）
    expect(container.querySelector('video')).not.toBeNull()
  })

  it('プロファイルが複数のとき、画質の各選択肢にサイズを付ける。サイズが無いものは名前だけになる', () => {
    const { container } = render(
      <RecordingPlayer
        recordingId={22}
        encodedAssets={[
          { profile: 'h264', sizeBytes: 500_000_000 },
          { profile: 'h265' },
        ]}
      />,
    )
    expect(radioTexts(openSubmenu(container, '画質'))).toEqual(['h264476.8 MB', 'h265'])
  })

  it('encoded 再生では原本リンクをプレイヤーの外に置く', () => {
    const { container } = render(
      <RecordingPlayer
        recordingId={25}
        encodedAssets={[{ profile: 'h264', sizeBytes: 100 }]}
      />,
    )
    // フィクスチャの原本 URL（`recordingMedia` が返す形）そのもので見る。
    expect(container.querySelector('a[href="/api/media/stores/takamatsu/recordings/25/file"]')).toBeNull()
  })

  // 選んだプロファイルの URL が API から返らない（encoded が空）ときは、video に空の src を渡さない。
  // React 19 は空の src を DOM に出さず、「ページを再取得しうる」という console.error を出す
  // （DOM だけでは区別できないので、警告で見る）。
  it('選んだプロファイルの URL が無ければ空の src を渡さず、React の空 src 警告を出さない', () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const { container } = render(
      <RecordingPlayer
        recordingId={26}
        encodedAssets={[{ profile: 'h264', sizeBytes: 100 }]}
        media={{ ...recordingMedia(26), encoded: [] }}
      />,
    )
    expect(container.querySelector('video')).not.toBeNull()
    const emptySrcWarnings = errorSpy.mock.calls.filter((args) =>
      args.some((arg) => typeof arg === 'string' && arg.includes('empty string')),
    )
    expect(emptySrcWarnings).toEqual([])
  })
})

// 定石の VOD プレイヤーは設定メニューにダウンロードを置かない。
describe('RecordingPlayer の設定メニューにダウンロードを置かない', () => {
  it('メニューのどの階層にもダウンロードが無く、プレイヤー内のリンクは 0 本', () => {
    const { container } = render(
      <RecordingPlayer
        recordingId={28}
        encodedAssets={[
          { profile: 'h264', sizeBytes: 100 },
          { profile: 'h265', sizeBytes: 200 },
        ]}
      />,
    )
    expect(openPlaybackSettings(container)).not.toHaveTextContent('ダウンロード')
    expect(openSubmenu(container, '画質')).not.toHaveTextContent('ダウンロード')
    expect(container.querySelectorAll('a')).toHaveLength(0)
  })
})

describe('RecordingPlayer の再生操作', () => {
  const asset = [{ profile: 'h264', sizeBytes: 123 }]

  it('native controls を外し、自前の再生操作とアクセシブルな seekbar を出す', () => {
    const { container, getByRole, queryByRole } = render(
      <RecordingPlayer recordingId={30} encodedAssets={asset} />,
    )

    expect(container.querySelector('video')).toHaveProperty('controls', false)
    expect(getByRole('slider', { name: 'シークバー' })).toHaveAttribute('aria-valuetext', '0:00 / 0:00')
    expect(getByRole('button', { name: '再生' })).toBeInTheDocument()
    expect(getByRole('button', { name: '再生設定' })).toBeInTheDocument()
    expect(queryByRole('button', { name: 'ピクチャーインピクチャー' })).not.toBeInTheDocument()
    expect(queryByRole('combobox', { name: '再生速度' })).not.toBeInTheDocument()
  })

  // 速度は「この録画をどう見るか」ではなく「自分がどう見るか」の好みなので、
  // 自前メニューの変更を保存し、録画をまたいでも保つ
  // （docs/frontend/design.md §個人化）。
  it('メニューで選んだ速度を保存し、別の録画でも video に適用する', () => {
    const { container, rerender } = render(
      <RecordingPlayer recordingId={30} encodedAssets={asset} />,
    )
    let video = container.querySelector('video')!
    const speeds = openSubmenu(container, '再生速度')
    expect(radioTexts(speeds)).toEqual(['0.5x', '0.75x', '標準', '1.25x', '1.5x', '1.75x', '2x'])
    const selectedSpeed = within(speeds).getByRole('menuitemradio', { name: '1.5x' })
    selectedSpeed.focus()
    expect(selectedSpeed).toHaveFocus()
    fireEvent.click(selectedSpeed)

    expect(container.querySelector('[data-testid="playback-settings"]')).not.toBeInTheDocument()
    expect(container.querySelector('button[aria-label="再生設定"]')).toHaveFocus()

    expect(localStorage.getItem('rokuban:playback-rate')).toBe('1.5')
    expect(video.defaultPlaybackRate).toBe(1.5)

    rerender(<RecordingPlayer recordingId={31} encodedAssets={asset} />)

    video = container.querySelector('video')!
    expect(video.playbackRate).toBe(1.5)
    expect(video.defaultPlaybackRate).toBe(1.5)
  })

  it('保存済みの速度は開いた直後から video に効く', () => {
    localStorage.setItem('rokuban:playback-rate', '2')
    const { container } = render(
      <RecordingPlayer recordingId={32} encodedAssets={asset} />,
    )

    expect(container.querySelector('video')!.playbackRate).toBe(2)
    expect(container.querySelector('video')!.defaultPlaybackRate).toBe(2)
  })

  it('自前のボタンと設定が video の再生状態へ反映される', () => {
    const { container, getByRole, rerender } = render(
      <RecordingPlayer recordingId={32} encodedAssets={asset} />,
    )
    const video = container.querySelector('video')!
    const play = vi.spyOn(video, 'play').mockResolvedValue()
    const pause = vi.spyOn(video, 'pause').mockImplementation(() => {})
    const subtitleTrack = { kind: 'subtitles', mode: 'disabled', cues: null }
    Object.defineProperty(video, 'textTracks', { value: [subtitleTrack], configurable: true })

    fireEvent.click(getByRole('button', { name: '再生' }))
    expect(play).toHaveBeenCalledOnce()
    fireEvent.play(video)
    setMediaProps(video, { paused: false })
    expect(getByRole('button', { name: '一時停止' })).toBeInTheDocument()
    fireEvent.click(getByRole('button', { name: '一時停止' }))
    expect(pause).toHaveBeenCalledOnce()

    fireEvent.click(getByRole('button', { name: 'ミュート' }))
    expect(video.muted).toBe(true)
    expect(getByRole('button', { name: 'ミュート解除' })).toBeInTheDocument()
    fireEvent.change(getByRole('slider', { name: '音量' }), { target: { value: '0.25' } })
    expect(video.volume).toBe(0.25)

    // スマホにミュート / 音量を置かない（端末の音量ボタンで足りる）ので、メニューには無い。
    const settings = openPlaybackSettings(container)
    expect(within(settings).queryByRole('slider', { name: '音量' })).toBeNull()
    expect(within(settings).queryByRole('button', { name: /ミュート/ })).toBeNull()
    expect(settings.querySelector('select, input')).toBeNull()
    // 2 択はスイッチ（menuitemcheckbox）。押しても閉じず、状態がスイッチと CC に戻る。
    const subtitleSwitch = within(settings).getByRole('menuitemcheckbox', { name: '字幕' })
    expect(subtitleSwitch).toHaveAttribute('aria-checked', 'false')
    fireEvent.click(subtitleSwitch)
    expect(subtitleTrack.mode).toBe('showing')
    expect(within(settings).getByRole('menuitemcheckbox', { name: '字幕' })).toHaveAttribute('aria-checked', 'true')
    expect(getByRole('button', { name: '字幕' })).toHaveAttribute('aria-pressed', 'true')
    // バーの CC はメニューの字幕スイッチと同じ操作。
    fireEvent.click(getByRole('button', { name: '字幕' }))
    expect(subtitleTrack.mode).toBe('disabled')
    expect(getByRole('button', { name: '字幕' })).toHaveAttribute('aria-pressed', 'false')
    // 3 択以上は「›」で下の階層。選ぶと video に効き、メニューは閉じる。
    fireEvent.click(within(openSubmenu(container, '再生速度')).getByRole('menuitemradio', { name: '2x' }))
    expect(video.playbackRate).toBe(2)
    expect(container.querySelector('[data-testid="playback-settings"]')).toBeNull()

    rerender(<RecordingPlayer recordingId={32} encodedAssets={asset} />)
    expect(container.querySelector('video')).toBe(video)
  })

  it('PiP はブラウザが対応するときだけ表示し、クリックで video に要求する', () => {
    const previous = Object.getOwnPropertyDescriptor(document, 'pictureInPictureEnabled')
    Object.defineProperty(document, 'pictureInPictureEnabled', { value: true, configurable: true })
    try {
      const { container, getByRole } = render(
        <RecordingPlayer recordingId={32} encodedAssets={asset} />,
      )
      const video = container.querySelector('video')!
      const requestPictureInPicture = vi.fn().mockResolvedValue(undefined)
      Object.defineProperty(video, 'requestPictureInPicture', { value: requestPictureInPicture })
      fireEvent.click(getByRole('button', { name: 'ピクチャーインピクチャー' }))
      expect(requestPictureInPicture).toHaveBeenCalledOnce()
      // スマホのシートの PiP 行（md 以上では CSS で隠れる）。
      const settings = openPlaybackSettings(container)
      fireEvent.click(within(settings).getByRole('menuitem', { name: 'ピクチャー・イン・ピクチャー' }))
      expect(requestPictureInPicture).toHaveBeenCalledTimes(2)
    } finally {
      if (previous) Object.defineProperty(document, 'pictureInPictureEnabled', previous)
      else Reflect.deleteProperty(document, 'pictureInPictureEnabled')
    }
  })

  it('完了録画のバーから視聴状態を PUT / DELETE し、未完了録画では隠す', () => {
    const putWatched = vi.fn()
    const deleteWatched = vi.fn()
    const { getByRole, queryByRole, rerender } = render(
      <RecordingPlayer
        recordingId={32}
        encodedAssets={asset}
        showWatched
        putWatched={putWatched}
        deleteWatched={deleteWatched}
      />,
    )
    // 固定の名前 + aria-pressed のトグル（名前は状態で入れ替えない）。
    const toggle = getByRole('button', { name: '視聴済み' })
    expect(toggle).toHaveAttribute('aria-pressed', 'false')
    fireEvent.click(toggle)
    expect(putWatched).toHaveBeenCalledOnce()

    rerender(
      <RecordingPlayer
        recordingId={32}
        encodedAssets={asset}
        showWatched
        watched
        putWatched={putWatched}
        deleteWatched={deleteWatched}
      />,
    )
    expect(getByRole('button', { name: '視聴済み' })).toHaveAttribute('aria-pressed', 'true')
    fireEvent.click(getByRole('button', { name: '視聴済み' }))
    expect(deleteWatched).toHaveBeenCalledOnce()

    rerender(<RecordingPlayer recordingId={32} encodedAssets={asset} />)
    expect(queryByRole('button', { name: '視聴済み' })).not.toBeInTheDocument()
  })

  it('矢印キーで 10 秒、J/L で 30 秒移動する', () => {
    const { container } = render(<RecordingPlayer recordingId={31} encodedAssets={asset} />)
    const video = container.querySelector('video')!
    setMediaProps(video, { currentTime: 60, duration: 100 })

    fireEvent.keyDown(window, { key: 'ArrowLeft' })
    expect(video.currentTime).toBe(50)
    fireEvent.keyDown(window, { key: 'ArrowRight' })
    expect(video.currentTime).toBe(60)
    fireEvent.keyDown(window, { key: 'j' })
    expect(video.currentTime).toBe(30)
    fireEvent.keyDown(window, { key: 'L' })
    expect(video.currentTime).toBe(60)
  })

  it('メタデータ読み込み前の前進キーで currentTime を壊さない', () => {
    const { container } = render(<RecordingPlayer recordingId={32} encodedAssets={asset} />)
    const video = container.querySelector('video')!
    setMediaProps(video, { currentTime: 10, duration: Number.NaN })

    fireEvent.keyDown(window, { key: 'ArrowRight' })

    expect(video.currentTime).toBe(20)
  })

  it('0〜9 キーで再生時間の 10% 単位へ移動する', () => {
    const { container } = render(<RecordingPlayer recordingId={32} encodedAssets={asset} />)
    const video = container.querySelector('video')!
    setMediaProps(video, { currentTime: 10, duration: 200 })

    fireEvent.keyDown(window, { key: '7' })

    expect(video.currentTime).toBe(140)
  })

  it('入力欄とボタンではページキーを処理せず、video では処理する', () => {
    const { container } = render(
      <div>
        <input aria-label="検索" />
        <RecordingPlayer recordingId={33} encodedAssets={asset} />
      </div>,
    )
    const video = container.querySelector('video')!
    const input = container.querySelector('input')!
    setMediaProps(video, { currentTime: 50, duration: 100 })

    fireEvent.keyDown(input, { key: 'ArrowRight' })
    expect(video.currentTime).toBe(50)
    fireEvent.keyDown(video, { key: 'ArrowRight' })
    expect(video.currentTime).toBe(60)
    fireEvent.keyDown(container.querySelector('button[aria-label="再生"]')!, { key: 'ArrowRight' })
    expect(video.currentTime).toBe(60)
  })

  it('seekbar の矢印キーは一度だけシークし、aria 時刻を更新する', () => {
    const { container, getByRole } = render(<RecordingPlayer recordingId={33} encodedAssets={asset} />)
    const video = container.querySelector('video')!
    setMediaProps(video, { currentTime: 50, duration: 100 })
    fireEvent.loadedMetadata(video)

    const slider = getByRole('slider', { name: 'シークバー' })
    fireEvent.keyDown(slider, { key: 'ArrowRight' })

    expect(video.currentTime).toBe(60)
    expect(slider).toHaveAttribute('aria-valuenow', '60')
    expect(slider).toHaveAttribute('aria-valuetext', '1:00 / 1:40')
  })

  it('Space と M は video 上で往復し、F とボタンで同じコンテナを全画面にする', () => {
    const { container } = render(<RecordingPlayer recordingId={34} encodedAssets={asset} />)
    const video = container.querySelector('video')!
    const play = vi.spyOn(video, 'play').mockResolvedValue()
    const pause = vi.spyOn(video, 'pause').mockImplementation(() => {})
    const requestFullscreen = vi.fn(() => Promise.resolve())
    const playerFrame = container.querySelector('[data-testid="recording-player-frame"]')!
    Object.defineProperty(playerFrame, 'requestFullscreen', { value: requestFullscreen })

    fireEvent.keyDown(video, { key: ' ' })
    Object.defineProperty(video, 'paused', { value: false, writable: true, configurable: true })
    fireEvent.keyDown(video, { key: ' ' })
    fireEvent.keyDown(video, { key: 'm' })
    fireEvent.keyDown(video, { key: 'm' })
    fireEvent.keyDown(window, { key: 'F' })
    fireEvent.click(container.querySelector('button[aria-label="全画面表示"]')!)

    expect(play).toHaveBeenCalledOnce()
    expect(pause).toHaveBeenCalledOnce()
    expect(video.muted).toBe(false)
    expect(requestFullscreen).toHaveBeenCalledTimes(2)
  })

  it('要素全画面が無い Safari では video.webkitEnterFullscreen に落ちる', () => {
    const { container } = render(<RecordingPlayer recordingId={34} encodedAssets={asset} />)
    const video = container.querySelector('video')!
    const frame = container.querySelector('[data-testid="recording-player-frame"]')!
    const enterFullscreen = vi.fn()
    Object.defineProperty(frame, 'requestFullscreen', { value: undefined, configurable: true })
    Object.defineProperty(video, 'webkitEnterFullscreen', { value: enterFullscreen, configurable: true })

    fireEvent.keyDown(window, { key: 'f' })

    expect(enterFullscreen).toHaveBeenCalledOnce()
  })

  it('修飾キー付きのブラウザ・OS ショートカットを横取りしない', () => {
    const { container } = render(<RecordingPlayer recordingId={35} encodedAssets={asset} />)
    const video = container.querySelector('video')!
    const requestFullscreen = vi.fn(() => Promise.resolve())
    Object.defineProperty(video, 'requestFullscreen', { value: requestFullscreen })
    setMediaProps(video, { currentTime: 50, duration: 100 })

    fireEvent.keyDown(window, { key: 'f', metaKey: true })
    fireEvent.keyDown(window, { key: 'ArrowRight', ctrlKey: true })
    fireEvent.keyDown(window, { key: 'm', altKey: true })

    expect(requestFullscreen).not.toHaveBeenCalled()
    expect(video.currentTime).toBe(50)
    expect(video.muted).toBe(false)
  })
})

describe('RecordingPlayer の終端カードの自動遷移', () => {
  const asset = [{ profile: 'h264', sizeBytes: 123 }]
  const nextEpisode = { id: 42, title: '次の回', startAt: '2026-01-01T00:00:00Z', thumbnailUrl: '' }

  /** 終端カードは Link を含むので、ルーターの中で描く。ルーターは非同期に出るため、video を待ってから偽タイマーにする。 */
  async function renderEnded(ui: ReactElement) {
    const view = renderInRouter(ui)
    await waitFor(() => expect(view.container.querySelector('video')).not.toBeNull())
    vi.useFakeTimers()
    fireEvent.ended(view.container.querySelector('video')!)
    return view
  }

  it('終端から 3 秒後に次の録画へ 1 回だけ進む', async () => {
    stubSuccessfulAPI()
    const onNavigate = vi.fn()
    await renderEnded(
      <RecordingPlayer recordingId={31} encodedAssets={asset} nextEpisode={nextEpisode} onNavigateToRecording={onNavigate} />,
    )

    act(() => vi.advanceTimersByTime(2999))
    expect(onNavigate).not.toHaveBeenCalled()
    act(() => vi.advanceTimersByTime(1))

    expect(onNavigate).toHaveBeenCalledOnce()
    expect(onNavigate).toHaveBeenCalledWith(42, true)
  })

  it('待っている間に遷移先の関数を差し替えると新しい方だけが、元の時刻に呼ばれる', async () => {
    stubSuccessfulAPI()
    const before = vi.fn()
    const after = vi.fn()
    /** 親が遷移先の関数を差し替える（ボタンは差し替えの起点。アプリで親が再描画されるのと同じ経路）。 */
    function Host() {
      const [navigate, setNavigate] = useState<ComponentProps<typeof RecordingPlayerBase>['onNavigateToRecording']>(() => before)
      return (
        <>
          <button type="button" onClick={() => setNavigate(() => after)}>差し替え</button>
          <RecordingPlayer recordingId={31} encodedAssets={asset} nextEpisode={nextEpisode} onNavigateToRecording={navigate} />
        </>
      )
    }
    const { getByRole } = await renderEnded(<Host />)

    act(() => vi.advanceTimersByTime(2000))
    fireEvent.click(getByRole('button', { name: '差し替え' }))
    act(() => vi.advanceTimersByTime(999))
    expect(after).not.toHaveBeenCalled()
    act(() => vi.advanceTimersByTime(1))

    expect(before).not.toHaveBeenCalled()
    expect(after).toHaveBeenCalledOnce()
    expect(after).toHaveBeenCalledWith(42, true)
  })
})

describe('RecordingPlayer の selectedProfile 導出', () => {
  it('preferredProfile が資産にあれば、それを既定値に選ぶ', () => {
    const { container } = render(
      <RecordingPlayer
        recordingId={39}
        preferredProfile="h265"
        encodedAssets={[
          { profile: 'h264', sizeBytes: 100 },
          { profile: 'h265', sizeBytes: 200 },
        ]}
      />,
    )

    const menu = openPlaybackSettings(container)
    expect(within(menu).getByRole('menuitem', { name: '画質' })).toHaveAccessibleDescription(/h265/)
    expect(
      within(openSubmenu(container, '画質')).getByRole('menuitemradio', { checked: true }),
    ).toHaveTextContent('h265')
    expect(container.querySelector('video')?.src).toContain('profile=h265')
  })

  it('選択中プロファイルが encodedAssets から消えたら先頭へフォールバックする', () => {
    const { container, rerender } = render(
      <RecordingPlayer
        recordingId={40}
        encodedAssets={[
          { profile: 'h264', sizeBytes: 100 },
          { profile: 'h265', sizeBytes: 200 },
        ]}
      />,
    )
    selectProfile(container, 'h265')
    expect(container.querySelector('video')?.src).toContain('profile=h265')

    // 選択中だった h265 が資産一覧から消える（新しいエンコードが完了して古い
    // 派生物が消えた等）。h264_low を足して選択肢が 2 つのまま残る形にし、
    // 選択肢が引き続き出ることを確かめつつフォールバック先を見る。
    rerender(
      <RecordingPlayer
        recordingId={40}
        encodedAssets={[
          { profile: 'h264', sizeBytes: 100 },
          { profile: 'h264_low', sizeBytes: 50 },
        ]}
      />,
    )

    expect(container.querySelector('video')?.src).toContain('profile=h264')
    const options = within(openSubmenu(container, '画質')).getAllByRole('menuitemradio')
    expect(options.map((el) => [el.textContent, el.getAttribute('aria-checked')])).toEqual([
      ['h264100 B', 'true'],
      ['h264_low50 B', 'false'],
    ])
  })
})

// 再生設定は動画サービスの定石に寄せた行リスト。位置（歯車の真上・画面下のシート）は
// jsdom で測れないので web/e2e/chapters.mjs ⑦⑧ が見る。ここは役割とキーボードだけ。
describe('RecordingPlayer の設定メニュー（行リスト）', () => {
  const assets = [
    { profile: 'h264', sizeBytes: 100 },
    { profile: 'h265', sizeBytes: 200 },
  ]
  const chapters = [{ startMs: 30_000, endMs: 40_000, label: 'CM', cut: true }]

  it('行は CM を飛ばす / 字幕 / 再生速度 / 画質で、› の行は同じ枠の中身を差し替える', () => {
    const { container } = render(<RecordingPlayer recordingId={60} encodedAssets={assets} chapters={chapters} />)
    const menu = openPlaybackSettings(container)
    expect(menu).toHaveAttribute('role', 'menu')
    expect(
      Array.from(menu.querySelectorAll('[role^="menuitem"]'))
        // PiP 行は pictureInPictureEnabled が偽の jsdom では出ない。
        .map((el) => `${el.getAttribute('role')}:${el.getAttribute('aria-label') ?? el.textContent}`),
    ).toEqual([
      'menuitemcheckbox:CM を飛ばす',
      'menuitemcheckbox:字幕',
      'menuitem:再生速度',
      'menuitem:画質',
    ])
    expect(within(menu).getByRole('menuitem', { name: '再生速度' })).toHaveAccessibleDescription('標準')

    fireEvent.click(within(menu).getByRole('menuitem', { name: '画質' }))
    const quality = container.querySelector<HTMLElement>('[data-testid="playback-settings"]')!
    expect(quality).toBe(menu)
    expect(within(quality).queryByRole('menuitem', { name: '再生速度' })).toBeNull()
    expect(within(quality).getByRole('menuitem', { name: '戻る（画質）' })).toBeInTheDocument()
    fireEvent.click(within(quality).getByRole('menuitem', { name: '戻る（画質）' }))
    expect(within(menu).getByRole('menuitem', { name: '再生速度' })).toBeInTheDocument()
  })

  it('CM を飛ばすスイッチは端末の好みとして保存する', () => {
    const { container } = render(<RecordingPlayer recordingId={61} encodedAssets={assets} chapters={chapters} />)
    const toggle = within(openPlaybackSettings(container)).getByRole('menuitemcheckbox', { name: 'CM を飛ばす' })
    const before = toggle.getAttribute('aria-checked')
    fireEvent.click(toggle)
    expect(toggle).toHaveAttribute('aria-checked', before === 'true' ? 'false' : 'true')
  })

  it('矢印キーで行を移り、Esc で 1 段戻り、もう一度 Esc で閉じて歯車にフォーカスを戻す', async () => {
    const { container, getByRole } = render(
      <RecordingPlayer recordingId={62} encodedAssets={assets} chapters={chapters} />,
    )
    const menu = openPlaybackSettings(container)
    await waitFor(() => expect(document.activeElement).toBe(within(menu).getByRole('menuitemcheckbox', { name: 'CM を飛ばす' })))
    fireEvent.keyDown(document.activeElement!, { key: 'ArrowDown' })
    expect(document.activeElement).toBe(within(menu).getByRole('menuitemcheckbox', { name: '字幕' }))
    fireEvent.keyDown(document.activeElement!, { key: 'ArrowUp' })
    fireEvent.keyDown(document.activeElement!, { key: 'ArrowUp' })
    expect(document.activeElement).toBe(within(menu).getByRole('menuitem', { name: '画質' }))
    // → で下の階層へ入ると選択中の選択肢にフォーカスが移る。
    fireEvent.keyDown(document.activeElement!, { key: 'ArrowRight' })
    await waitFor(() => expect(document.activeElement).toHaveAttribute('aria-checked', 'true'))
    expect(document.activeElement).toHaveAttribute('role', 'menuitemradio')
    fireEvent.keyDown(document.activeElement!, { key: 'Escape' })
    await waitFor(() => expect(document.activeElement).toBe(within(menu).getByRole('menuitem', { name: '画質' })))
    fireEvent.keyDown(document.activeElement!, { key: 'Escape' })
    expect(container.querySelector('[data-testid="playback-settings"]')).toBeNull()
    expect(document.activeElement).toBe(getByRole('button', { name: '再生設定' }))
  })

  it('時刻の横にいまのチャプター名を出す（区間の隙間は本編）', () => {
    const { container, getByTestId } = render(
      <RecordingPlayer recordingId={63} encodedAssets={assets} chapters={chapters} />,
    )
    const video = container.querySelector('video')!
    setMediaProps(video, { currentTime: 35, duration: 120 })
    fireEvent.timeUpdate(video)
    expect(getByTestId('playback-chapter')).toHaveTextContent('· CM')
    setMediaProps(video, { currentTime: 50, duration: 120 })
    fireEvent.timeUpdate(video)
    expect(getByTestId('playback-chapter')).toHaveTextContent('· 本編')
  })

  it('チャプター名から見るためのチャプター一覧を開き、行で飛ぶ（編集フォームは開かない・全画面を抜けない）', async () => {
    const exitFullscreen = vi.fn().mockResolvedValue(undefined)
    Object.defineProperty(document, 'exitFullscreen', { value: exitFullscreen, configurable: true })
    try {
      const { container, getByTestId, getByRole } = render(
        <RecordingPlayer
          recordingId={65}
          encodedAssets={assets}
          chapters={chapters}
          chapterVersion="auto:1"
          onSaveChapters={vi.fn()}
          onResetChapters={vi.fn()}
        />,
      )
      const video = container.querySelector('video')!
      setMediaProps(video, { currentTime: 35, duration: 120 })
      fireEvent.loadedMetadata(video)
      fireEvent.timeUpdate(video)
      fireEvent.click(getByTestId('playback-chapter'))
      const list = getByRole('menu', { name: 'チャプター' })
      const rows = within(list).getAllByRole('menuitemradio')
      // 区間の隙間は本編。時刻順に並び、いまの CM に印が付く。
      expect(rows.map((row) => [row.textContent, row.getAttribute('aria-checked')])).toEqual([
        ['0:00本編', 'false'],
        ['0:30CM', 'true'],
        ['0:40本編', 'false'],
      ])
      await waitFor(() => expect(document.activeElement).toBe(rows[1]))
      expect(list.querySelector('input, select, textarea, details')).toBeNull()
      expect(container.querySelector('[data-testid="chapter-edit-layout"]')).toBeNull()
      expect(exitFullscreen).not.toHaveBeenCalled()
      // 設定メニューとは同時に開かない。
      expect(container.querySelector('[data-testid="playback-settings"]')).toBeNull()

      fireEvent.click(requireValue(rows[2]))
      expect(video.currentTime).toBeCloseTo(1199.5 * FRAME_SECONDS, 12)
      expect(container.querySelector('[data-testid="chapter-list"]')).toBeNull()
      expect(document.activeElement).toBe(getByTestId('playback-chapter'))
    } finally {
      Reflect.deleteProperty(document, 'exitFullscreen')
    }
  })

  it('前後チャプターへの移動もフレーム中央へシークする', () => {
    const spans = [{ startMs: 2202, endMs: 2236, label: 'OP', cut: false }]
    const { container, getByRole } = render(
      <RecordingPlayer recordingId={70} encodedAssets={assets} chapters={spans} />,
    )
    const video = container.querySelector('video')!
    setMediaProps(video, { currentTime: 0, duration: 120 })
    fireEvent.loadedMetadata(video)

    fireEvent.click(getByRole('button', { name: '次のチャプター' }))
    expect(video.currentTime).toBeCloseTo(66.5 * FRAME_SECONDS, 12)

    setMediaProps(video, { currentTime: 3 })
    fireEvent.timeUpdate(video)
    fireEvent.click(getByRole('button', { name: '前のチャプター' }))
    expect(video.currentTime).toBeCloseTo(67.5 * FRAME_SECONDS, 12)
  })

  it('チャプター一覧も矢印キーで移り、Esc で閉じて名前のボタンにフォーカスを戻す。設定を開くと一覧は閉じ、一覧を開くと設定は閉じる', async () => {
    const { container, getByTestId, getByRole } = render(
      <RecordingPlayer recordingId={68} encodedAssets={assets} chapters={chapters} />,
    )
    const video = container.querySelector('video')!
    setMediaProps(video, { currentTime: 5, duration: 120 })
    fireEvent.loadedMetadata(video)
    fireEvent.click(getByTestId('playback-chapter'))
    const rows = within(getByRole('menu', { name: 'チャプター' })).getAllByRole('menuitemradio')
    await waitFor(() => expect(document.activeElement).toBe(rows[0]))
    fireEvent.keyDown(requireValue(rows[0]), { key: 'ArrowDown' })
    expect(document.activeElement).toBe(rows[1])
    fireEvent.keyDown(requireValue(rows[1]), { key: 'Escape' })
    expect(container.querySelector('[data-testid="chapter-list"]')).toBeNull()
    expect(document.activeElement).toBe(getByTestId('playback-chapter'))

    fireEvent.click(getByTestId('playback-chapter'))
    fireEvent.click(getByRole('button', { name: '再生設定' }))
    expect(container.querySelector('[data-testid="chapter-list"]')).toBeNull()
    expect(container.querySelector('[data-testid="playback-settings"]')).not.toBeNull()

    fireEvent.click(getByTestId('playback-chapter'))
    expect(container.querySelector('[data-testid="playback-settings"]')).toBeNull()
    expect(container.querySelector('[data-testid="chapter-list"]')).not.toBeNull()
  })

  it('チャプターが無い録画ではチャプター名（と ›）を出さない', () => {
    const { queryByTestId } = render(<RecordingPlayer recordingId={69} encodedAssets={assets} chapters={[]} />)
    expect(queryByTestId('playback-chapter')).toBeNull()
  })

  it('操作の幕を押すと、タッチは操作を閉じるだけ（再生は切り替えない）、マウスは再生 / 一時停止する', () => {
    const { container } = render(<RecordingPlayer recordingId={66} encodedAssets={assets} />)
    const video = container.querySelector('video')!
    const play = vi.spyOn(video, 'play').mockResolvedValue()
    const scrim = container.querySelector<HTMLElement>('[data-testid="player-controls"]')!
    fireEvent.pointerDown(scrim, { pointerType: 'touch' })
    fireEvent.click(scrim)
    expect(play).not.toHaveBeenCalled()
    fireEvent.pointerDown(scrim, { pointerType: 'mouse' })
    fireEvent.click(scrim)
    expect(play).toHaveBeenCalledOnce()
  })

  // DOM 順（= Tab 順）はデスクトップの見た目に合わせる。スマホの中央の並びは CSS の order。
  // 実ブラウザの Tab 順と位置は web/e2e/chapters.mjs ①-a が見る。
  it('再生と前後チャプターの DOM 順はデスクトップの見た目「再生 → 前 → 次」', () => {
    const { getByTestId } = render(
      <RecordingPlayer recordingId={67} encodedAssets={assets} chapters={chapters} />,
    )
    expect(
      within(getByTestId('chapter-navigation'))
        .getAllByRole('button')
        .map((button) => button.getAttribute('aria-label')),
    ).toEqual(['再生', '前のチャプター', '次のチャプター'])
  })

  it('タッチで映像を叩くと操作を出すだけで、再生は中央のボタンで始める', () => {
    const { container } = render(<RecordingPlayer recordingId={64} encodedAssets={assets} />)
    const video = container.querySelector('video')!
    const play = vi.spyOn(video, 'play').mockResolvedValue()
    fireEvent.pointerDown(video, { pointerType: 'touch' })
    fireEvent.click(video)
    expect(play).not.toHaveBeenCalled()
    fireEvent.pointerDown(video, { pointerType: 'mouse' })
    fireEvent.click(video)
    expect(play).toHaveBeenCalledOnce()
  })
})

describe('RecordingPlayer のシークプレビュー', () => {
  // タイルが 404 の録画でプレビューが出ないこと・ホバー位置の正しさは jsdom では
  // 測れない（getBoundingClientRect が 0 を返し、位置の計算まで進まない）。
  // web/e2e/seek-tiles.mjs の ①〜⑦ が実ブラウザで判定する。
  // 幅 0 のままだと操作バーは位置を求められず、タイルの問い合わせまで進まない。
  const withSeekbarWidth = (seekbar: HTMLElement) => {
    vi.spyOn(seekbar, 'getBoundingClientRect').mockReturnValue({
      left: 0, right: 200, top: 0, bottom: 20, width: 200, height: 20, x: 0, y: 0, toJSON: () => ({}),
    } as DOMRect)
    return seekbar
  }
  it('帯の上のマウス移動でタイル画像の問い合わせを始める（映像の上では始めない）', () => {
    const { container, getByTestId } = render(
      <RecordingPlayer recordingId={92} encodedAssets={[{ profile: 'h264', sizeBytes: 123 }]} />,
    )
    const video = container.querySelector('video')!
    setMediaProps(video, { duration: 1800 })
    fireEvent.loadedMetadata(video)

    fireEvent.pointerMove(video, { pointerType: 'mouse', clientX: 100 })
    expect(container.querySelector('img[src*="/seek-tiles"]')).toBeNull()

    fireEvent.pointerMove(withSeekbarWidth(getByTestId('seek-scrub')), { pointerType: 'mouse', clientX: 100 })
    const probe = container.querySelector('img[src*="/seek-tiles"]')
    expect(probe?.getAttribute('src')).toBe('/api/media/recordings/92/seek-tiles?fixture=1')
  })

  it('pointercancel はドラッグ開始位置へ戻し、キャンセル座標へシークしない', () => {
    const { container, getByTestId } = render(
      <RecordingPlayer recordingId={92} encodedAssets={[{ profile: 'h264', sizeBytes: 123 }]} />,
    )
    const video = container.querySelector('video')!
    setMediaProps(video, { currentTime: 10, duration: 100 })
    fireEvent.loadedMetadata(video)
    setMediaProps(video, { currentTime: 10 })
    const seekbar = getByTestId('seek-scrub')
    vi.spyOn(seekbar, 'getBoundingClientRect').mockReturnValue({
      left: 0,
      right: 100,
      top: 0,
      bottom: 20,
      width: 100,
      height: 20,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    } as DOMRect)

    fireEvent.pointerDown(seekbar, { pointerId: 1, pointerType: 'mouse', clientX: 20 })
    expect(video.currentTime).toBe(20)
    fireEvent.pointerMove(seekbar, { pointerId: 1, pointerType: 'mouse', clientX: 70 })
    expect(video.currentTime).toBe(70)

    fireEvent.pointerCancel(seekbar, { pointerId: 1, pointerType: 'mouse', clientX: 95 })

    expect(video.currentTime).toBe(10)
    fireEvent.pointerMove(seekbar, { pointerId: 1, pointerType: 'mouse', clientX: 60 })
    expect(video.currentTime).toBe(10)

    fireEvent.pointerDown(seekbar, { pointerId: 2, pointerType: 'mouse', clientX: 20 })
    fireEvent.pointerMove(seekbar, { pointerId: 2, pointerType: 'mouse', clientX: 70 })
    fireEvent.pointerUp(seekbar, { pointerId: 2, pointerType: 'mouse', clientX: 85 })

    expect(video.currentTime).toBe(85)
  })

  it('カット版でも keepRanges があればタイル画像の問い合わせを始める', () => {
    const { container, getByTestId } = render(
      <RecordingPlayer
        recordingId={93}
        preferredProfile="cut"
        encodedAssets={[
          {
            profile: 'cut',
            sizeBytes: 123,
            cut: true,
            keepRanges: [
              { startMs: 0, endMs: 30_000 },
              { startMs: 40_000, endMs: 120_000 },
            ],
          },
        ]}
      />,
    )
    setMediaProps(container.querySelector('video')!, { duration: 110 })
    fireEvent.loadedMetadata(container.querySelector('video')!)

    fireEvent.pointerMove(withSeekbarWidth(getByTestId('seek-scrub')), { pointerType: 'mouse', clientX: 100 })

    expect(container.querySelector('img[src*="/seek-tiles"]')?.getAttribute('src')).toBe(
      '/api/media/recordings/93/seek-tiles?fixture=1',
    )
  })

  it('カット版でも keepRanges が空ならタイル画像を問い合わせない', () => {
    const { container, getByTestId } = render(
      <RecordingPlayer
        recordingId={94}
        preferredProfile="cut"
        encodedAssets={[{ profile: 'cut', sizeBytes: 123, cut: true, keepRanges: [] }]}
      />,
    )
    setMediaProps(container.querySelector('video')!, { duration: 110 })
    fireEvent.loadedMetadata(container.querySelector('video')!)

    fireEvent.pointerMove(withSeekbarWidth(getByTestId('seek-scrub')), { pointerType: 'mouse', clientX: 100 })

    expect(container.querySelector('img[src*="/seek-tiles"]')).toBeNull()
  })

  it('録画を切り替えると帯の再生済み割合を前の録画から持ち越さない', () => {
    const asset = [{ profile: 'h264', sizeBytes: 123 }]
    const { container, getByTestId, rerender } = render(
      <RecordingPlayer recordingId={94} encodedAssets={asset} />,
    )
    const fill = () => (getByTestId('seek-scrub').firstElementChild!.firstElementChild as HTMLElement).style.width
    const video = container.querySelector('video')!
    setMediaProps(video, { duration: 100, currentTime: 40 })
    fireEvent.timeUpdate(video)
    expect(fill()).toBe('40%')

    // 親は key を付けないので同じインスタンスのまま録画だけが変わる。
    rerender(<RecordingPlayer recordingId={95} encodedAssets={asset} />)
    expect(fill()).toBe('0%')
  })

  it('タッチではタイルを取りに行かない（プレビューはマウスだけ）', () => {
    const { container, getByTestId } = render(
      <RecordingPlayer recordingId={93} encodedAssets={[{ profile: 'h264', sizeBytes: 123 }]} />,
    )
    setMediaProps(container.querySelector('video')!, { duration: 1800 })

    fireEvent.pointerMove(getByTestId('seek-scrub'), { pointerType: 'touch', clientX: 100 })
    expect(container.querySelector('img[src*="/seek-tiles"]')).toBeNull()
  })
})

describe('RecordingPlayer のチャプター', () => {
  const asset = [{ profile: 'h264', sizeBytes: 123 }]
  const cmSpan = { startMs: 10_000, endMs: 20_000, label: 'CM', cut: true }

  it('編集中の下書き編集を編集バーの区間名へ両方向に反映する', async () => {
    const baseProps = {
      recordingId: 1020,
      encodedAssets: asset,
      chapterVersion: 'v1',
      chapterEditing: true,
      onSaveChapters: () => Promise.resolve(),
      onResetChapters: () => {},
    }
    const cmView = await renderWithChapterEditor(<RecordingPlayer {...baseProps} chapters={[cmSpan]} />)
    const cmVideo = cmView.container.querySelector('video')!
    setMediaProps(cmVideo, { duration: 120, currentTime: 15, paused: true })
    fireEvent.loadedMetadata(cmVideo)
    fireEvent.timeUpdate(cmVideo)
    expect(cmView.getByTestId('chapter-edit-current-name')).toHaveTextContent('CM')
    fireEvent.click(cmView.getByRole('button', { name: '削除' }))
    expect(cmView.getByTestId('chapter-edit-current-name')).toHaveTextContent('本編')
    cmView.unmount()

    const mainView = await renderWithChapterEditor(<RecordingPlayer {...baseProps} chapters={[]} />)
    const mainVideo = mainView.container.querySelector('video')!
    setMediaProps(mainVideo, { duration: 120, currentTime: 15, paused: true })
    fireEvent.loadedMetadata(mainVideo)
    fireEvent.timeUpdate(mainVideo)
    expect(mainView.getByTestId('chapter-edit-current-name')).toHaveTextContent('本編')
    fireEvent.click(mainView.getByRole('button', { name: 'ここから最後まで切る' }))
    expect(mainView.getByTestId('chapter-edit-current-name')).toHaveTextContent('CM')
  })

  it('未取得または検出中は「チャプターを直す」を出さない', () => {
    const { container, queryByRole, rerender } = render(
      <RecordingPlayer
        recordingId={96}
        encodedAssets={asset}
        onSaveChapters={() => Promise.resolve()}
        onResetChapters={() => {}}
      />,
    )
    openPlaybackSettings(container)
    expect(queryByRole('menuitem', { name: 'チャプターを直す' })).toBeNull()

    rerender(
      <RecordingPlayer
        recordingId={96}
        encodedAssets={asset}
        chapters={[cmSpan]}
        chapterVersion="v1"
        chapterDetectionPending
        onSaveChapters={() => Promise.resolve()}
        onResetChapters={() => {}}
      />,
    )
    openPlaybackSettings(container)
    expect(queryByRole('menuitem', { name: 'チャプターを直す' })).toBeNull()
  })

  it('編集可能な通常版だけ設定メニューから編集モードへ入れる', () => {
    const enter = vi.fn()
    const { container, getByRole } = render(
      <RecordingPlayer
        recordingId={100}
        encodedAssets={asset}
        chapters={[cmSpan]}
        chapterVersion="v1"
        onEnterChapterEditing={enter}
        onSaveChapters={() => Promise.resolve()}
        onResetChapters={() => {}}
      />,
    )
    openPlaybackSettings(container)
    fireEvent.click(getByRole('menuitem', { name: 'チャプターを直す' }))
    expect(enter).toHaveBeenCalledOnce()
  })

  it('「チャプターを直す」で編集モードへ入ると、フォーカスは歯車へ戻らず本体（BODY）に落ちる', async () => {
    const enter = vi.fn()
    const { container, getByRole } = render(
      <RecordingPlayer
        recordingId={100}
        encodedAssets={asset}
        chapters={[cmSpan]}
        chapterVersion="v1"
        onEnterChapterEditing={enter}
        onSaveChapters={() => Promise.resolve()}
        onResetChapters={() => {}}
      />,
    )
    const menu = openPlaybackSettings(container)
    // メニューを開くとフォーカスは effect で項目へ入る。待たないと、下の BODY の期待が開いた直後から成り立って空虚になる。
    await waitFor(() => expect(menu.contains(document.activeElement)).toBe(true))
    fireEvent.click(getByRole('menuitem', { name: 'チャプターを直す' }))
    expect(enter).toHaveBeenCalledOnce()
    await act(async () => {})
    // 押した項目はメニューを閉じると DOM から外れ、編集画面側にフォーカスを移す処理が無いので BODY に落ちる。
    // 仕様として固定したのではなく、現状の行き先を固定している（歯車へ戻すなら、この期待を変える）。
    expect(document.activeElement).toBe(document.body)
  })

  it('cut版ではチャプター編集の入口を出さない', () => {
    const { container, queryByRole } = render(
      <RecordingPlayer
        recordingId={101}
        preferredProfile="cut"
        encodedAssets={[{ profile: 'cut', sizeBytes: 123, cut: true, keepRanges: [{ startMs: 0, endMs: 50_000 }] }]}
        chapters={[cmSpan]}
        chapterVersion="v1"
        onSaveChapters={() => Promise.resolve()}
        onResetChapters={() => {}}
      />,
    )
    openPlaybackSettings(container)
    expect(queryByRole('menuitem', { name: 'チャプターを直す' })).toBeNull()
  })

  it('編集モードではCM自動スキップと通常目盛りを止め、filmstrip操作を残す', async () => {
    const commandsRef = { current: null }
    const { container, queryByRole } = await renderWithChapterEditor(
      <RecordingPlayer
        recordingId={102}
        encodedAssets={asset}
        chapters={[cmSpan]}
        chapterVersion="v1"
        chapterEditing
        chapterEditorCommandsRef={commandsRef}
        onChapterEditorStatusChange={vi.fn()}
        onSaveChapters={() => Promise.resolve()}
        onResetChapters={() => {}}
      />,
    )
    const video = container.querySelector('video')!
    setMediaProps(video, { duration: 60, currentTime: 9.8, paused: false })
    fireEvent.loadedMetadata(video)
    setMediaProps(video, { currentTime: 10.1, paused: false })
    fireEvent.timeUpdate(video)
    expect(video.currentTime).toBe(10.1)
    expect(container.querySelector('[data-testid="chapter-marker"]')).toBeNull()
    expect(queryByRole('checkbox', { name: 'CM を飛ばす' })).toBeNull()
    expect(container.querySelector('[data-testid="chapter-filmstrip-boundary"]')).not.toBeNull()
  })

  it.each([
    ['最初', 5, 'ArrowRight', '前の境界', '次の境界', '0:20.000', 20.0033166667],
    ['最後', 25, 'ArrowLeft', '次の境界', '前の境界', '0:10.000', 10.0266833333],
  ] as const)('編集バーと矢印キーが同じ境界へ移り、%sの境界では外側へ移らない',
    async (_edge, start, inwardKey, outwardName, inwardName, destination, frameCenter) => {
      const { container, getByRole, getByTestId } = await renderWithChapterEditor(
        <RecordingPlayer
          recordingId={102}
          encodedAssets={asset}
          chapters={[cmSpan]}
          chapterVersion="v1"
          chapterEditing
          onSaveChapters={() => Promise.resolve()}
          onResetChapters={() => {}}
        />,
      )
      const video = container.querySelector('video')!
      setMediaProps(video, { duration: 60, paused: false })
      video.currentTime = start
      fireEvent.loadedMetadata(video)
      fireEvent.timeUpdate(video)
      const seek = vi.spyOn(video, 'currentTime', 'set')
      const pause = vi.spyOn(video, 'pause').mockImplementation(() => setMediaProps(video, { paused: true }))

      fireEvent.keyDown(document.body, { key: inwardKey })
      expect(seek).toHaveBeenCalledExactlyOnceWith(expect.closeTo(frameCenter, 8))
      expect(pause).toHaveBeenCalledOnce()
      expect(getByTestId('chapter-selected-boundary')).toHaveTextContent(destination)
      seek.mockClear()
      fireEvent.keyDown(document.body, { key: inwardKey })
      expect(seek).not.toHaveBeenCalled()

      const outward = getByRole('button', { name: outwardName })
      const inward = getByRole('button', { name: inwardName })
      expect(outward).toBeEnabled()
      expect(inward).toBeDisabled()
      fireEvent.click(outward)
      expect(outward).toBeDisabled()
      expect(inward).toBeEnabled()
      seek.mockClear()
      fireEvent.click(outward)
      expect(seek).not.toHaveBeenCalled()
      fireEvent.click(inward)
      expect(seek).toHaveBeenCalledExactlyOnceWith(expect.closeTo(frameCenter, 8))
      expect(getByTestId('chapter-selected-boundary')).toHaveTextContent(destination)
    },
  )

  it('自動スキップは直前位置が区間の手前のときだけ飛ばす', () => {
    const { container } = render(
      <RecordingPlayer recordingId={97} encodedAssets={asset} chapters={[cmSpan]} />,
    )
    const video = container.querySelector('video')!
    setMediaProps(video, { duration: 60, currentTime: 9.8, paused: false })
    fireEvent.timeUpdate(video)
    setMediaProps(video, { currentTime: 10.1, paused: false })
    fireEvent.timeUpdate(video)
    // 20000ms は frame 599 の中央へ写る（整数 ms のままだと 1 つ前のフレームが映る）。
    expect(video.currentTime).toBeCloseTo(599.5 * FRAME_SECONDS, 12)
  })

  it('自動スキップの着地点は動画の長さで頭打ちにする', () => {
    const { container } = render(
      <RecordingPlayer recordingId={971} encodedAssets={asset} chapters={[cmSpan]} />,
    )
    const video = container.querySelector('video')!
    setMediaProps(video, { duration: 20, currentTime: 9.8, paused: false })
    fireEvent.timeUpdate(video)
    setMediaProps(video, { currentTime: 10.1, paused: false })
    fireEvent.timeUpdate(video)
    expect(video.currentTime).toBe(20)
  })

  it('シークで区間の中に入ったときは飛ばさない', () => {
    const { container } = render(
      <RecordingPlayer recordingId={98} encodedAssets={asset} chapters={[cmSpan]} />,
    )
    const video = container.querySelector('video')!
    setMediaProps(video, { duration: 60, currentTime: 15, paused: false })
    fireEvent.seeked(video)
    setMediaProps(video, { currentTime: 15.1, paused: false })
    fireEvent.timeUpdate(video)
    expect(video.currentTime).toBe(15.1)
  })

  it('目盛りを区間の割合で描き、cut を testid の属性に出す', () => {
    const { container } = render(
      <RecordingPlayer recordingId={99} encodedAssets={asset} chapters={[cmSpan]} />,
    )
    const video = container.querySelector('video')!
    setMediaProps(video, { duration: 40, currentTime: 0 })
    fireEvent.loadedMetadata(video)
    const marker = container.querySelector('[data-testid="chapter-marker"]') as HTMLElement
    expect(marker.getAttribute('data-cut')).toBe('true')
    expect(marker.style.left).toBe('25%')
    expect(marker.style.width).toBe('25%')
  })
})

describe('RecordingPlayer のチャプター編集中速度', () => {
  it('通常速度を保ち、編集速度を保存して再入場時に復元する', () => {
    localStorage.setItem('rokuban:playback-rate', '1.5')
    localStorage.setItem('rokuban:chapter-edit-playback-rate', '1.75')
    const props = {
      recordingId: 102,
      encodedAssets: [{ profile: 'h264', sizeBytes: 100 }],
      chapters: [{ startMs: 10_000, endMs: 20_000, label: 'CM', cut: true }],
      chapterVersion: 'v1',
      onChapterEditorStatusChange: vi.fn(),
      onSaveChapters: () => Promise.resolve(),
      onResetChapters: () => {},
    }
    const { container, getByTestId, rerender } = render(
      <RecordingPlayer {...props} chapterEditing={false} />,
    )
    const video = container.querySelector('video')!
    expect(video.playbackRate).toBe(1.5)
    expect(video.defaultPlaybackRate).toBe(1.5)

    rerender(<RecordingPlayer {...props} chapterEditing />)
    expect(video.playbackRate).toBe(1.75)
    fireEvent.click(getByTestId('chapter-edit-playback-rate'))
    expect(video.playbackRate).toBe(2)
    fireEvent.rateChange(video)
    expect(localStorage.getItem('rokuban:chapter-edit-playback-rate')).toBe('2')
    expect(localStorage.getItem('rokuban:playback-rate')).toBe('1.5')

    rerender(<RecordingPlayer {...props} chapterEditing={false} />)
    expect(video.playbackRate).toBe(1.5)
    expect(video.defaultPlaybackRate).toBe(1.5)
    rerender(<RecordingPlayer {...props} chapterEditing />)
    expect(video.playbackRate).toBe(2)
    expect(video.defaultPlaybackRate).toBe(2)
    expect(localStorage.getItem('rokuban:playback-rate')).toBe('1.5')
  })

  async function renderEditing() {
    localStorage.setItem('rokuban:chapter-edit-playback-rate', '2')
    const { container, getByRole, getByTestId } = await renderWithChapterEditor(
      <RecordingPlayer
        recordingId={103}
        encodedAssets={[{ profile: 'h264', sizeBytes: 100 }]}
        chapters={[{ startMs: 10_000, endMs: 20_000, label: 'CM', cut: true }]}
        chapterVersion="v1"
        chapterEditing
        onSaveChapters={() => Promise.resolve()}
        onResetChapters={() => {}}
      />,
    )
    vi.useFakeTimers()
    const video = container.querySelector('video')!
    const pause = vi.spyOn(video, 'pause').mockImplementation(() => setMediaProps(video, { paused: true }))
    vi.spyOn(video, 'play').mockImplementation(() => {
      setMediaProps(video, { paused: false })
      return Promise.resolve()
    })
    // 境界 10 秒の前後再生は 7 秒から 13 秒で止まる。
    fireEvent.click(getByRole('button', { name: /前後3秒を再生/ }))
    expect(video.currentTime).toBe(7)
    expect(video.playbackRate).toBe(2)
    return { video, pause, getByRole, getByTestId }
  }

  it('前後再生中に速度を下げると、保険タイマーを新しい速度で測り直す', async () => {
    const { video, pause, getByTestId } = await renderEditing()
    fireEvent.click(getByTestId('chapter-edit-playback-rate'))
    expect(video.playbackRate).toBe(0.5)
    fireEvent.rateChange(video)

    // 開始時の 2x 基準（6/2+2=5 秒）の時刻では止まらない。
    await vi.advanceTimersByTimeAsync(5_000)
    expect(pause).not.toHaveBeenCalled()
    // 測り直した 6/0.5+2=14 秒の後には止まる。
    await vi.advanceTimersByTimeAsync(9_001)
    expect(pause).toHaveBeenCalledOnce()
  })

  it('前後再生中に再生が進まなくても、残り時間 + 2 秒後の保険タイマーで止める', async () => {
    const { video, pause } = await renderEditing()
    await vi.advanceTimersByTimeAsync(4_999)
    expect(pause).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(2)
    expect(pause).toHaveBeenCalledOnce()

    // 保険タイマーで止めた後は停止位置を持たない。再生中に停止位置を過ぎても止めない。
    setMediaProps(video, { currentTime: 14, paused: false })
    fireEvent.timeUpdate(video)
    expect(pause).toHaveBeenCalledOnce()
  })

  it('前後再生を押し直すと、前の保険タイマーを取り消して押し直しから測り直す', async () => {
    const { getByRole, pause } = await renderEditing()
    // 1 回目の保険タイマーは 5 秒後に来る。4 秒後に押し直すと、新しいタイマーは 9 秒後に来る。
    await vi.advanceTimersByTimeAsync(4_000)
    fireEvent.click(getByRole('button', { name: /前後3秒を再生/ }))
    await vi.advanceTimersByTimeAsync(4_999)
    expect(pause).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(2)
    expect(pause).toHaveBeenCalledOnce()
  })
})

describe('RecordingPlayer のカット版', () => {
  const chapters = [
    { startMs: 0, endMs: 15000, cut: true },
    { startMs: 60000, endMs: 75000, cut: true },
  ]

  it('cut の encoded を再生しているあいだは、チャプターの目盛り・一覧・編集 UI を出さない', () => {
    const { container, queryByText } = render(
      <RecordingPlayer
        recordingId={11}
        encodedAssets={[{ profile: 'cut', sizeBytes: 1, cut: true }]}
        chapters={chapters}
        chapterVersion="v1"
        onSaveChapters={async () => undefined}
        onResetChapters={() => undefined}
      />,
    )
    // duration を確定させても目盛りは出ない（「duration が来ていないだけ」と
    // 区別できるよう、対照のテストと同じ手順を踏む）。
    const video = container.querySelector('video')!
    setMediaProps(video, { duration: 1800, currentTime: 0 })
    fireEvent.loadedMetadata(video)
    expect(container.querySelectorAll('[data-testid="chapter-marker"]')).toHaveLength(0)
    // 編集 UI も出さない（境界は原本の ms で、カット版の軸には当てられない）。
    expect(container.querySelector('[data-testid="chapter-navigation"]')).toBeNull()
    expect(queryByText('前のチャプター')).toBeNull()
    expect(container.querySelector('[data-testid="chapter-source"]')).toBeNull()
  })

  it('cut でない encoded では同じ props でも チャプターを出す（対照）', () => {
    const { container, queryByRole } = render(
      <RecordingPlayer
        recordingId={12}
        encodedAssets={[{ profile: 'h264', sizeBytes: 1 }]}
        chapters={chapters}
        chapterVersion="v1"
        onSaveChapters={async () => undefined}
        onResetChapters={() => undefined}
      />,
    )
    const video = container.querySelector('video')!
    setMediaProps(video, { duration: 1800, currentTime: 0 })
    fireEvent.loadedMetadata(video)
    expect(container.querySelectorAll('[data-testid="chapter-marker"]')).toHaveLength(2)
    expect(queryByRole('button', { name: '前のチャプター' })).not.toBeNull()
  })

  it('cutStale のカット版にだけ「編集前の内容です」と作り直しを出す', () => {
    const onReencode = vi.fn()
    const { queryByText, rerender } = render(
      <RecordingPlayer
        recordingId={13}
        encodedAssets={[{ profile: 'cut', sizeBytes: 1, cut: true, cutStale: true }]}
        chapters={chapters}
        onReencode={onReencode}
      />,
    )
    expect(queryByText(/編集前の内容です/)).not.toBeNull()
    fireEvent.click(queryByText('作り直す')!)
    expect(onReencode).toHaveBeenCalledWith('cut')

    // 一致していれば（cutStale が偽なら）バナーを出さない。
    rerender(
      <RecordingPlayer
        recordingId={13}
        encodedAssets={[{ profile: 'cut', sizeBytes: 1, cut: true, cutStale: false }]}
        chapters={chapters}
        onReencode={onReencode}
      />,
    )
    expect(queryByText(/編集前の内容です/)).toBeNull()
  })
})

describe('RecordingPlayer の長さ未確定のシークバー', () => {
  it('duration 未確定でシークバーを押してもシークしない', () => {
    const { container, getByTestId } = render(
      <RecordingPlayer recordingId={92} encodedAssets={[{ profile: 'h264', sizeBytes: 123 }]} />,
    )
    const video = container.querySelector('video')!
    const set = vi.fn()
    Object.defineProperty(video, 'currentTime', { configurable: true, get: () => 42, set })
    const seekbar = getByTestId('seek-scrub')
    vi.spyOn(seekbar, 'getBoundingClientRect').mockReturnValue({ left: 0, right: 100, top: 0, bottom: 20, width: 100, height: 20, x: 0, y: 0, toJSON: () => ({}) } as DOMRect)
    fireEvent.pointerDown(seekbar, { pointerId: 1, pointerType: 'mouse', clientX: 70 })
    fireEvent.pointerUp(seekbar, { pointerId: 1, pointerType: 'mouse', clientX: 70 })
    expect(set).not.toHaveBeenCalled()
  })
})
