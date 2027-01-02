import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'
import { requireValue } from '@/test/require-value'
import {
  getGetCapabilitiesQueryKey,
  getGetEncodeQueueQueryKey,
  getGetRecordingChaptersQueryKey,
  getRecordingChapters,
} from '@/api/generated'
import type {
  Recording,
  RecordingChapters,
} from '@/api/generated'
import { getListRecordingTimelineQueryKey } from '@/api/generated'
import { recordingsQueryKeyPrefix } from '@/lib/events'
import { recordingDetailQueryKey } from '@/lib/recording-detail-cache'
import { recordingMedia } from '@/test/recording-media'
import {
  createFakeServer,
  expandKeepOriginalEditor,
  jsonResponse,
  openRecordingMenu,
  renderAt,
  sampleRecording,
  sampleRule,
  selectDetailTab,
  setMediaProps,
  stubViewport,
} from '@/test/recording-detail-page'
import { emitTsPlayerError, tsPlayerInstances } from '@/test/ts-player'

describe('RecordingDetailPage', () => {
  // 受け入れ基準: /recordings/{id} で録画単体が開き、再生・操作が機能する
  // （issue #232。issue #311 で一覧のインライン展開を廃止したため、ここが唯一の着地先）。
  it('原本とエンコード版のリンクは API が返した URL をそのまま使う', async () => {
    createFakeServer({
      recording: sampleRecording({ encodedAssets: [{ profile: 'web', sizeBytes: 500_000 }], sizeBytes: 1_000_000 }),
    })

    await renderAt('/recordings/3')

    const original = await screen.findByRole('link', { name: 'ダウンロード / VLC' })
    expect(original).toHaveAttribute('href', '/api/media/stores/takamatsu/recordings/3/file')
    expect(screen.getByRole('link', { name: 'ダウンロード' })).toHaveAttribute(
      'href',
      '/api/media/recordings/3/file?profile=web&fixture=1',
    )
  })

  it('エンコード版が無い録画は、原本の URL を VLC 用リンクに使う', async () => {
    createFakeServer({ recording: sampleRecording({ sizeBytes: 1_000_000 }) })

    await renderAt('/recordings/3')

    expect(await screen.findByRole('link', { name: 'VLC 等で開く' })).toHaveAttribute(
      'href',
      '/api/media/stores/takamatsu/recordings/3/file',
    )
  })

  it('原本の URL が無い録画は原本のダウンロードを出さない', async () => {
    createFakeServer({
      recording: sampleRecording({
        encodedAssets: [{ profile: 'web', sizeBytes: 500_000 }],
        sizeBytes: 1_000_000,
        media: recordingMedia(3, [{ profile: 'web' }], { original: false }),
      }),
    })

    await renderAt('/recordings/3')

    // 原本の行が描かれてから否定を見る（行が無いだけの空虚な成功を避ける）。
    const originalRow = await screen.findByTestId('recording-original-row')
    expect(within(originalRow).getByText('原本 TS')).toBeInTheDocument()
    // `<a href={undefined}>` はリンクの role を持たないので、role で探すと分岐を外しても通ってしまう。
    // ダウンロードの文言そのものが行の中に無いことを見る。
    expect(within(originalRow).queryByText(/ダウンロード/)).not.toBeInTheDocument()
    expect(within(originalRow).queryAllByRole('link')).toHaveLength(0)
  })

  it('原本の URL も再生元も無い録画は VLC 等で開く導線を出さず、再生できないと案内する', async () => {
    createFakeServer({
      recording: sampleRecording({
        sizeBytes: 1_000_000,
        media: recordingMedia(3, [], { original: false }),
      }),
    })

    await renderAt('/recordings/3')

    expect(await screen.findByText('単体ページの録画')).toBeInTheDocument()
    expect(await screen.findByText('再生可能なファイルがありません。')).toBeInTheDocument()
    expect(screen.queryByText('VLC 等で開く')).not.toBeInTheDocument()
  })

  it('通常の録画は再生・版と値札を出し、管理操作はページ見出しのメニューに置く', async () => {
    createFakeServer({
      recording: sampleRecording({ encodedAssets: [{ profile: 'web', sizeBytes: 500_000 }], sizeBytes: 1_000_000 }),
    })

    await renderAt('/recordings/3')

    expect(await screen.findByText('単体ページの録画')).toBeInTheDocument()
    expect(await screen.findByRole('region', { name: '再生' })).toBeInTheDocument()
    expect(screen.queryByText('完了')).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '録画状態を記録タブで見る' })).not.toBeInTheDocument()
    expect(document.querySelector('video')).toBeInTheDocument()
    expect(document.querySelector('img[src="/api/media/recordings/3/thumbnail?fixture=1"]')).not.toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'ダウンロード / VLC' })).toBeInTheDocument()
    expect(screen.getByText('976.6 KB')).toBeInTheDocument()
    await openRecordingMenu()
    expect(screen.getByRole('menuitem', { name: 'ごみ箱へ' })).toBeInTheDocument()
    expect(screen.queryByRole('menuitem', { name: '今すぐ完全削除' })).not.toBeInTheDocument()
  })

  it('fromBeginning がある録画詳細は保存済みの再生位置を復元しない', async () => {
    createFakeServer({
      recording: sampleRecording({
        resumePositionMs: 90_000,
        sizeBytes: 1_000_000,
        encodedAssets: [{ profile: 'web', sizeBytes: 500_000 }],
      }),
    })

    await renderAt('/recordings/3?fromBeginning=true')
    await screen.findByRole('region', { name: '再生' })
    const video = document.querySelector('video')!
    Object.defineProperty(video, 'currentTime', { value: 0, writable: true, configurable: true })
    fireEvent.loadedMetadata(video)
    expect(video.currentTime).toBe(0)
  })

  it('視聴済み PUT が通ると録画一覧クエリを無効化する', async () => {
    const { fetchMock } = createFakeServer({
      recording: sampleRecording({ encodedAssets: [{ profile: 'h264', sizeBytes: 123 }] }),
    })
    const { queryClient } = await renderAt('/recordings/3')
    const invalidateQueries = vi.spyOn(queryClient, 'invalidateQueries')

    expect(await screen.findByText('単体ページの録画')).toBeInTheDocument()
    const video = document.querySelector('video')!
    setMediaProps(video, { currentTime: 0, duration: 300 })
    fireEvent.loadedMetadata(video)
    setMediaProps(video, { currentTime: 270 })
    fireEvent.timeUpdate(video)

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        '/api/recordings/3/watched',
        expect.objectContaining({ method: 'PUT' }),
      )
      expect(invalidateQueries).toHaveBeenCalledWith({ queryKey: [recordingsQueryKeyPrefix] })
    })
  })

  it('4層のうちメタデータと記録はタブで切り替え、内容を重ねて出さない', async () => {
    createFakeServer({
      recording: sampleRecording({
        encodedAssets: [{ profile: 'web', sizeBytes: 500_000 }],
        sizeBytes: 1_000_000,
        series: '作品X',
        ruleId: 5,
        source: 'rule',
        startedAt: '2026-01-01T12:02:00Z',
        endedAt: '2026-01-01T12:30:00Z',
        ingest: { state: 'pending' },
        qualityEvents: [{ event: 'write-error' }],
        dropSummary: { packets: 1000, drops: 12, errors: 0, scrambled: 3 },
      }),
    })

    const { router } = await renderAt('/recordings/3?source=layout#rough')
    const pushStateSpy = vi.spyOn(window.history, 'pushState')
    const replaceStateSpy = vi.spyOn(window.history, 'replaceState')

    await screen.findByRole('heading', { name: '単体ページの録画' })
    const initialHref = router.history.location.href
    const initialHistoryLength = router.history.length
    expect(screen.getAllByRole('tab')).toHaveLength(3)
    expect(screen.getAllByRole('tabpanel')).toHaveLength(1)
    expect(screen.queryByTestId('recording-program-group')).not.toBeInTheDocument()
    expect(screen.queryByTestId('recording-observations')).not.toBeInTheDocument()
    await selectDetailTab('番組')
    expect(screen.getByTestId('recording-program-group')).toBeInTheDocument()
    expect(screen.queryByTestId('recording-observations')).not.toBeInTheDocument()
    await selectDetailTab('記録')
    expect(screen.getByTestId('recording-observations')).toBeInTheDocument()
    expect(screen.queryByTestId('recording-program-group')).not.toBeInTheDocument()
    expect(screen.queryByRole('heading', { name: '続き' })).not.toBeInTheDocument()
    expect(screen.queryByRole('heading', { name: '資産' })).not.toBeInTheDocument()
    expect(router.history.location.href).toBe(initialHref)
    expect(router.history.length).toBe(initialHistoryLength)
    expect(pushStateSpy).not.toHaveBeenCalled()
    expect(replaceStateSpy).not.toHaveBeenCalled()
  })

  it('ごみ箱では番組タブと復元だけを出し、完全削除は確認付きメニューに置く', async () => {
    createFakeServer({
      recording: sampleRecording({
        deletedAt: '2026-01-05T00:00:00Z',
        sizeBytes: 1_000_000,
        encodedAssets: [{ profile: 'web', sizeBytes: 500_000 }],
      }),
    })

    await renderAt('/recordings/3')

    expect(await screen.findByRole('button', { name: '復元' })).toBeInTheDocument()
    expect(screen.queryByTestId('recording-playback-group')).not.toBeInTheDocument()
    expect(screen.queryByTestId('recording-assets-group')).not.toBeInTheDocument()
    expect(screen.queryByRole('link', { name: /ダウンロード \/ VLC/ })).not.toBeInTheDocument()
    expect(screen.getAllByRole('tab').map((tab) => tab.textContent)).toEqual(['番組'])
    await openRecordingMenu()
    expect(screen.getByRole('menuitem', { name: '今すぐ完全削除' })).toBeInTheDocument()
    expect(screen.queryByRole('menuitem', { name: 'ごみ箱へ' })).not.toBeInTheDocument()
  })

  it('詳細ヘッダーは状態・取り込み・エンコードの後にドロップ信号を並べ、観測にも要約を出す', async () => {
    createFakeServer({
      recording: sampleRecording({
        ingest: { state: 'pending' },
        encodeStatus: [{ profile: 'h264', state: 'failed' }],
        dropSummary: { packets: 1000, drops: 12, errors: 0, scrambled: 3 },
        qualityEvents: [{ event: 'write-error' }],
      }),
      dropStats: [{ pid: 256, pidType: 'video', packets: 1000, drops: 12, errors: 0, scrambled: 3, positions: [{ byteOffset: 1880, elapsedMs: 30000 }] }],
    })

    await renderAt('/recordings/3')

    expect(await screen.findByRole('button', { name: 'ドロップ状態を記録タブで見る' })).toBeInTheDocument()
    await selectDetailTab('記録')
    const observation = screen.getByTestId('recording-observations')
    expect(within(observation).getAllByTestId('recording-diagnostic-row')).toHaveLength(4)
    const pidDetails = await within(observation).findByTestId('drop-stats-details')
    expect(pidDetails).toBeInTheDocument()
    expect((pidDetails as HTMLDetailsElement).open).toBe(false)
    expect(within(observation).getByTestId('recording-quality-events-details')).toBeInTheDocument()
    expect(within(observation).getAllByTestId('recording-diagnostic-row').at(-1)).toHaveTextContent('ドロップ')
  })

  it('異常がない記録は CM 検出の一行だけで、PID 表を出さない', async () => {
    createFakeServer({
      recording: sampleRecording({
        sizeBytes: 1_000_000,
        cmDetection: { state: 'disabled' },
        dropSummary: { packets: 1000, drops: 0, errors: 0, scrambled: 0 },
      }),
    })

    await renderAt('/recordings/3')
    await selectDetailTab('記録')

    const observation = screen.getByTestId('recording-observations')
    expect(within(observation).getAllByTestId('recording-diagnostic-row')).toHaveLength(1)
    expect(within(observation).getByTestId('recording-diagnostic-row')).toHaveTextContent('CM 検出無効')
    expect(within(observation).queryByTestId('drop-stats-details')).not.toBeInTheDocument()
  })

  it('タイトル行の状態・取り込み・エンコード・ドロップバッジを押すと記録タブが開く', async () => {
    createFakeServer({
      recording: sampleRecording({
        encodeProfiles: ['h264'],
        ingest: { state: 'pending' },
        encodeStatus: [{ profile: 'h264', state: 'failed' }],
        dropSummary: { packets: 1000, drops: 1, errors: 0, scrambled: 0 },
      }),
    })

    await renderAt('/recordings/3')
    expect(await screen.findByText('準備中')).toBeInTheDocument()
    for (const badge of [
      '録画状態を記録タブで見る',
      '取り込み状態を記録タブで見る',
      'エンコード状態を記録タブで見る',
      'ドロップ状態を記録タブで見る',
    ]) {
      await selectDetailTab('版')
      fireEvent.click(await screen.findByRole('button', { name: badge }))
      expect(screen.getByRole('tab', { name: '記録' })).toHaveAttribute('aria-selected', 'true')
      expect(screen.getByTestId('recording-observations')).toBeInTheDocument()
    }
    const observation = screen.getByTestId('recording-observations')
    expect(within(observation).getAllByTestId('recording-diagnostic-row').at(-1)).toHaveTextContent('ドロップ')
  })

  it('ドロップ値がすべて0ならヘッダーにバッジも観測にドロップ節も出さない', async () => {
    const { fetchMock } = createFakeServer({
      recording: sampleRecording({
        dropSummary: { packets: 1000, drops: 0, errors: 0, scrambled: 0 },
        // 取り込み観測で外側の観測グループを表示し、内訳表だけを条件確認する。
        ingest: { state: 'pending' },
      }),
      // 行があっても、要約がすべて 0 なら内訳表を取得・表示しない。
      dropStats: [{ pid: 256, packets: 1000, drops: 0, errors: 0, scrambled: 0, positions: [] }],
    })

    const { queryClient } = await renderAt('/recordings/3')

    expect(await screen.findByText('単体ページの録画')).toBeInTheDocument()
    await waitFor(() => expect(queryClient.isFetching()).toBe(0))
    expect(screen.queryByRole('button', { name: 'ドロップ状態を記録タブで見る' })).not.toBeInTheDocument()
    await selectDetailTab('記録')
    expect(screen.queryByTestId('drop-stats-details')).not.toBeInTheDocument()
    expect(fetchMock).not.toHaveBeenCalledWith('/api/recordings/3/drop-stats', expect.anything())
  })

  it('dropSummary が省略された原本ではドロップ 0 の行やバッジを出さない', async () => {
    const { fetchMock } = createFakeServer({
      recording: sampleRecording({
        sizeBytes: 1_000_000,
        ingest: { state: 'committed' },
        cmDetection: { state: 'disabled' },
      }),
    })

    const { queryClient } = await renderAt('/recordings/3')

    expect(await screen.findByText('単体ページの録画')).toBeInTheDocument()
    await waitFor(() => expect(queryClient.isFetching()).toBe(0))
    expect(screen.queryByRole('button', { name: 'ドロップ状態を記録タブで見る' })).not.toBeInTheDocument()
    await selectDetailTab('記録')
    expect(screen.queryByText(/パケット 0|ドロップ 0|エラー 0|スクランブル 0/)).not.toBeInTheDocument()
    expect(screen.queryByTestId('drop-stats-details')).not.toBeInTheDocument()
    expect(fetchMock).not.toHaveBeenCalledWith('/api/recordings/3/drop-stats', expect.anything())
  })

  it('90% 到達後の視聴済み PUT 成功で録画一覧クエリを invalidate する', async () => {
    const { fetchMock } = createFakeServer({
      recording: sampleRecording({
        durationMs: 100_000,
        encodedAssets: [{ profile: 'web', sizeBytes: 500_000 }],
      }),
    })
    const { queryClient } = await renderAt('/recordings/3')
    const invalidate = vi.spyOn(queryClient, 'invalidateQueries')

    const video = (await screen.findByLabelText('録画映像')) as HTMLVideoElement
    Object.defineProperty(video, 'duration', { value: 100, configurable: true })
    Object.defineProperty(video, 'currentTime', { value: 90, writable: true, configurable: true })
    fireEvent.timeUpdate(video)

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        '/api/recordings/3/watched',
        expect.objectContaining({ method: 'PUT' }),
      )
      expect(invalidate).toHaveBeenCalledWith({ queryKey: [recordingsQueryKeyPrefix] })
    })
  })

  // 操作バーの ✓ は固定の名前「視聴済み」+ aria-pressed のトグル。プレイヤー外のボタンは
  // 押した後の動作を名前にする（aria-pressed を持たない）。
  const barToggle = (watched: boolean) => ({ name: '視聴済み', pressed: watched })
  const outsideButton = (watched: boolean) => ({ name: watched ? '未視聴に戻す' : '視聴済みにする' })
  describe.each([
    [
      'プレイヤーの操作バー',
      { encodedAssets: [{ profile: 'web', sizeBytes: 500_000 }], sizeBytes: 1_000_000 },
      barToggle,
    ],
    ['原本 TS のみ（プレイヤー内）', {
      sizeBytes: 1_000_000,
      playbackUrl: '/api/media/stores/media/recordings/3/ts/v1',
    }, barToggle],
    ['playbackUrl が無い原本 TS（プレイヤー外）', { sizeBytes: 1_000_000 }, outsideButton],
    ['資産なし（プレイヤー外）', {}, outsideButton],
  ] as [string, Partial<Recording>, (watched: boolean) => { name: string; pressed?: boolean }][])(
    '視聴済みボタン: %s',
    (_name, overrides, button) => {
      it('押すと PUT、もう一度押すと DELETE が飛ぶ', async () => {
        const { fetchMock } = createFakeServer({
          recording: sampleRecording({ ...overrides }),
        })
        const user = userEvent.setup()
        await renderAt('/recordings/3')

        if (_name === '原本 TS のみ（プレイヤー内）') {
          await user.click(await screen.findByTestId('recording-playback-start'))
          await screen.findByRole('button', { name: '再生設定' })
          expect(screen.queryByRole('button', { name: '視聴済みにする' })).not.toBeInTheDocument()
        }

        await user.click(await screen.findByRole('button', button(false)))
        await waitFor(() =>
          expect(fetchMock).toHaveBeenCalledWith('/api/recordings/3/watched', expect.objectContaining({ method: 'PUT' })),
        )
        await user.click(await screen.findByRole('button', button(true)))
        await waitFor(() =>
          expect(fetchMock).toHaveBeenCalledWith(
            '/api/recordings/3/watched',
            expect.objectContaining({ method: 'DELETE' }),
          ),
        )
      })

      // 裏にある一覧のキャッシュ（画面に無いので取り直されない）も、書き込みの成功で印が付き・外れる。
      // 一覧へ戻ったときに古い印を一度描かないための契約（#2546）。
      it('書き込みが成功すると、裏の一覧のキャッシュの印も付け外しする', async () => {
        const recording = sampleRecording({ ...overrides })
        createFakeServer({ recording })
        const user = userEvent.setup()
        const { queryClient } = await renderAt('/recordings/3')
        const listKey = [recordingsQueryKeyPrefix, { limit: 50 }]
        queryClient.setQueryData(listKey, { status: 200, data: [recording], headers: new Headers() })
        const listed = () => requireValue((queryClient.getQueryData(listKey) as { data: Recording[] }).data[0], 'listed recording')

        if (_name === '原本 TS のみ（プレイヤー内）') {
          await user.click(await screen.findByTestId('recording-playback-start'))
          await screen.findByRole('button', { name: '再生設定' })
        }
        await user.click(await screen.findByRole('button', button(false)))
        await waitFor(() => expect(listed().watchedAt).toBeDefined())
        await user.click(await screen.findByRole('button', button(true)))
        await waitFor(() => expect(listed().watchedAt).toBeUndefined())
      })

      it('完了していない録画には出さない', async () => {
        createFakeServer({ recording: sampleRecording({ ...overrides, status: 'failed' }) })
        await renderAt('/recordings/3')
        await screen.findByText('単体ページの録画')
        expect(screen.queryByRole('button', { name: button(false).name })).not.toBeInTheDocument()
        expect(screen.queryByRole('button', { name: button(true).name })).not.toBeInTheDocument()
      })
    },
  )

  // M8-6: シリーズの導線。起点の実効シリーズが null の録画には出さない
  // （ハブも「次回」も 0 件になるので、押した先が無い導線を置かない）。
  it('実効シリーズが無い録画にはシリーズの導線を出さない', async () => {
    createFakeServer({ recording: sampleRecording() })

    await renderAt('/recordings/3')

    expect(await screen.findByText('単体ページの録画')).toBeInTheDocument()
    expect(screen.queryByRole('link', { name: 'このシリーズへ' })).not.toBeInTheDocument()
    expect(screen.queryByRole('link', { name: /次のエピソード/ })).not.toBeInTheDocument()
  })

  // M8-6: 「次のエピソード」は再生できる行に限る。開始時刻がずれて supersede
  // されなかった failed 行（原本も encoded も無い）を指すと、押した先の再生が
  // 404 になる（メディア配信の契約）。
  it('「次のエピソード」は再生できない failed 行を飛ばし、起点の後を昇順で引く', async () => {
    stubViewport(true)
    const origin = sampleRecording({
      id: 3,
      title: 'アニメ　作品X　第1話',
      series: '作品X',
      sizeBytes: 1000,
      encodedAssets: [{ profile: 'h264', sizeBytes: 900 }],
    })
    const { fetchMock } = createFakeServer({
      recording: origin,
      seriesRecordings: [
        origin,
        sampleRecording({
          id: 4,
          title: 'アニメ　作品X　第2話',
          series: '作品X',
          startAt: '2026-01-08T12:00:00Z',
          status: 'failed',
        }),
        sampleRecording({
          id: 5,
          title: 'アニメ　作品X　第3話',
          series: '作品X',
          startAt: '2026-01-15T12:00:00Z',
          sizeBytes: 2000,
        }),
      ],
    })

    await renderAt('/recordings/3')

    expect(
      within(await screen.findByTestId('recording-series-links')).getByRole('link', { name: /^このシリーズへ/ }),
    ).toHaveAttribute('href', '/recordings/3/series')
    expect(
      await screen.findByRole('link', { name: '次のエピソード: アニメ　作品X　第3話' }),
    ).toHaveAttribute('href', '/recordings/5')

    // 探索は `?seriesOf=` + 昇順 + 起点の時刻から。降順で引くと「次の回」が
    // 最初のページに入らない（記録として URL を固定する）。
    const listURLs = fetchMock.mock.calls
      .map(([input]) => String(input))
      .filter((target) => target.startsWith('/api/recordings?'))
    // 「次のエピソード」の窓は `from` つきの 1 本だけ。棚の新しい側（昇順）は `from` を持たず、
    // 起点を `before` / `beforeId` で渡すので、URL で見分けられる。
    const nextURLs = listURLs.filter((target) => target.includes('from='))
    expect(nextURLs).toHaveLength(1)
    const nextURL = nextURLs[0]
    expect(nextURL).toContain('order=asc')
    expect(nextURL).toContain('seriesOf=3')
    expect(nextURL).toContain('from=2026-01-01T12%3A00%3A00Z')
    // 棚は開いている回の前後を別々に 1 本ずつ引く（次のエピソードの窓を使い回さない）。
    const shelfURLs = listURLs.filter((target) => !target.includes('from='))
    expect(shelfURLs).toHaveLength(2)
    for (const target of shelfURLs) expect(target).toContain('seriesOf=3')
    expect(shelfURLs.filter((target) => target.includes('order=desc'))).toHaveLength(1)
    expect(shelfURLs.filter((target) => target.includes('order=asc'))).toHaveLength(1)
    expect(listURLs).toHaveLength(3)
  })

  it('desktop のシリーズ棚から選んだ行はその録画の詳細を開く', async () => {
    stubViewport(true)
    const user = userEvent.setup()
    const origin = sampleRecording({
      id: 3,
      title: '作品X 第1話',
      series: '作品X',
      sizeBytes: 1000,
      encodedAssets: [{ profile: 'h264', sizeBytes: 900 }],
    })
    const next = sampleRecording({
      id: 4,
      title: '作品X 第2話',
      series: '作品X',
      sizeBytes: 1200,
      encodedAssets: [{ profile: 'h264', sizeBytes: 1000 }],
      startAt: '2026-01-08T12:00:00Z',
    })
    createFakeServer({ recording: origin, seriesRecordings: [origin, next] })

    await renderAt('/recordings/3')

    const shelf = await screen.findByTestId('recording-series-shelf')
    await waitFor(() => expect(shelf.querySelector('a[href="/recordings/4"]')).not.toBeNull())
    const nextLink = shelf.querySelector<HTMLAnchorElement>('a[href="/recordings/4"]')
    expect(nextLink).not.toBeNull()
    expect(nextLink!.querySelector('img')).toHaveAttribute('src', '/api/media/recordings/4/thumbnail?size=small&fixture=1')
    expect(nextLink!.querySelector('img')).toHaveAttribute(
      'srcset',
      '/api/media/recordings/4/thumbnail?size=xsmall&fixture=1 256w, /api/media/recordings/4/thumbnail?size=small&fixture=1 672w',
    )
    await user.click(nextLink!)
    expect(await screen.findByRole('heading', { name: '作品X 第2話' })).toBeInTheDocument()
  })

  it('予定より早くチューナーを開いても番組開始をファイル先頭として表示する', async () => {
    createFakeServer({
      recording: sampleRecording({
        encodedAssets: [{ profile: 'web', sizeBytes: 500_000 }],
        startedAt: '2026-01-01T11:59:45Z',
        endedAt: '2026-01-01T12:30:02Z',
      }),
    })

    await renderAt('/recordings/3')

    expect(await screen.findByTestId('recording-actual-time-difference')).toHaveTextContent(
      '2秒遅れて終了',
    )
    await screen.findByTestId('player-controls')
    const afterProgramme = screen.getByTestId('recorded-after-program')
    const stylePercent = (property: 'left' | 'width') =>
      parseFloat(
        requireValue(
          new RegExp(`${property}:\\s*([^;]+)`).exec(afterProgramme.getAttribute('style') ?? '')?.[1],
          `style の ${property}`,
        ),
      )
    expect(stylePercent('left')).toBeCloseTo(99.89, 2)
    expect(stylePercent('width')).toBeCloseTo(0.11, 2)

    await selectDetailTab('番組')
    expect(screen.queryByText('実録画開始')).not.toBeInTheDocument()
    // ファイル先頭は予定開始、終了の差は秒まで出す。
    expect(screen.getByText('実録画終了').nextElementSibling).toHaveTextContent(/:30:02$/)
  })

  it('カット版の再生中は番組外区間を描かない（原本の時間軸の割合をカット版に当てない）', async () => {
    createFakeServer({
      recording: sampleRecording({
        encodedAssets: [{ profile: 'cut', cut: true, sizeBytes: 500_000 }],
        startedAt: '2026-01-01T11:59:30Z',
        endedAt: '2026-01-01T12:30:30Z',
      }),
    })

    await renderAt('/recordings/3')

    await screen.findByTestId('player-controls')
    expect(screen.queryByTestId('recorded-outside-program-range')).not.toBeInTheDocument()
  })

  it('実録画時刻が番組時刻と一致すると差分ラベルを出さない', async () => {
    createFakeServer({
      recording: sampleRecording({
        encodedAssets: [{ profile: 'web', sizeBytes: 500_000 }],
        startedAt: '2026-01-01T12:00:00Z',
        endedAt: '2026-01-01T12:30:00Z',
      }),
    })

    await renderAt('/recordings/3')

    await screen.findByRole('heading', { name: '単体ページの録画' })
    expect(screen.queryByTestId('recording-actual-time-difference')).not.toBeInTheDocument()
    expect(screen.queryByTestId('recorded-after-program')).not.toBeInTheDocument()
    await selectDetailTab('番組')
    expect(screen.queryByText('実録画開始')).not.toBeInTheDocument()
    expect(screen.queryByText('実録画終了')).not.toBeInTheDocument()
  })

  it('タイトル行の放送時刻は開始〜終了を「〜」でつなぐ', async () => {
    createFakeServer({ recording: sampleRecording() })

    await renderAt('/recordings/3')

    await screen.findByRole('heading', { name: '単体ページの録画' })
    expect(screen.getByText(/ 21:00〜21:30$/)).toBeInTheDocument()
  })

  it('実録画時刻が番組より遅れて始まり早く終わる差分もタイトル行に出す', async () => {
    createFakeServer({
      recording: sampleRecording({
        startedAt: '2026-01-01T12:00:30Z',
        endedAt: '2026-01-01T12:29:30Z',
      }),
    })

    await renderAt('/recordings/3')

    expect(await screen.findByTestId('recording-actual-time-difference')).toHaveTextContent(
      '30秒遅れて開始・30秒早く終了',
    )
    await selectDetailTab('番組')
    expect(screen.getByText('実録画開始').nextElementSibling).toHaveTextContent(/:00:30$/)
    expect(screen.getByText('実録画終了').nextElementSibling).toHaveTextContent(/:29:30$/)
  })

  it('終端カードに次がないときは再視聴とごみ箱を示す', async () => {
    const user = userEvent.setup()
    const playSpy = vi.spyOn(window.HTMLMediaElement.prototype, 'play').mockResolvedValue(undefined)
    createFakeServer({
      recording: sampleRecording({
        sizeBytes: 1_000_000,
        encodedAssets: [{ profile: 'h264', sizeBytes: 900_000 }],
      }),
    })

    await renderAt('/recordings/3')
    const video = (await screen.findByLabelText('録画映像')) as HTMLVideoElement
    Object.defineProperty(video, 'currentTime', { value: 120, writable: true, configurable: true })
    fireEvent.ended(video)

    const card = await screen.findByTestId('recording-end-card')
    expect(within(card).getByRole('button', { name: 'もう一度見る' })).toBeInTheDocument()
    expect(within(card).getByRole('button', { name: 'この回をごみ箱へ' })).toBeInTheDocument()
    expect(within(card).queryByText(/秒後に再生/)).not.toBeInTheDocument()
    expect(within(card).getByText('最後のエピソードです')).toBeInTheDocument()

    await user.click(within(card).getByRole('button', { name: 'もう一度見る' }))
    expect(video.currentTime).toBe(0)
    expect(playSpy).toHaveBeenCalled()
    fireEvent.ended(video)
    await user.click(await screen.findByRole('button', { name: 'この回をごみ箱へ' }))
    expect(await screen.findByRole('button', { name: '復元' })).toBeInTheDocument()
  })

  it('終端カードの「今すぐ再生」は待たずに次のエピソードへ移る', async () => {
    const user = userEvent.setup()
    const origin = sampleRecording({
      id: 3,
      title: '作品X 第1話',
      series: '作品X',
      sizeBytes: 1_000_000,
      encodedAssets: [{ profile: 'h264', sizeBytes: 900_000 }],
    })
    const next = sampleRecording({
      id: 4,
      title: '作品X 第2話',
      series: '作品X',
      sizeBytes: 1_000_000,
      encodedAssets: [{ profile: 'h264', sizeBytes: 900_000 }],
      startAt: '2026-01-08T12:00:00Z',
    })
    createFakeServer({ recording: origin, seriesRecordings: [origin, next] })
    const { router } = await renderAt('/recordings/3')
    const video = await screen.findByLabelText('録画映像')

    fireEvent.ended(video)
    const card = await screen.findByTestId('recording-end-card')
    await user.click(within(card).getByRole('button', { name: '今すぐ再生' }))

    expect(await screen.findByRole('heading', { name: '作品X 第2話' })).toBeInTheDocument()
    expect(router.state.location.pathname).toBe('/recordings/4')
  })

  it('原本 TS の次の回も自動再生し、再生元を替えても全画面コンテナを保つ', async () => {
    const user = userEvent.setup()
    const playSpy = vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue(undefined)
    const origin = sampleRecording({
      id: 3,
      title: '作品X 第1話',
      series: '作品X',
      sizeBytes: 1_000_000,
      encodedAssets: [{ profile: 'h264', sizeBytes: 900_000 }],
    })
    const next = sampleRecording({
      id: 4,
      title: '作品X 第2話',
      series: '作品X',
      sizeBytes: 1_000_000,
      encodedAssets: [],
      playbackUrl: '/api/media/stores/media/recordings/4/ts/v1',
      startAt: '2026-01-08T12:00:00Z',
    })
    createFakeServer({
      recording: origin,
      seriesRecordings: [origin, next],
    })

    const { router } = await renderAt('/recordings/3')
    const fullscreenContainer = await screen.findByTestId('recording-playback-group')
    const fullscreenDescriptor = Object.getOwnPropertyDescriptor(document, 'fullscreenElement')
    const requestFullscreenDescriptor = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'requestFullscreen')
    const requestFullscreen = vi.fn(function () {
      document.dispatchEvent(new Event('fullscreenchange'))
      return Promise.resolve()
    })
    Object.defineProperty(document, 'fullscreenElement', {
      configurable: true,
      get: () => requestFullscreen.mock.contexts.at(-1) as Element | undefined ?? null,
    })
    Object.defineProperty(HTMLElement.prototype, 'requestFullscreen', {
      configurable: true,
      value: requestFullscreen,
    })

    try {
      await user.click(screen.getByRole('button', { name: '全画面表示' }))
      expect(document.fullscreenElement).toBe(fullscreenContainer)

      fireEvent.ended(await screen.findByLabelText('録画映像'))
      const card = await screen.findByTestId('recording-end-card')
      await user.click(within(card).getByRole('button', { name: '今すぐ再生' }))

      expect(await screen.findByRole('heading', { name: '作品X 第2話' })).toBeInTheDocument()
      const nextVideo = await screen.findByLabelText('録画映像')
      expect(router.state.location.pathname).toBe('/recordings/4')
      expect(screen.getByTestId('recording-playback-group')).toBe(fullscreenContainer)
      expect(document.fullscreenElement).toBe(fullscreenContainer)
      expect(fullscreenContainer.querySelector('[data-testid="recording-player-frame"]')).not.toBeNull()

      await waitFor(() => expect(nextVideo.getAttribute('data-ts-source')).toBe('/api/media/stores/media/recordings/4/ts/v1'))
      fireEvent.canPlay(nextVideo)
      await waitFor(() => expect(playSpy).toHaveBeenCalled())
      expect(screen.getByRole('button', { name: '全画面を終了' })).toBeInTheDocument()

      const playsAfterAutoplay = playSpy.mock.calls.length
      await act(async () => {
        await router.navigate({ to: '/recordings/$id', params: { id: '3' }, hash: '' })
      })
      expect(await screen.findByRole('heading', { name: '作品X 第1話' })).toBeInTheDocument()
      await act(async () => {
        await router.navigate({ to: '/recordings/$id', params: { id: '4' }, hash: '' })
      })
      expect(await screen.findByRole('heading', { name: '作品X 第2話' })).toBeInTheDocument()
      expect(await screen.findByTestId('recording-playback-start')).toBeInTheDocument()
      expect(document.querySelector('video')).toBeNull()
      expect(playSpy).toHaveBeenCalledTimes(playsAfterAutoplay)
    } finally {
      if (fullscreenDescriptor) Object.defineProperty(document, 'fullscreenElement', fullscreenDescriptor)
      else Reflect.deleteProperty(document, 'fullscreenElement')
      if (requestFullscreenDescriptor) {
        Object.defineProperty(HTMLElement.prototype, 'requestFullscreen', requestFullscreenDescriptor)
      } else {
        Reflect.deleteProperty(HTMLElement.prototype, 'requestFullscreen')
      }
    }
  })

  it('終端カードの取り消しで自動遷移を止め、取り消さない場合は次へ進む', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    try {
      const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime })
      const origin = sampleRecording({
        id: 3,
        title: '作品X 第1話',
        series: '作品X',
        sizeBytes: 1_000_000,
        encodedAssets: [{ profile: 'h264', sizeBytes: 900_000 }],
      })
      const next = sampleRecording({
        id: 4,
        title: '作品X 第2話',
        series: '作品X',
        sizeBytes: 1_000_000,
        encodedAssets: [{ profile: 'h264', sizeBytes: 900_000 }],
        startAt: '2026-01-08T12:00:00Z',
      })
      createFakeServer({ recording: origin, seriesRecordings: [origin, next] })
      const { router } = await renderAt('/recordings/3')
      const video = await screen.findByLabelText('録画映像')

      fireEvent.ended(video)
      const card = await screen.findByTestId('recording-end-card')
      expect(within(card).getByText('次のエピソード · 3 秒後に再生')).toBeInTheDocument()
      await user.click(within(card).getByRole('button', { name: '取り消す' }))
      await act(async () => vi.advanceTimersByTimeAsync(3000))
      expect(router.state.location.pathname).toBe('/recordings/3')
      expect(screen.queryByTestId('recording-end-card')).not.toBeInTheDocument()

      fireEvent.ended(await screen.findByLabelText('録画映像'))
      await screen.findByTestId('recording-end-card')
      await act(async () => vi.advanceTimersByTimeAsync(3000))
      expect(await screen.findByRole('heading', { name: '作品X 第2話' })).toBeInTheDocument()
      expect(router.state.location.pathname).toBe('/recordings/4')
    } finally {
      vi.useRealTimers()
    }
  })

  it('終端カード中にページを離れると自動遷移タイマーを破棄する', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    try {
      const origin = sampleRecording({
        id: 3,
        title: '作品X 第1話',
        series: '作品X',
        sizeBytes: 1_000_000,
        encodedAssets: [{ profile: 'h264', sizeBytes: 900_000 }],
      })
      const next = sampleRecording({
        id: 4,
        title: '作品X 第2話',
        series: '作品X',
        sizeBytes: 1_000_000,
        encodedAssets: [{ profile: 'h264', sizeBytes: 900_000 }],
        startAt: '2026-01-08T12:00:00Z',
      })
      createFakeServer({ recording: origin, seriesRecordings: [origin, next] })
      const { router } = await renderAt('/recordings/3')
      fireEvent.ended(await screen.findByLabelText('録画映像'))
      expect(await screen.findByText('次のエピソード · 3 秒後に再生')).toBeInTheDocument()

      cleanup()
      await act(async () => vi.advanceTimersByTimeAsync(3000))
      expect(router.state.location.pathname).toBe('/recordings/3')
    } finally {
      vi.useRealTimers()
    }
  })

  // issue #467: PageHeader の leading スロットに乗せても「戻る」は
  // history.back ではなくリンク（一覧へ）のまま変えない。
  it('「戻る」は /recordings へのリンク（history.back ではない）', async () => {
    createFakeServer({ recording: sampleRecording() })

    await renderAt('/recordings/3')

    expect(await screen.findByRole('link', { name: '戻る' })).toHaveAttribute('href', '/recordings')
  })

  it('詳細を開いただけでは video の再生を開始しない（.play() を呼ばない）', async () => {
    const playSpy = vi
      .spyOn(window.HTMLMediaElement.prototype, 'play')
      .mockResolvedValue(undefined)
    createFakeServer({
      recording: sampleRecording({ encodedAssets: [{ profile: 'web', sizeBytes: 500_000 }] }),
    })

    await renderAt('/recordings/3')

    await screen.findByRole('region', { name: '再生' })
    expect(playSpy).not.toHaveBeenCalled()
  })

  // issue #283: 多サイトのときは詳細のチャンネル欄にも site を出す。
  it('多サイトのときは詳細のチャンネル欄に site を出す', async () => {
    createFakeServer({
      sites: ['default', 'site2'],
      recording: sampleRecording({ site: 'site2' }),
    })

    await renderAt('/recordings/3')

    await screen.findByRole('heading', { name: '単体ページの録画' })
    await selectDetailTab('番組')
    expect(screen.getByText(/ＯＨＫ（GR 27）.*site2/)).toBeInTheDocument()
  })

  it('単一サイトのときは詳細に site を出さない', async () => {
    createFakeServer({ sites: ['default'], recording: sampleRecording() })

    await renderAt('/recordings/3')

    await screen.findByRole('heading', { name: '単体ページの録画' })
    await selectDetailTab('番組')
    expect(screen.getByText(/ＯＨＫ（GR 27）/)).toBeInTheDocument()
    expect(screen.queryByText(/default/)).not.toBeInTheDocument()
  })

  it('レジストリから消えた site の録画も詳細のチャンネル欄に site を出す', async () => {
    createFakeServer({
      sites: ['default'],
      recording: sampleRecording({ site: 'site2' }),
    })

    await renderAt('/recordings/3')

    await screen.findByRole('heading', { name: '単体ページの録画' })
    await selectDetailTab('番組')
    expect(screen.getByText(/ＯＨＫ（GR 27）.*site2/)).toBeInTheDocument()
  })

  it('存在しない id は「録画が見つかりません」を表示する', async () => {
    createFakeServer({ recording: null })

    await renderAt('/recordings/999999')

    expect(await screen.findByText('録画が見つかりません')).toBeInTheDocument()
  })

  // ごみ箱の録画も 200 で返る（getRecording の openapi.yaml description の決定）
  // が、単体ページでは再生系を一切出さない（M3-18）。encodedAssets /
  // sizeBytes を敢えて持たせても出ないことを見て、判定が deletedAt の有無で
  // 効いていることを確かめる。
  it('ごみ箱の録画は 200 で開くが再生系を一切出さない', async () => {
    createFakeServer({
      recording: sampleRecording({
        deletedAt: '2026-01-02T00:00:00Z',
        encodedAssets: [{ profile: 'web', sizeBytes: 500_000 }],
        sizeBytes: 1_000_000,
      }),
    })

    await renderAt('/recordings/3')

    // 展開内容（削除日時）が出るまで待ってから「無い」ことを確認する
    // （クエリ未解決のうちに queryBy で通ってしまう空虚な成功を避ける）
    await screen.findByText('削除日時')

    expect(screen.queryByRole('region', { name: '再生' })).not.toBeInTheDocument()
    expect(document.querySelector('video')).not.toBeInTheDocument()
    expect(document.querySelector('img')).not.toBeInTheDocument()
    expect(screen.queryByRole('link', { name: /ダウンロード \/ VLC/ })).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: '復元' })).toBeInTheDocument()
  })

  // 単体ページ固有の経路: 単体ページ自身のクエリキー（recordingDetailQueryKey）
  // は先頭要素を一覧と同じ '/api/recordings' に揃えてあるので、RecordingActions
  // の invalidate（'/api/recordings' 前方一致）がこのページのキャッシュも
  // 自動的に巻き込む。ここが効いていなければ、削除してもこの画面は古い
  // （生きている）表示のまま固まる。
  it('ごみ箱へ移すと、ナビゲーションなしで自分自身が再生系無しの表示に更新される', async () => {
    const user = userEvent.setup()
    createFakeServer({
      recording: sampleRecording({ encodedAssets: [{ profile: 'web', sizeBytes: 500_000 }], sizeBytes: 1_000_000 }),
    })

    await renderAt('/recordings/3')

    await screen.findByRole('region', { name: '再生' })

    await openRecordingMenu()
    await user.click(screen.getByRole('menuitem', { name: 'ごみ箱へ' }))

    await waitFor(() => expect(screen.getByText('復元')).toBeInTheDocument())
    expect(screen.queryByRole('region', { name: '再生' })).not.toBeInTheDocument()
    expect(document.querySelector('video')).not.toBeInTheDocument()
  })

  // ホームの時間軸（/api/recordings/timeline）は一覧と別の名前付きキャッシュで、
  // 先頭要素ごとに一致する invalidate では巻き込まれない。ごみ箱へ移した録画が
  // 時間軸に残らないよう、ごみ箱へ移す操作（useMoveRecordingToTrash）が明示的に
  // 捨てていることを見る。
  it('ごみ箱へ移すと、ホームの時間軸のキャッシュも捨てる', async () => {
    const user = userEvent.setup()
    createFakeServer({ recording: sampleRecording({ sizeBytes: 1_000_000 }) })

    const { queryClient } = await renderAt('/recordings/3')
    const timelineKey = getListRecordingTimelineQueryKey({ status: 'finished', limit: 200 })
    queryClient.setQueryData<unknown>(timelineKey, [])
    expect(queryClient.getQueryState(timelineKey)?.isInvalidated).toBe(false)

    await openRecordingMenu()
    await user.click(screen.getByRole('menuitem', { name: 'ごみ箱へ' }))

    await waitFor(() => expect(queryClient.getQueryState(timelineKey)?.isInvalidated).toBe(true))
  })

  // 回帰テスト（issue #232 のレビューで実機再現）: RecordingDetail の下には
  // 削除系（RecordingActions）だけでなく事後エンコード追加
  // （AddEncodeProfilesAction）というもう 1 人の mutater がいる。単体ページの
  // 再検証を「一覧の invalidate に前方一致するクエリキー」で構造的に解決して
  // いれば、AddEncodeProfilesAction 側を一切変更しなくてもここが効くはず ---
  // それを確かめる。
  it('事後エンコードを依頼すると、単体ページ自身を再検証し追加ボタンが消える', async () => {
    const user = userEvent.setup()
    const { fetchMock } = createFakeServer({
      recording: sampleRecording({ sizeBytes: 1_000_000 }), // encodeProfiles 未指定 = 追加済み無し
      encodeProfiles: [{ name: 'web' }],
    })

    await renderAt('/recordings/3')

    await user.click(await screen.findByRole('button', { name: /エンコードを追加/ }))
    const checkbox = await screen.findByRole('checkbox', { name: 'web' })
    await user.click(checkbox)
    await user.click(screen.getByRole('button', { name: '追加エンコードを依頼' }))

    expect(await screen.findByText('エンコードを依頼しました')).toBeInTheDocument()
    await waitFor(() => expect(screen.queryByRole('button', { name: /エンコードを追加/ })).not.toBeInTheDocument())
    expect(fetchMock.mock.calls.filter(([url]) => String(url) === '/api/recordings/3')).toHaveLength(2)
  })
})

describe('RecordingDetailPage 原本保持ポリシー (issue #697)', () => {
  it('until_encoded への変更は不可逆操作の確認後に PATCH する', async () => {
    const user = userEvent.setup()
    const { fetchMock } = createFakeServer({
      recording: sampleRecording({ sizeBytes: 1_000_000, encodeProfiles: ['h264'] }),
      encodeProfiles: [{ name: 'h264' }],
    })

    await renderAt('/recordings/3')

    const select = await expandKeepOriginalEditor()
    expect(select).toHaveValue('always')
    expect(
      screen.getByText(
        '「エンコード後に削除」を選ぶと、原本を使う処理（エンコード・サムネイル・シークプレビュー・CM 検出など）と、要求した作り直しが済んだ後、最大 15 分で原本を削除します。原本削除後は再エンコードできません。',
      ),
    ).toBeInTheDocument()
    await user.selectOptions(select, 'until_encoded')
    const saveButton = screen.getByRole('button', { name: '保持ポリシーを保存' })
    await user.click(saveButton)

    const dialog = await screen.findByRole('alertdialog', { name: 'エンコード後に原本を削除しますか？' })
    expect(
      within(dialog).getByText(
        '原本を使う処理（エンコード・サムネイル・シークプレビュー・CM 検出など）と、要求した作り直しが済むと、最大 15 分後に原本を削除します。原本の削除は取り消せず、削除後は再エンコードできません。',
      ),
    ).toBeInTheDocument()
    expect(
      fetchMock.mock.calls.filter(
        (call) =>
          String(call[0]).includes('/encode-policy') &&
          (call[1] as RequestInit | undefined)?.method === 'PATCH',
      ),
    ).toHaveLength(0)

    await user.click(screen.getByRole('button', { name: 'エンコード後に削除する' }))

    expect(await screen.findByText('原本の保持ポリシーを変更しました')).toBeInTheDocument()
    await waitFor(() => expect(select).toHaveValue('until_encoded'))
    const patchCall = fetchMock.mock.calls.find(
      (call) =>
        String(call[0]).includes('/encode-policy') &&
        (call[1] as RequestInit | undefined)?.method === 'PATCH',
    )
    expect(patchCall).toBeDefined()
    if (!patchCall) throw new Error('encode policy PATCH was not sent')
    expect(JSON.parse(String((patchCall[1] as RequestInit).body))).toEqual({
      keepOriginal: 'until_encoded',
    })
  })

  it('desired プロファイルが空なら until_encoded を保存できない', async () => {
    const user = userEvent.setup()
    createFakeServer({
      recording: sampleRecording({ sizeBytes: 1_000_000, encodeProfiles: [] }),
      encodeProfiles: [],
    })

    await renderAt('/recordings/3')

    const select = await expandKeepOriginalEditor()
    await user.selectOptions(select, 'until_encoded')

    expect(await screen.findByRole('alert')).toHaveTextContent(
      'エンコード後に原本を削除するには、プロファイルを 1 つ以上選んでください',
    )
    expect(screen.getByRole('button', { name: '保持ポリシーを保存' })).toBeDisabled()
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument()
  })

  // 回帰テスト: AlertDialogAction の onClick は commit() を呼んだ直後に Radix が
  // 同じイベントの中で onOpenChange(false) を発火させる。そのクロージャの時点
  // では setPolicy.isPending がまだ false（mutate の状態更新は次のレンダーでしか
  // 反映されない）なので、!setPolicy.isPending だけを条件に巻き戻すと、確定
  // 直後（PATCH が解決する前）に選択が current（変更前の値）へ戻ってしまう
  // （保存中… ボタンも一緒に消える）。PATCH をまだ解決させない状態で、選択が
  // until_encoded のままであることを確認する。
  it('確定した PATCH が未解決の間も、選択は変更後の値のまま巻き戻らない', async () => {
    const user = userEvent.setup()
    let resolvePatch!: (response: Response) => void
    const pendingPatch = new Promise<Response>((resolve) => {
      resolvePatch = resolve
    })
    createFakeServer({
      recording: sampleRecording({ sizeBytes: 1_000_000, encodeProfiles: ['h264'] }),
      encodeProfiles: [{ name: 'h264' }],
      encodePolicyResponse: () => pendingPatch,
    })

    await renderAt('/recordings/3')

    const select = await expandKeepOriginalEditor()
    await user.selectOptions(select, 'until_encoded')
    await user.click(screen.getByRole('button', { name: '保持ポリシーを保存' }))
    await user.click(await screen.findByRole('button', { name: 'エンコード後に削除する' }))

    // PATCH がまだ解決していない中間状態。
    expect(select).toHaveValue('until_encoded')
    expect(screen.getByRole('button', { name: '保存中…' })).toBeInTheDocument()

    resolvePatch(jsonResponse(null, 204))
    await waitFor(() =>
      expect(screen.queryByRole('button', { name: '保存中…' })).not.toBeInTheDocument(),
    )
    expect(select).toHaveValue('until_encoded')
  })

  // 原本が無い録画には保持操作を出さず、版タブも空なら表示しない。
  it('原本が無い（sizeBytes 省略）録画では保持ポリシーの選択肢を出さない', async () => {
    createFakeServer({
      recording: sampleRecording({ encodeProfiles: [] }),
    })

    await renderAt('/recordings/3')

    await screen.findByRole('heading', { name: '単体ページの録画' })
    expect(screen.queryByLabelText('原本の保持')).not.toBeInTheDocument()
    expect(screen.queryByRole('tab', { name: '版' })).not.toBeInTheDocument()
  })
})

describe('RecordingDetailPage の追加エンコード導線', () => {
  it('版タブの保持と追加エンコード操作は、押したときだけ詳細フォームを開く', async () => {
    const user = userEvent.setup()
    createFakeServer({
      recording: sampleRecording({ sizeBytes: 1_000_000, encodeProfiles: [] }),
      encodeProfiles: [{ name: 'h264' }],
    })
    const { router } = await renderAt('/recordings/3#review')
    const assets = await screen.findByTestId('recording-assets-group')
    expect(screen.getByText('原本: 常に保持')).toBeInTheDocument()
    expect(screen.queryByLabelText('原本の保持')).not.toBeInTheDocument()
    expect(screen.queryByRole('checkbox', { name: 'h264' })).not.toBeInTheDocument()

    const keepToggle = screen.getByRole('button', { name: 'この回だけ変える' })
    await user.click(keepToggle)
    const keepOriginal = await screen.findByRole('combobox', { name: '原本の保持' })
    await user.selectOptions(keepOriginal, 'until_encoded')
    expect(keepOriginal).toHaveValue('until_encoded')

    const originalHash = router.state.location.hash
    await user.click(await screen.findByRole('button', { name: /エンコードを追加/ }))
    expect(await screen.findByRole('checkbox', { name: 'h264' })).toBeInTheDocument()
    expect(assets).toBeInTheDocument()
    expect(router.state.location.hash).toBe(originalHash)
  })

  it('録画を棚から切り替えると保持と追加エンコードの未保存選択を戻す', async () => {
    stubViewport(true)
    const user = userEvent.setup()
    const origin = sampleRecording({
      id: 3,
      title: '作品X 第1話',
      series: '作品X',
      startAt: '2026-01-01T12:00:00Z',
      sizeBytes: 1_000_000,
      encodedAssets: [{ profile: 'h264', sizeBytes: 900_000 }],
      encodeProfiles: ['h264'],
    })
    const next = sampleRecording({
      id: 4,
      title: '作品X 第2話',
      series: '作品X',
      startAt: '2026-01-08T12:00:00Z',
      sizeBytes: 1_000_000,
      encodedAssets: [{ profile: 'h264', sizeBytes: 900_000 }],
      encodeProfiles: ['h264'],
    })
    createFakeServer({
      recording: origin,
      seriesRecordings: [origin, next],
      encodeProfiles: [{ name: 'h264' }, { name: 'h265' }],
    })

    await renderAt('/recordings/3')
    await screen.findByRole('heading', { name: '作品X 第1話' })
    await user.click(screen.getByRole('button', { name: 'この回だけ変える' }))
    const retention = await screen.findByRole('combobox', { name: '原本の保持' })
    await user.selectOptions(retention, 'until_encoded')
    expect(retention).toHaveValue('until_encoded')

    await user.click(await screen.findByRole('button', { name: /エンコードを追加/ }))
    await user.click(await screen.findByRole('checkbox', { name: 'h265' }))
    expect(screen.getByRole('checkbox', { name: 'h265' })).toBeChecked()

    const shelf = await screen.findByTestId('recording-series-shelf')
    const nextLink = await waitFor(() => {
      const link = within(shelf).getAllByRole('link').find((item) => item.getAttribute('href') === '/recordings/4')
      expect(link).toBeDefined()
      return link!
    })
    await user.click(nextLink)
    await screen.findByRole('heading', { name: '作品X 第2話' })

    expect(screen.queryByRole('combobox', { name: '原本の保持' })).not.toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'この回だけ変える' }))
    expect(await screen.findByRole('combobox', { name: '原本の保持' })).toHaveValue('always')
    expect(screen.queryByRole('checkbox', { name: 'h265' })).not.toBeInTheDocument()
    await user.click(await screen.findByRole('button', { name: /エンコードを追加/ }))
    expect(await screen.findByRole('checkbox', { name: 'h265' })).not.toBeChecked()
  })

  it('プロファイル未設定なら空の追加エンコード枠を作らない', async () => {
    createFakeServer({ recording: sampleRecording({ sizeBytes: 1_000_000, encodeProfiles: [] }) })
    await renderAt('/recordings/3')
    await screen.findByRole('heading', { name: '単体ページの録画' })
    expect(screen.queryByRole('button', { name: /エンコードを追加/ })).not.toBeInTheDocument()
    expect(screen.queryByText('すべてのエンコードプロファイルが追加済みです。')).not.toBeInTheDocument()
  })

  it.each([
    ['設定済み', { encodeProfiles: ['h264'] }, []],
    ['変換済み資産あり', { encodeProfiles: [] }, [{ profile: 'h264', sizeBytes: 500 }]],
  ])('%s の録画では追加できるプロファイルが無く、空の枠を出さない', async (_name, overrides, encodedAssets) => {
    createFakeServer({
      recording: sampleRecording({
        ...overrides,
        encodedAssets,
        sizeBytes: 1_000_000,
      }),
      encodeProfiles: [{ name: 'h264' }],
    })
    await renderAt('/recordings/3')
    await screen.findByRole('heading', { name: '単体ページの録画' })
    expect(screen.queryByRole('button', { name: /エンコードを追加/ })).not.toBeInTheDocument()
    expect(screen.queryByText('すべてのエンコードプロファイルが追加済みです。')).not.toBeInTheDocument()
  })
})

// 一覧の常時「再生」列とインライン展開を廃し、視聴・削除・エンコードは詳細ページに
// 寄せた（issue #311）。従来これらは録画一覧の行展開で試していたが、展開が無くなった
// ので、共有部品（RecordingActions / AddEncodeProfilesAction / RuleSection /
// RecordingPlayer）のテストは唯一の呼び出し元になった詳細ページへ移した。
describe('RecordingDetailPage 削除・復元のトースト (issue #297)', () => {
  it('ごみ箱へ移すと Undo 付きトーストが出て、「元に戻す」でライブラリ表示に戻る', async () => {
    const user = userEvent.setup()
    createFakeServer({
      recording: sampleRecording({ encodedAssets: [{ profile: 'web', sizeBytes: 500_000 }], sizeBytes: 1_000_000 }),
    })

    await renderAt('/recordings/3')

    await openRecordingMenu()
    await user.click(screen.getByRole('menuitem', { name: 'ごみ箱へ' }))

    // 自己 invalidate（recordingDetailQueryKey の前方一致）で trash 表示に変わる
    await screen.findByRole('button', { name: '復元' })
    // ごみ箱送りは復元で即座に取り消せる安価な操作なので Undo 付きトーストにする。
    expect(await screen.findByText('ごみ箱に移しました')).toBeInTheDocument()

    // Undo（復元）でライブラリ表示（再生・ごみ箱へ）に戻る
    await user.click(screen.getByRole('button', { name: '元に戻す' }))
    await openRecordingMenu()
    expect(screen.getByRole('menuitem', { name: 'ごみ箱へ' })).toBeInTheDocument()
    expect(await screen.findByRole('region', { name: '再生' })).toBeInTheDocument()
  })

  it('復元しても成功トーストは出ない（効果は表示の切替で常に見える）', async () => {
    const user = userEvent.setup()
    createFakeServer({ recording: sampleRecording({ deletedAt: '2026-01-02T00:00:00Z' }) })

    await renderAt('/recordings/3')
    await user.click(await screen.findByRole('button', { name: '復元' }))

    await waitFor(() => expect(screen.getByRole('button', { name: '録画のその他の操作' })).toBeInTheDocument())
    expect(screen.queryByText('復元しました')).not.toBeInTheDocument()
  })

  // 復元は RecordingActions の経路。ごみ箱へ移す経路（useMoveRecordingToTrash）とは
  // 別に、ホームの時間軸のキャッシュも捨てていることを見る。
  it('復元すると、ホームの時間軸のキャッシュも捨てる', async () => {
    const user = userEvent.setup()
    createFakeServer({ recording: sampleRecording({ deletedAt: '2026-01-02T00:00:00Z' }) })

    const { queryClient } = await renderAt('/recordings/3')
    const timelineKey = getListRecordingTimelineQueryKey({ status: 'finished', limit: 200 })
    queryClient.setQueryData<unknown>(timelineKey, [])
    expect(queryClient.getQueryState(timelineKey)?.isInvalidated).toBe(false)

    await user.click(await screen.findByRole('button', { name: '復元' }))

    await waitFor(() => expect(queryClient.getQueryState(timelineKey)?.isInvalidated).toBe(true))
  })

  // issue #457: 失敗時にサーバー本文（`apiErrorMessage`）を汎用文言に付ける。
  // 本文を含まない `{ error: 'server error' }` を返すと「削除に失敗しました」
  // だけに戻ってしまい、この揃えを壊しても検知できない ---
  // 期待値の本文（'server error'）は実際に応答へ載せているものと同じにする。
  it('ごみ箱へ移す操作が失敗すれば、サーバー本文つきの失敗トーストが出る', async () => {
    const user = userEvent.setup()
    createFakeServer({
      recording: sampleRecording(),
      deleteResponse: () => jsonResponse({ error: 'server error' }, 500),
    })

    await renderAt('/recordings/3')
    await openRecordingMenu()
    await user.click(screen.getByRole('menuitem', { name: 'ごみ箱へ' }))

    expect(await screen.findByText('削除に失敗しました: server error')).toBeInTheDocument()
    // 失敗したので表示は変わらない
    expect(screen.getByRole('button', { name: '録画のその他の操作' })).toBeInTheDocument()
  })

  /**
   * 呼び出し側の `kind: 'error'` を固定するテスト（U-5 とのマージで
   * `toaster.tsx` の機構だけが残り呼び出し側の `kind: 'error'` が静かに
   * 消えても、`pnpm test` は緑のままになりうるため）。`kind` を落とす
   * 変異（`toast({ message })` に戻す）で実際に落ちることを確認済み
   * （報告参照）。
   */
  it('ごみ箱へ移す失敗トーストは時間が経っても自動で消えない（kind: "error" の固定）', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    try {
      const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime })
      createFakeServer({
        recording: sampleRecording(),
        deleteResponse: () => jsonResponse({ error: 'server error' }, 500),
      })

      await renderAt('/recordings/3')
      await openRecordingMenu()
      await user.click(screen.getByRole('menuitem', { name: 'ごみ箱へ' }))
      expect(await screen.findByText('削除に失敗しました: server error')).toBeInTheDocument()

      // info/成功の表示時間（6 秒）を大きく超えても消えない
      await act(async () => {
        await vi.advanceTimersByTimeAsync(10_000)
      })
      expect(screen.getByText('削除に失敗しました: server error')).toBeInTheDocument()
    } finally {
      vi.useRealTimers()
    }
  })

  it('復元操作が失敗すれば、サーバー本文つきの失敗トーストが出る', async () => {
    const user = userEvent.setup()
    createFakeServer({
      recording: sampleRecording({ deletedAt: '2026-01-02T00:00:00Z' }),
      restoreResponse: () => jsonResponse({ error: 'server error' }, 500),
    })

    await renderAt('/recordings/3')
    await user.click(await screen.findByRole('button', { name: '復元' }))

    expect(await screen.findByText('復元に失敗しました: server error')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '復元' })).toBeInTheDocument()
  })

  // 本文が無い失敗（ネットワーク断・JSON でない応答）では末尾に「: 」を
  // 残さない（両方向の確認。issue #457 の受け入れ基準）。
  it('本文の無い失敗では末尾に「: 」を残さない', async () => {
    const user = userEvent.setup()
    createFakeServer({
      recording: sampleRecording(),
      deleteResponse: () => new Response(null, { status: 500 }),
    })

    await renderAt('/recordings/3')
    await openRecordingMenu()
    await user.click(screen.getByRole('menuitem', { name: 'ごみ箱へ' }))

    expect(await screen.findByText('削除に失敗しました')).toBeInTheDocument()
    expect(screen.queryByText(/削除に失敗しました: /)).not.toBeInTheDocument()
  })

  // 完全削除（purge）は他の 2 操作と違い確認ダイアログの確定操作から
  // 呼ばれる。issue #457 の揃え先 7 箇所のうち残る 1 箇所。
  it('完全削除の予約が失敗すれば、サーバー本文つきの失敗トーストが出る', async () => {
    const user = userEvent.setup()
    createFakeServer({
      recording: sampleRecording({ deletedAt: '2026-01-02T00:00:00Z' }),
      purgeResponse: () => jsonResponse({ error: 'server error' }, 500),
    })

    await renderAt('/recordings/3')
    await user.click(await screen.findByRole('button', { name: '録画のその他の操作' }))
    await user.click(await screen.findByRole('menuitem', { name: '今すぐ完全削除' }))
    await user.click(await screen.findByRole('button', { name: '完全削除を予約する' }))

    expect(
      await screen.findByText('完全削除の予約に失敗しました: server error'),
    ).toBeInTheDocument()
  })

  // 完全削除（purge）は破壊的で、issue #311 以降は詳細ページからしか到達できない。
  // issue #467 で稀・破壊的な操作として overflow メニュー（⋮）へ寄せた ---
  // メニューに入れても確認 AlertDialog は残ることと、確定するまで purge を
  // 呼ばないことを固定する。
  it('「今すぐ完全削除」は overflow メニュー経由・確認ダイアログを挟み、確定するまで purge を呼ばない', async () => {
    const user = userEvent.setup()
    const { fetchMock } = createFakeServer({
      recording: sampleRecording({ deletedAt: '2026-01-02T00:00:00Z' }),
    })

    await renderAt('/recordings/3')

    const purgeCalls = () =>
      fetchMock.mock.calls.filter((c) => String(c[0]).includes('/purge'))

    // 露出ボタンとしては出ない（overflow の中）。読み込みが解決してから
    // 「無い」ことを確認する（非同期の空虚な成功を避ける --- 未解決のうちは
    // ListSkeleton でどのボタンも出ておらず、この assertion が常に通ってしまう）。
    await screen.findByRole('button', { name: '復元' })
    expect(screen.queryByRole('button', { name: '今すぐ完全削除' })).not.toBeInTheDocument()

    await user.click(await screen.findByRole('button', { name: '録画のその他の操作' }))
    const purgeItem = await screen.findByRole('menuitem', { name: '今すぐ完全削除' })
    await user.click(purgeItem)
    // ボタンを押しただけでは purge は飛ばない（確認を挟む）
    expect(purgeCalls()).toHaveLength(0)
    // 確認ダイアログの説明文は「reconcile」等の内部実装用語を出さず、
    // 利用者が見るものの名前（原本・変換後のファイル・サムネイル）で言う
    // （issue #454）。
    expect(
      screen.getByText('この録画の原本・変換後のファイル・サムネイルを削除します。取り消せません。'),
    ).toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: 'キャンセル' }))
    expect(screen.queryByRole('button', { name: '完全削除を予約する' })).not.toBeInTheDocument()
    expect(purgeCalls()).toHaveLength(0)
    expect(screen.getByRole('button', { name: '復元' })).toBeInTheDocument()
    await user.click(await screen.findByRole('button', { name: '録画のその他の操作' }))
    await user.click(await screen.findByRole('menuitem', { name: '今すぐ完全削除' }))

    // 確定ボタンは取り返しがつかない操作の規約どおり destructive
    // （issue #467、alert-dialog.tsx の規約。variant を外すと落ちる）。
    const confirmButton = screen.getByRole('button', { name: '完全削除を予約する' })
    expect(confirmButton).toHaveClass('text-destructive')

    // ダイアログの確定ボタンで初めて purge が飛ぶ
    await user.click(confirmButton)
    await waitFor(() => expect(purgeCalls()).toHaveLength(1))
    expect(await screen.findByText('完全削除を予約しました')).toBeInTheDocument()
    // invalidate 後の単体 GET が 404 になり、詳細表示も消える
    expect(await screen.findByText('録画が見つかりません')).toBeInTheDocument()
    // 確定後はダイアログが閉じる
    expect(screen.queryByRole('button', { name: '完全削除を予約する' })).not.toBeInTheDocument()
  })
})

describe('RecordingDetailPage サイズが取れない資産（値札、issue #236）', () => {
  it('encoded 資産の sizeBytes が省略されていても、プロファイル名は出るがサイズは出さない', async () => {
    createFakeServer({ recording: sampleRecording({ encodedAssets: [{ profile: 'web' }] }) })
    const user = userEvent.setup()

    await renderAt('/recordings/3')

    const region = await screen.findByRole('region', { name: '再生' })
    expect(document.querySelector('video')).toBeInTheDocument()
    await user.click(within(region).getByRole('button', { name: '再生設定' }))
    await user.click(within(region).getByRole('menuitem', { name: '画質' }))
    expect(within(region).getByRole('menuitemradio', { name: 'web' })).toBeInTheDocument()
    expect(region.textContent).not.toMatch(/\d+(\.\d+)? (B|KB|MB|GB|TB)/)
  })
})

// 録画単位の方針変更によるエンコード追加依頼。
// docs/storage/retention.md §6「録画単位の方針変更」を参照。原本の有無 / 追加済みの
// 除外 / 409 翻訳 / ごみ箱で出さない、をそれぞれ固定する（送信成功は上の
// 「事後エンコードを依頼すると…」で確認済み）。
describe('RecordingDetailPage 事後エンコード追加 (AddEncodeProfilesAction)', () => {
  it('encodeProfiles（desired）にあるものは選択肢から外し、開いたフォームにだけ表示する', async () => {
    createFakeServer({
      recording: sampleRecording({ sizeBytes: 1_000_000, encodeProfiles: ['h264'] }),
      encodeProfiles: [{ name: 'h264' }, { name: 'h265' }],
    })

    await renderAt('/recordings/3')

    await userEvent.setup().click(await screen.findByRole('button', { name: /エンコードを追加/ }))
    expect(screen.getByText('追加済み: h264')).toBeInTheDocument()
    expect(screen.queryByRole('checkbox', { name: 'h264' })).not.toBeInTheDocument()
    expect(screen.getByRole('checkbox', { name: 'h265' })).toBeInTheDocument()
  })

  it('全プロファイルが追加済みなら、内容の無い追加枠を出さない', async () => {
    createFakeServer({
      recording: sampleRecording({ sizeBytes: 1_000_000, encodeProfiles: ['h264'] }),
      encodeProfiles: [{ name: 'h264' }],
    })

    await renderAt('/recordings/3')

    await screen.findByRole('heading', { name: '単体ページの録画' })
    expect(screen.queryByRole('checkbox')).not.toBeInTheDocument()
    expect(screen.queryByText('すべてのエンコードプロファイルが追加済みです。')).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /エンコードを追加/ })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '追加エンコードを依頼' })).not.toBeInTheDocument()
  })

  it('原本が無い録画では版タブを作らず、追加エンコードも出さない', async () => {
    createFakeServer({
      recording: sampleRecording({ encodeProfiles: [] }),
      encodeProfiles: [{ name: 'h264' }],
    })

    await renderAt('/recordings/3')

    await screen.findByRole('heading', { name: '単体ページの録画' })
    expect(screen.queryByRole('tab', { name: '版' })).not.toBeInTheDocument()
    expect(screen.queryByText(/原本/)).not.toBeInTheDocument()
    expect(screen.queryByRole('checkbox')).not.toBeInTheDocument()
  })

  // issue #271: 409 は「原本が active でない」の hedge 文言で、サーバーは英語のまま
  // 返す。`hasOriginal` の近似が破れて 409 になっても、英語文字列を出さず日本語に
  // 翻訳することを固定する。
  it('409 応答は英語のサーバー文字列を出さず、日本語の文言に翻訳する', async () => {
    const user = userEvent.setup()
    const rawEnglishMessage =
      'original media asset not active (deleted, deleting, or not yet ingested); cannot add encode profiles'
    createFakeServer({
      recording: sampleRecording({ sizeBytes: 500, encodeProfiles: [] }),
      encodeProfiles: [{ name: 'h264' }],
      encodePostResponse: () => jsonResponse({ error: rawEnglishMessage }, 409),
    })

    await renderAt('/recordings/3')
    await user.click(await screen.findByRole('button', { name: /エンコードを追加/ }))
    await user.click(await screen.findByRole('checkbox', { name: 'h264' }))
    await user.click(screen.getByRole('button', { name: '追加エンコードを依頼' }))

    expect(
      await screen.findByText(
        '原本の状態が変わったため追加できませんでした（削除済み・削除処理中・未取り込みのいずれか）。画面を更新してから再度お試しください。',
      ),
    ).toBeInTheDocument()
    expect(screen.queryByText(rawEnglishMessage)).not.toBeInTheDocument()
    expect(screen.queryByText(/deleted, deleting, or not yet ingested/)).not.toBeInTheDocument()
  })

  it('ごみ箱では追加エンコードのコントロールを一切出さない', async () => {
    createFakeServer({
      recording: sampleRecording({
        deletedAt: '2026-01-05T00:00:00Z',
        sizeBytes: 500,
        encodeProfiles: [],
      }),
      encodeProfiles: [{ name: 'h264' }],
    })

    await renderAt('/recordings/3')

    await screen.findByText('削除日時')
    expect(screen.queryByRole('button', { name: /エンコードを追加/ })).not.toBeInTheDocument()
    expect(screen.queryByRole('checkbox')).not.toBeInTheDocument()
  })
})

// issue #230（M6-2）: 録画 → ルールの導線。ruleId の有無で出し分け、ルール一覧に
// まだ ruleId が載っていない一時的な状態でも #N に落ちて壊れないことを固定する。
describe('RecordingDetailPage ルール導線 (issue #230)', () => {
  it('ruleId がある録画は「ルール」セクションを出し、ルール名がリンクになる', async () => {
    createFakeServer({
      recording: sampleRecording({ ruleId: 5, source: 'rule' }),
      rules: [sampleRule({ id: 5, name: 'ニュース全部' })],
    })

    await renderAt('/recordings/3')

    await selectDetailTab('番組')
    // 録画のしかたの行に「ルール「名前」」の形で出る（見出しにしない）。
    expect((await screen.findByText('録画のしかた')).nextElementSibling).toHaveTextContent('ルール「ニュース全部」')
    expect(await screen.findByRole('link', { name: 'ニュース全部' })).toHaveAttribute(
      'href',
      '/search?ruleId=5',
    )
    expect(screen.getByRole('link', { name: 'このルールの録画で絞る' })).toHaveAttribute(
      'href',
      '/recordings?ruleId=5',
    )
  })

  it('同名のルールは詳細のリンクでも id を添えて押し分ける', async () => {
    createFakeServer({
      recording: sampleRecording({ ruleId: 5, source: 'rule' }),
      rules: [sampleRule({ id: 5, name: '同名ルール' }), sampleRule({ id: 6, name: '同名ルール' })],
    })

    await renderAt('/recordings/3')

    await selectDetailTab('番組')
    expect(await screen.findByRole('link', { name: '同名ルール (#5)' })).toHaveAttribute(
      'href',
      '/search?ruleId=5',
    )
  })

  it('ruleId が無い録画には「ルール」セクションを出さない（手動予約由来）', async () => {
    createFakeServer({ recording: sampleRecording({ source: 'manual' }) })

    await renderAt('/recordings/3')

    await selectDetailTab('番組')
    await screen.findByText('録画のしかた')
    expect(screen.queryByText(/^ルール「/)).not.toBeInTheDocument()
    expect(screen.queryByRole('link', { name: 'このルールの録画で絞る' })).not.toBeInTheDocument()
  })

  // ルール一覧にその id が無い（新規作成直後でキャッシュが追いついていない等の
  // 一時的な状態。ルール削除では FK の ON DELETE SET NULL で ruleId 自体が省略され
  // セクションごと消えるので、これは削除の経路ではない）。`rules.find` が空を
  // 返す間は #N 表記に落ちる。
  it('ルール一覧にまだ載っていない ruleId でも #N 表記に落ちて壊れない', async () => {
    createFakeServer({
      recording: sampleRecording({ ruleId: 99, source: 'rule' }),
      rules: [sampleRule({ id: 1, name: '既知のルール' })],
    })

    await renderAt('/recordings/3')

    await selectDetailTab('番組')
    await screen.findByText('録画のしかた')
    expect(await screen.findByRole('link', { name: '#99' })).toHaveAttribute(
      'href',
      '/search?ruleId=99',
    )
  })

  it('ルール一覧が未解決の間は #N を出し、解決後にルール名へ差し替わる', async () => {
    let resolveRules!: (response: Response) => void
    const pendingRules = new Promise<Response>((resolve) => {
      resolveRules = resolve
    })
    createFakeServer({
      recording: sampleRecording({ ruleId: 5, source: 'rule' }),
      rulesResponse: () => pendingRules,
    })

    await renderAt('/recordings/3')

    await selectDetailTab('番組')
    // 録画単体は解決済みだがルール一覧は未解決の状態を明示的に作る。
    await screen.findByText('単体ページの録画')
    expect(screen.getByRole('link', { name: '#5' })).toHaveAttribute('href', '/search?ruleId=5')

    resolveRules(jsonResponse([sampleRule({ id: 5, name: '後から出るルール' })]))

    expect(await screen.findByRole('link', { name: '後から出るルール' })).toHaveAttribute(
      'href',
      '/search?ruleId=5',
    )
    expect(screen.queryByRole('link', { name: '#5' })).not.toBeInTheDocument()
  })
})

// #1018 の見直し: シリーズの導線・棚・終端カードの移動・メニュー・版タブの細部。
describe('RecordingDetailPage シリーズの導線と終端カードの移動 (#1018)', () => {
  const seriesEpisode = (id: number, startAt: string, overrides: Partial<Recording> = {}) =>
    sampleRecording({
      id,
      title: `作品X 第${id}話`,
      series: '作品X',
      startAt,
      sizeBytes: 1_000_000,
      encodedAssets: [{ profile: 'h264', sizeBytes: 900_000 }],
      ...overrides,
    })

  // 操作バーも棚も出ない状態（原本のみ・録画中・資産なし・ごみ箱）でも、シリーズへの導線は 1 つ出る。
  it.each([
    ['エンコード版のプレイヤー', {}],
    ['原本のみ', { encodedAssets: undefined }],
    ['録画中', { encodedAssets: undefined, sizeBytes: undefined, status: 'recording' as const }],
    ['資産なし', { encodedAssets: undefined, sizeBytes: undefined }],
    ['ごみ箱', { deletedAt: '2026-01-05T00:00:00Z' }],
  ] as [string, Partial<Recording>][])('シリーズの導線をタイトル行に出す: %s', async (_name, overrides) => {
    const origin = seriesEpisode(3, '2026-01-01T12:00:00Z', overrides)
    createFakeServer({ recording: origin, seriesRecordings: [origin] })

    await renderAt('/recordings/3')

    // 棚が無い幅（とごみ箱）向けのタイトル下の行。見出し語「シリーズ」で、タイトルの繰り返しに見せない。
    const row = await screen.findByTestId('recording-series-links')
    expect(within(row).getByRole('link', { name: 'このシリーズへ: 作品X' })).toHaveAttribute(
      'href',
      '/recordings/3/series',
    )
    expect(within(row).getByText('シリーズ')).toBeInTheDocument()
    // 棚がある状態では、棚の見出しのシリーズ名がシリーズ画面へのリンク（どの幅で見えるかは e2e ⑦ が測る）。
    const trash = overrides.deletedAt !== undefined
    const shelf = screen.queryByTestId('recording-series-shelf')
    if (trash) {
      expect(shelf).toBeNull()
    } else {
      expect(
        within(within(shelf!).getByRole('heading', { name: /作品X/ })).getByRole('link', { name: 'このシリーズへ: 作品X' }),
      ).toHaveAttribute('href', '/recordings/3/series')
    }
  })

  it('操作バーが無い状態では次のエピソードをシリーズの行に出し、バーがあるときは重ねて出さない', async () => {
    const next = seriesEpisode(4, '2026-01-08T12:00:00Z')
    const originalOnly = seriesEpisode(3, '2026-01-01T12:00:00Z', { encodedAssets: undefined })
    createFakeServer({ recording: originalOnly, seriesRecordings: [originalOnly, next] })
    await renderAt('/recordings/3')
    const row = await screen.findByTestId('recording-series-links')
    expect(await within(row).findByRole('link', { name: '次のエピソード: 作品X 第4話' })).toHaveAttribute(
      'href',
      '/recordings/4',
    )
    cleanup()

    const withPlayer = seriesEpisode(3, '2026-01-01T12:00:00Z')
    createFakeServer({ recording: withPlayer, seriesRecordings: [withPlayer, next] })
    await renderAt('/recordings/3')
    await screen.findByTestId('next-episode-link')
    expect(screen.getAllByRole('link', { name: '次のエピソード: 作品X 第4話' })).toHaveLength(1)
    expect(within(screen.getByTestId('recording-series-links')).queryByRole('link', { name: /次のエピソード/ })).toBeNull()
  })

  it('棚は過去の回を含めて新しい順に並べ、両側とも続きが無ければ本数と合計サイズを見出しに出す', async () => {
    stubViewport(true)
    const gib = 1024 * 1024 * 1024
    const big = { sizeBytes: gib, encodedAssets: [{ profile: 'h264', sizeBytes: gib }] }
    const past = seriesEpisode(2, '2025-12-25T12:00:00Z', big)
    const origin = seriesEpisode(3, '2026-01-01T12:00:00Z', big)
    const later = seriesEpisode(4, '2026-01-08T12:00:00Z', big)
    const { fetchMock } = createFakeServer({ recording: origin, seriesRecordings: [later, origin, past] })

    await renderAt('/recordings/3')

    const summary = await screen.findByTestId('series-shelf-summary')
    // 3 本 × (原本 1 GB + エンコード 1 GB)
    expect(summary).toHaveTextContent('3 本 · 6.0 GB')
    const shelf = screen.getByTestId('recording-series-shelf')
    const hrefs = within(within(shelf).getByRole('list')).getAllByRole('link').map((link) => link.getAttribute('href'))
    expect(hrefs).toEqual(['/recordings/4', '/recordings/3', '/recordings/2'])
    expect(within(shelf).getByRole('link', { name: /再生中/ })).toHaveAttribute('href', '/recordings/3')
    // 続きが無いときは行から数えるので、棚の件数は取らない。
    expect(fetchMock.mock.calls.some(([input]) => String(input).startsWith('/api/recording-shelves'))).toBe(false)
  })

  describe('シリーズ棚を開いている回の前後から 15 件ずつ読む (#2529)', () => {
    // id = 週番号。1 週ずつ新しくなる。
    const weekly = (count: number) =>
      Array.from({ length: count }, (_, index) =>
        seriesEpisode(index + 1, new Date(Date.UTC(2026, 0, 1 + index * 7, 12)).toISOString().replace('.000Z', 'Z')),
      )
    const shelfIds = () =>
      within(within(screen.getByTestId('recording-series-shelf')).getByRole('list'))
        .getAllByRole('link')
        .map((link) => Number(link.getAttribute('href')!.replace('/recordings/', '')))
    const range = (from: number, to: number) =>
      Array.from({ length: Math.abs(to - from) + 1 }, (_, index) => (from <= to ? from + index : from - index))

    it('初回の取得は古い側・新しい側とも limit=15 で、開いている回をカーソルにする', async () => {
      stubViewport(true)
      const rows = weekly(40)
      const origin = rows[19]!
      const { fetchMock } = createFakeServer({ recording: origin, seriesRecordings: rows })

      await renderAt('/recordings/20')
      await screen.findByTestId('series-shelf-summary')

      const shelfURLs = fetchMock.mock.calls
        .map(([input]) => new URL(String(input), 'http://localhost'))
        .filter((url) => url.pathname === '/api/recordings' && !url.searchParams.has('from'))
      expect(shelfURLs).toHaveLength(2)
      for (const url of shelfURLs) {
        expect(url.searchParams.get('seriesOf')).toBe('20')
        expect(url.searchParams.get('limit')).toBe('15')
        expect(url.searchParams.get('before')).toBe(origin.startAt)
        expect(url.searchParams.get('beforeId')).toBe('20')
      }
      expect(shelfURLs.map((url) => url.searchParams.get('order')).sort()).toEqual(['asc', 'desc'])
    })

    it('最新の回を開くと先頭から新しい順に並び、古い回を開くとその回の前後が並ぶ', async () => {
      stubViewport(true)
      const rows = weekly(40)
      createFakeServer({ recording: rows[39]!, seriesRecordings: rows })
      await renderAt('/recordings/40')
      await screen.findByTestId('series-shelf-summary')
      // 新しい側は空。開いている回が先頭で、古い側の 15 件が続く。
      expect(shelfIds()).toEqual(range(40, 25))
      cleanup()

      createFakeServer({ recording: rows[19]!, seriesRecordings: rows })
      await renderAt('/recordings/20')
      await screen.findByTestId('series-shelf-summary')
      // 新しい側の 15 件（35〜21）の下に開いている回、その下に古い側の 15 件（19〜5）。
      expect(shelfIds()).toEqual(range(35, 5))
      expect(within(screen.getByTestId('recording-series-shelf')).getByRole('link', { name: /再生中/ })).toHaveAttribute(
        'href',
        '/recordings/20',
      )
    })

    it('続きがあるときは棚の件数で本数を出し、読み進めて全件が揃っても本数は変わらない', async () => {
      stubViewport(true)
      const user = userEvent.setup()
      const rows = weekly(40)
      createFakeServer({ recording: rows[19]!, seriesRecordings: rows })
      await renderAt('/recordings/20')

      // 続きがある間は本数だけ（合計サイズは出さない）。
      await waitFor(() => expect(screen.getByTestId('series-shelf-summary').textContent).toBe('40 本'))
      // jsdom は IntersectionObserver が無いので、番兵の代わりにボタンが出る。
      await user.click(await screen.findByRole('button', { name: '古い回をさらに読み込む' }))
      await waitFor(() => expect(shelfIds()).toContain(1))
      expect(screen.getByTestId('series-shelf-summary').textContent).toBe('40 本')
      await user.click(screen.getByRole('button', { name: '新しい回をさらに読み込む' }))
      await waitFor(() => expect(shelfIds()).toContain(40))
      // 両側とも読み終えたら合計サイズも出る。本数は 40 のまま。
      await waitFor(() => expect(screen.getByTestId('series-shelf-summary').textContent).toMatch(/^40 本 · /))
      expect(shelfIds()).toEqual(range(40, 1))
    })

    it('続きがあっても棚の件数が取れない間は本数を出さない', async () => {
      stubViewport(true)
      const rows = weekly(40)
      createFakeServer({ recording: rows[19]!, seriesRecordings: rows, shelfCounts: {} })
      await renderAt('/recordings/20')

      await waitFor(() => expect(shelfIds()).toHaveLength(31))
      expect(screen.queryByTestId('series-shelf-summary')).toBeNull()
    })

    it('lg 未満の幅では棚の取得（seriesOf の一覧と recording-shelves）を走らせない', async () => {
      stubViewport(false)
      const rows = weekly(40)
      const { fetchMock } = createFakeServer({ recording: rows[19]!, seriesRecordings: rows })
      await renderAt('/recordings/20')
      // 次のエピソードの窓（`from` つき）が引けるまで待つ。棚の取得が走るなら同じ時機までに出る。
      await waitFor(() =>
        expect(fetchMock.mock.calls.some(([input]) => String(input).includes('from='))).toBe(true),
      )
      await screen.findByRole('heading', { name: '作品X 第20話' })

      const urls = fetchMock.mock.calls.map(([input]) => String(input))
      expect(urls.filter((target) => target.startsWith('/api/recordings?') && !target.includes('from='))).toEqual([])
      expect(urls.some((target) => target.startsWith('/api/recording-shelves'))).toBe(false)
    })
  })

  it('録画中の録画は棚で「再生中」ではなく「録画中」と出す', async () => {
    const origin = seriesEpisode(3, '2026-01-01T12:00:00Z', { status: 'recording', encodedAssets: undefined, sizeBytes: undefined })
    createFakeServer({ recording: origin, seriesRecordings: [origin] })

    await renderAt('/recordings/3')

    const shelf = await screen.findByTestId('recording-series-shelf')
    expect(shelf).toHaveTextContent('録画中')
    expect(shelf).not.toHaveTextContent('再生中')
  })

  it('終端カードから次の回へ移ると、履歴を積み、プレイヤーの DOM を作り直さず、移った先を再生する', async () => {
    const user = userEvent.setup()
    const playSpy = vi.spyOn(window.HTMLMediaElement.prototype, 'play').mockResolvedValue(undefined)
    const origin = seriesEpisode(3, '2026-01-01T12:00:00Z')
    const next = seriesEpisode(4, '2026-01-08T12:00:00Z')
    createFakeServer({ recording: origin, seriesRecordings: [origin, next] })
    const { router } = await renderAt('/recordings/3')
    const frame = await screen.findByTestId('recording-player-frame')
    await screen.findByTestId('next-episode-link')

    fireEvent.ended(await screen.findByLabelText('録画映像'))
    await user.click(within(await screen.findByTestId('recording-end-card')).getByRole('button', { name: '今すぐ再生' }))

    expect(await screen.findByRole('heading', { name: '作品X 第4話' })).toBeInTheDocument()
    // 全画面を保つため、プレイヤーの枠（全画面の対象）は同じ DOM 要素のまま中身だけが替わる。
    expect(screen.getByTestId('recording-player-frame')).toBe(frame)
    // 移った先の video が読み込まれたら再生を始める（カードの文言「N 秒後に再生」どおり）。
    expect(playSpy).not.toHaveBeenCalled()
    fireEvent.loadedMetadata(screen.getByLabelText('録画映像'))
    expect(playSpy).toHaveBeenCalledTimes(1)
    // 履歴を積んでいるので「戻る」で見ていた回へ戻れる。
    act(() => router.history.back())
    expect(await screen.findByRole('heading', { name: '作品X 第3話' })).toBeInTheDocument()
    expect(router.state.location.pathname).toBe('/recordings/3')
  })

  it('バーの「次のエピソード」で移っても再生は始めない', async () => {
    const user = userEvent.setup()
    const playSpy = vi.spyOn(window.HTMLMediaElement.prototype, 'play').mockResolvedValue(undefined)
    const origin = seriesEpisode(3, '2026-01-01T12:00:00Z')
    const next = seriesEpisode(4, '2026-01-08T12:00:00Z')
    createFakeServer({ recording: origin, seriesRecordings: [origin, next] })
    await renderAt('/recordings/3')

    await user.click(await screen.findByTestId('next-episode-link'))
    expect(await screen.findByRole('heading', { name: '作品X 第4話' })).toBeInTheDocument()
    fireEvent.loadedMetadata(screen.getByLabelText('録画映像'))
    expect(playSpy).not.toHaveBeenCalled()
  })

  it('終端カードに次のエピソードの題・放送日時とカウントダウンを出す', async () => {
    const origin = seriesEpisode(3, '2026-01-01T12:00:00Z')
    const next = seriesEpisode(4, '2026-01-08T12:00:00Z')
    createFakeServer({ recording: origin, seriesRecordings: [origin, next] })
    await renderAt('/recordings/3')

    fireEvent.ended(await screen.findByLabelText('録画映像'))

    const card = await screen.findByTestId('recording-end-card')
    expect(within(card).getByText('次のエピソード · 3 秒後に再生')).toBeInTheDocument()
    expect(card).toHaveTextContent('作品X 第4話')
    expect(card).toHaveTextContent('21:00')
    expect(within(card).getByTestId('end-card-countdown-ring')).toBeInTheDocument()
    expect(card.querySelector('img')).toHaveAttribute('src', '/api/media/recordings/4/thumbnail?fixture=1')
  })

  // 次の回へ移ってもページ（プレイヤーの枠）は作り直さない（全画面を保つため）。録画ごとの状態は
  // RecordingDetail とプレイヤーが録画 id の変化で既定へ戻す。戻さないと前の回の状態が次の回に漏れる。
  it('次の回へ移ると、開いていたタブと説明の展開を既定に戻す', async () => {
    const user = userEvent.setup()
    const origin = seriesEpisode(3, '2026-01-01T12:00:00Z', { description: '第3話の説明' })
    const next = seriesEpisode(4, '2026-01-08T12:00:00Z', { description: '第4話の説明' })
    createFakeServer({ recording: origin, seriesRecordings: [origin, next] })
    await renderAt('/recordings/3')

    await selectDetailTab('記録')
    await user.click(await screen.findByTestId('recording-description'))
    expect(screen.getByTestId('recording-description')).toHaveAttribute('aria-expanded', 'true')

    await user.click(await screen.findByTestId('next-episode-link'))
    expect(await screen.findByRole('heading', { name: '作品X 第4話' })).toBeInTheDocument()
    // 既定のタブ（デスクトップは「版」）。テストの既定は matchMedia 無しなのでデスクトップ扱い。
    expect(screen.getByRole('tab', { name: '版' })).toHaveAttribute('aria-selected', 'true')
    expect(screen.getByRole('tab', { name: '記録' })).toHaveAttribute('aria-selected', 'false')
    expect(screen.getByTestId('recording-description')).toHaveAttribute('aria-expanded', 'false')
  })

  it('次の回へ移ると、選んだ画質を既定に戻し、映像と版タブの「再生中」を一致させる', async () => {
    const user = userEvent.setup()
    const assets = [
      { profile: 'h264-720p', sizeBytes: 900_000 },
      { profile: 'h264-cut', sizeBytes: 700_000, cut: true },
    ]
    const origin = seriesEpisode(3, '2026-01-01T12:00:00Z', { encodedAssets: assets })
    const next = seriesEpisode(4, '2026-01-08T12:00:00Z', { encodedAssets: assets })
    createFakeServer({ recording: origin, seriesRecordings: [origin, next] })
    const { router } = await renderAt('/recordings/3')
    await screen.findByTestId('next-episode-link')

    await user.click(screen.getByRole('button', { name: '再生設定' }))
    await user.click(screen.getByRole('menuitem', { name: '画質' }))
    const cut = screen.getAllByRole('menuitemradio').find((item) => item.textContent?.includes('h264-cut'))
    await user.click(cut!)
    expect(screen.getByLabelText('録画映像')).toHaveAttribute('src', '/api/media/recordings/3/file?profile=h264-cut&fixture=1')

    await user.click(screen.getByTestId('next-episode-link'))
    expect(await screen.findByRole('heading', { name: '作品X 第4話' })).toBeInTheDocument()
    expect(screen.getByLabelText('録画映像')).toHaveAttribute('src', '/api/media/recordings/4/file?profile=h264-720p&fixture=1')
    await selectDetailTab('版')
    const playing = within(screen.getByRole('list', { name: '録画の版' }))
      .getAllByTestId('recording-version-row')
      .filter((row) => within(row).queryByText('再生中') !== null)
      .map((row) => row.textContent)
    expect(playing).toHaveLength(1)
    expect(playing[0]).toMatch(/^h264-720p再生中/)

    // 「戻る」で前の回へ戻っても、プレイヤーだけが前の選択（カット版）に戻らない。
    act(() => router.history.back())
    expect(await screen.findByRole('heading', { name: '作品X 第3話' })).toBeInTheDocument()
    expect(screen.getByLabelText('録画映像')).toHaveAttribute('src', '/api/media/recordings/3/file?profile=h264-720p&fixture=1')
    await selectDetailTab('版')
    expect(
      within(screen.getByRole('list', { name: '録画の版' }))
        .getAllByTestId('recording-version-row')
        .filter((row) => within(row).queryByText('再生中') !== null)
        .map((row) => row.textContent?.split('再生中')[0]),
    ).toEqual(['h264-720p'])
  })

  it('未保存の編集から次の回へ移ると確認し、破棄後は移動先に下書きを持ち越さない', async () => {
    const user = userEvent.setup()
    const origin = seriesEpisode(3, '2026-01-01T12:00:00Z')
    const next = seriesEpisode(4, '2026-01-08T12:00:00Z')
    createFakeServer({
      recording: origin,
      seriesRecordings: [origin, next],
      chapters: {
        version: 'chapters-v1',
        detectionPending: false,
        source: 'auto',
        spans: [{ startMs: 10_000, endMs: 20_000, label: 'CM', cut: true }],
      },
    })
    const { queryClient, router } = await renderAt('/recordings/3')
    // 移動先のチャプターを先に取得しておく（取得待ちで編集器が一度消える経路に頼らない）。
    await queryClient.fetchQuery({
      queryKey: getGetRecordingChaptersQueryKey(4),
      queryFn: () => getRecordingChapters(4),
    })

    await screen.findByTestId('recording-player-frame')
    await user.click(screen.getByRole('button', { name: '再生設定' }))
    await user.click(screen.getByRole('menuitem', { name: 'チャプターを直す' }))
    const editor = await screen.findByTestId('chapter-edit-layout')
    const label = await within(editor).findByLabelText('ラベル')
    await user.clear(label)
    await user.type(label, '前の回の下書き')
    expect(editor).toHaveTextContent('未保存の変更があります')

    const navigateToNext = () => {
      void router.navigate({ to: '/recordings/$id', params: { id: '4' }, hash: '' })
    }
    act(navigateToNext)
    const confirmation = await screen.findByTestId('chapter-exit-confirmation')
    expect(confirmation).toHaveTextContent('未保存の変更があります')
    await user.click(within(confirmation).getByRole('button', { name: '編集を続ける' }))
    expect(screen.queryByTestId('chapter-exit-confirmation')).toBeNull()
    expect(within(screen.getByTestId('chapter-edit-layout')).getByLabelText('ラベル')).toHaveValue('前の回の下書き')

    act(navigateToNext)
    const blockedConfirmation = await screen.findByTestId('chapter-exit-confirmation')
    await user.click(within(blockedConfirmation).getByRole('button', { name: '変更を捨てる' }))
    expect(await screen.findByRole('heading', { name: '作品X 第4話' })).toBeInTheDocument()
    expect(screen.queryByTestId('chapter-edit-layout')).toBeNull()
    await user.click(screen.getByRole('button', { name: '再生設定' }))
    await user.click(screen.getByRole('menuitem', { name: 'チャプターを直す' }))
    const nextEditor = await screen.findByTestId('chapter-edit-layout')
    expect(within(nextEditor).getByLabelText('ラベル')).toHaveValue('CM')
    expect(nextEditor).not.toHaveTextContent('未保存の変更があります')
    expect(nextEditor).not.toHaveTextContent('サーバー側の内容が変わりました')
  })

  describe('RecordingDetailPage チャプター編集モードの出入りと離脱', () => {
    const chapters = {
      version: 'chapters-v1',
      detectionPending: false,
      source: 'auto' as const,
      spans: [{ startMs: 10_000, endMs: 20_000, label: 'CM', cut: true }],
    }
    const enterEditing = async (user: ReturnType<typeof userEvent.setup>) => {
      await screen.findByTestId('recording-player-frame')
      await user.click(screen.getByRole('button', { name: '再生設定' }))
      await user.click(await screen.findByRole('menuitem', { name: 'チャプターを直す' }))
      return screen.findByTestId('chapter-edit-layout')
    }
    const dirtyDraft = async (user: ReturnType<typeof userEvent.setup>, editor: HTMLElement) => {
      const label = within(editor).getByLabelText('ラベル')
      await user.clear(label)
      await user.type(label, '直した')
    }
    const retryRequests = (fetchMock: ReturnType<typeof createFakeServer>['fetchMock']) =>
      fetchMock.mock.calls.filter(([url, init]) => String(url).endsWith('/3/cm-detection/retry') && init?.method === 'POST')

    it.each([
      [false, '再検出するとロゴの区間が出ます'],
      [true, '切りすぎ 0 件・見逃し 0 件'],
    ])('編集画面で材料の有無（%s）と候補ゼロを区別する', async (materialsAvailable, message) => {
      const user = userEvent.setup()
      const origin = seriesEpisode(3, '2026-01-01T12:00:00Z')
      const { fetchMock } = createFakeServer({
        recording: origin,
        chapters,
        chapterReview: { materialsAvailable, logoRanges: [], candidates: [], autoSpans: [] },
      })
      await renderAt('/recordings/3')
      await screen.findByTestId('recording-player-frame')
      const reviewRequests = () => fetchMock.mock.calls.filter(([url]) => String(url).endsWith('/3/chapter-review'))
      expect(reviewRequests()).toHaveLength(0)
      const editor = await enterEditing(user)
      expect(await within(editor).findByText(message)).toBeInTheDocument()
      expect(reviewRequests()).toHaveLength(1)
      expect(within(editor).queryByText(materialsAvailable ? '再検出するとロゴの区間が出ます' : '切りすぎ 0 件・見逃し 0 件')).toBeNull()
      expect(within(editor).queryByRole('button', { name: '再検出' }) !== null).toBe(!materialsAvailable)
    })

    it('確認済みでも最新の自動検出の CM とロゴを下書きとは別の帯に出す', async () => {
      const user = userEvent.setup()
      createFakeServer({
        recording: seriesEpisode(3, '2026-01-01T12:00:00Z'),
        chapters: { ...chapters, source: 'user' },
        chapterReview: {
          materialsAvailable: true,
          logoRanges: [{ startMs: 2000, endMs: 9000 }],
          candidates: [],
          autoSpans: [
            { startMs: 30_000, endMs: 45_000, cut: true },
            { startMs: 50_000, endMs: 60_000, cut: false },
          ],
        },
      })
      await renderAt('/recordings/3')
      const video = await screen.findByLabelText('録画映像')
      Object.defineProperty(video, 'duration', { value: 100 })
      fireEvent.loadedMetadata(video)
      const editor = await enterEditing(user)
      const overview = within(editor).getByTestId('chapter-filmstrip-overview')
      expect(within(editor).getByTestId('chapter-source')).toHaveTextContent('確認済み')
      expect(await within(overview).findByTestId('chapter-overview-auto')).toHaveStyle({ left: '30%', width: '15%' })
      expect(within(overview).getByTestId('chapter-overview-logo')).toHaveStyle({ left: '2%' })
      expect(within(overview).getByTestId('chapter-overview-draft')).toHaveStyle({ left: '10%', width: '10%' })
      expect(within(editor).queryByRole('button', { name: '再検出' })).toBeNull()
    })

    it.each([true, false])('材料が無い録画の再検出は原本の有無（%s）で可否が変わる', async (hasOriginal) => {
      const user = userEvent.setup()
      const { fetchMock } = createFakeServer({
        recording: seriesEpisode(3, '2026-01-01T12:00:00Z', {
          sizeBytes: hasOriginal ? 1_000_000 : undefined,
          cmDetection: { state: 'detected' },
        }),
        chapters,
        cmDetectCapability: true,
        chapterReview: { materialsAvailable: false, logoRanges: [], candidates: [], autoSpans: chapters.spans },
      })
      const { queryClient } = await renderAt('/recordings/3')
      const video = await screen.findByLabelText('録画映像')
      Object.defineProperty(video, 'duration', { value: 100 })
      fireEvent.loadedMetadata(video)
      const editor = await enterEditing(user)
      expect(await within(editor).findByText('再検出するとロゴの区間が出ます')).toBeInTheDocument()
      await waitFor(() => expect(queryClient.getQueryState(getGetCapabilitiesQueryKey())?.status).toBe('success'))
      expect(within(editor).getByTestId('chapter-overview-draft')).toBeInTheDocument()
      expect(within(editor).queryByTestId('chapter-overview-logo')).toBeNull()
      expect(within(editor).queryByTestId('chapter-overview-auto')).toBeNull()
      const retry = within(editor).getByRole('button', { name: '再検出' })
      expect(retry).toHaveProperty('disabled', !hasOriginal)
      await user.click(retry)
      if (hasOriginal) {
        expect(await screen.findByTestId('chapter-detecting')).toBeInTheDocument()
        expect(retryRequests(fetchMock)).toHaveLength(1)
      } else {
        expect(retryRequests(fetchMock)).toHaveLength(0)
      }
    })

    it.each(['auto', 'user'] as const)('下書きがある録画（%s）は再検出で編集内容を失わない', async (source) => {
      const user = userEvent.setup()
      const { fetchMock } = createFakeServer({
        recording: seriesEpisode(3, '2026-01-01T12:00:00Z', {
          sizeBytes: 1_000_000,
          cmDetection: { state: 'detected' },
        }),
        chapters: { ...chapters, source },
        cmDetectCapability: true,
      })
      await renderAt('/recordings/3')
      const editor = await enterEditing(user)
      const retry = await within(editor).findByRole('button', { name: '再検出' })
      await waitFor(() => expect(retry).toBeEnabled())
      await dirtyDraft(user, editor)
      if (source === 'auto') {
        expect(retry).toBeDisabled()
        await user.click(retry)
        expect(retryRequests(fetchMock)).toHaveLength(0)
      } else {
        expect(retry).toBeEnabled()
        await user.click(retry)
        expect(await screen.findByText('CM 検出を再試行します')).toBeInTheDocument()
        expect(retryRequests(fetchMock)).toHaveLength(1)
        for (const path of ['/3/chapters', '/3/chapter-review']) {
          await waitFor(() => expect(fetchMock.mock.calls.filter(([url]) => String(url).endsWith(path))).toHaveLength(2))
        }
        await waitFor(() => expect(retry).toBeDisabled())
      }
      expect(within(editor).getByLabelText('ラベル')).toHaveValue('直した')
      expect(screen.getByTestId('chapter-edit-layout')).toBe(editor)
    })

    it('候補の取得が 500 で失敗したとき、取得失敗を表示する', async () => {
      const user = userEvent.setup()
      const origin = seriesEpisode(3, '2026-01-01T12:00:00Z')
      createFakeServer({
        recording: origin,
        chapters,
        chapterReviewResponse: () => jsonResponse({ error: 'unavailable' }, 500),
      })
      await renderAt('/recordings/3')
      const editor = await enterEditing(user)

      expect(await within(editor).findByText('要確認の候補を読み込めませんでした')).toBeInTheDocument()
      expect(within(editor).queryByText('切りすぎ 0 件・見逃し 0 件')).toBeNull()
      expect(within(editor).queryByText('再検出するとロゴの区間が出ます')).toBeNull()
    })

    it('編集モードの出入りで <video> を作り直さず、再生位置を保つ', async () => {
      const user = userEvent.setup()
      const origin = seriesEpisode(3, '2026-01-01T12:00:00Z')
      createFakeServer({ recording: origin, seriesRecordings: [origin], chapters })
      await renderAt('/recordings/3')
      const video = (await screen.findByLabelText('録画映像')) as HTMLVideoElement
      Object.defineProperty(video, 'duration', { configurable: true, value: 120 })
      video.currentTime = 51.5

      await enterEditing(user)
      expect(screen.getByLabelText('録画映像')).toBe(video)
      expect(video.currentTime).toBe(51.5)

      await user.click(screen.getByRole('button', { name: 'やめる' }))
      await waitFor(() => expect(screen.queryByTestId('chapter-edit-layout')).toBeNull())
      expect(screen.getByLabelText('録画映像')).toBe(video)
      expect(video.currentTime).toBe(51.5)
    })

    it('編集中に終端へ達しても終端カードを出さず、次の回へ自動遷移しない', async () => {
      vi.useFakeTimers({ shouldAdvanceTime: true })
      try {
        const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime })
        const origin = seriesEpisode(3, '2026-01-01T12:00:00Z')
        const next = seriesEpisode(4, '2026-01-08T12:00:00Z')
        createFakeServer({ recording: origin, seriesRecordings: [origin, next], chapters })
        const { router } = await renderAt('/recordings/3')
        await enterEditing(user)

        fireEvent.ended(screen.getByLabelText('録画映像'))
        await act(async () => vi.advanceTimersByTimeAsync(4000))
        expect(screen.queryByTestId('recording-end-card')).toBeNull()
        expect(router.state.location.pathname).toBe('/recordings/3')
      } finally {
        vi.useRealTimers()
      }
    })

    it('下書きが綺麗なまま別の録画へ移ると、移動先は編集モードで開かない', async () => {
      const user = userEvent.setup()
      const origin = seriesEpisode(3, '2026-01-01T12:00:00Z')
      const next = seriesEpisode(4, '2026-01-08T12:00:00Z')
      createFakeServer({ recording: origin, seriesRecordings: [origin, next], chapters })
      const { router } = await renderAt('/recordings/3')
      await enterEditing(user)

      act(() => {
        void router.navigate({ to: '/recordings/$id', params: { id: '4' }, hash: '' })
      })
      expect(await screen.findByRole('heading', { name: '作品X 第4話' })).toBeInTheDocument()
      expect(screen.queryByTestId('chapter-edit-layout')).toBeNull()
      expect(screen.queryByTestId('chapter-exit-confirmation')).toBeNull()

      // 元の録画へ戻っても編集モードは復活しない。
      act(() => {
        void router.navigate({ to: '/recordings/$id', params: { id: '3' }, hash: '' })
      })
      expect(await screen.findByRole('heading', { name: '作品X 第3話' })).toBeInTheDocument()
      expect(screen.queryByTestId('chapter-edit-layout')).toBeNull()
    })

    it('やめる: 下書きが綺麗なら確認せず戻り、未保存なら確認を出す', async () => {
      const user = userEvent.setup()
      const origin = seriesEpisode(3, '2026-01-01T12:00:00Z')
      createFakeServer({ recording: origin, seriesRecordings: [origin], chapters })
      await renderAt('/recordings/3')

      await enterEditing(user)
      await user.click(screen.getByRole('button', { name: 'やめる' }))
      expect(screen.queryByTestId('chapter-exit-confirmation')).toBeNull()
      await waitFor(() => expect(screen.queryByTestId('chapter-edit-layout')).toBeNull())

      const editor = await enterEditing(user)
      await dirtyDraft(user, editor)
      await user.click(screen.getByRole('button', { name: 'やめる' }))
      expect(await screen.findByTestId('chapter-exit-confirmation')).toBeInTheDocument()
      expect(screen.getByTestId('chapter-edit-layout')).toBeInTheDocument()
    })
  })

  it('棚のサムネイルに視聴の進み線を重ねる（視聴済みは全幅、途中は保存位置の割合、未視聴は出さない）', async () => {
    const watched = seriesEpisode(2, '2025-12-25T12:00:00Z', { watchedAt: '2026-01-02T00:00:00Z' })
    const origin = seriesEpisode(3, '2026-01-01T12:00:00Z', { resumePositionMs: 450_000, durationMs: 1_800_000 })
    const unwatched = seriesEpisode(4, '2026-01-08T12:00:00Z')
    stubViewport(true)
    createFakeServer({ recording: origin, seriesRecordings: [unwatched, origin, watched] })
    await renderAt('/recordings/3')

    const shelf = await screen.findByTestId('recording-series-shelf')
    await waitFor(() => expect(within(within(shelf).getByRole('list')).getAllByRole('link')).toHaveLength(3))
    const widthOf = (href: string) => {
      const link = within(within(shelf).getByRole('list')).getAllByRole('link').find((item) => item.getAttribute('href') === href)!
      const line = link.querySelector<HTMLElement>('[data-testid="series-shelf-progress-line"] > div')
      return line?.style.width
    }
    expect(widthOf('/recordings/2')).toBe('100%')
    expect(widthOf('/recordings/3')).toBe('25%')
    expect(widthOf('/recordings/4')).toBeUndefined()
  })
})

describe('RecordingDetailPage 自動チャプターの確認 (#1066)', () => {
  const recordingWithEncodedAsset = () =>
    sampleRecording({ encodedAssets: [{ profile: 'web', sizeBytes: 500 }] })
  const enterEditing = async (user: ReturnType<typeof userEvent.setup>) => {
    await screen.findByTestId('recording-player-frame')
    await user.click(screen.getByRole('button', { name: '再生設定' }))
    await user.click(await screen.findByRole('menuitem', { name: 'チャプターを直す' }))
    return screen.findByTestId('chapter-edit-layout')
  }
  const chapterEditPut = (fetchMock: ReturnType<typeof createFakeServer>['fetchMock']) =>
    fetchMock.mock.calls.find(([input, init]) =>
      new URL(String(input), 'http://localhost').pathname === '/api/recordings/3/chapter-edits' &&
      init?.method === 'PUT',
    )

  it('未変更の自動層を確認し、GET の spans と version をそのまま PUT する', async () => {
    const user = userEvent.setup()
    const chapters: RecordingChapters = {
      version: 'detected-v1',
      detectionPending: false,
      source: 'auto',
      spans: [{ startMs: 10_000, endMs: 20_000, label: 'CM', cut: true }],
    }
    const { fetchMock } = createFakeServer({ recording: recordingWithEncodedAsset(), chapters })
    const { queryClient } = await renderAt('/recordings/3')
    const encodeQueueKey = getGetEncodeQueueQueryKey()
    queryClient.setQueryData<unknown>(encodeQueueKey, { queued: 0, running: 0, awaitingReview: 1 })
    await enterEditing(user)

    const confirmButton = await screen.findByRole('button', { name: 'このまま確認' })
    expect(confirmButton).toBeEnabled()
    await user.click(confirmButton)

    await waitFor(() => expect(screen.queryByTestId('chapter-edit-layout')).not.toBeInTheDocument())
    const request = chapterEditPut(fetchMock)
    expect(request).toBeDefined()
    expect(JSON.parse(String(request?.[1]?.body))).toEqual({
      version: 'detected-v1',
      spans: [{ startMs: 10_000, endMs: 20_000, label: 'CM', cut: true }],
    })
    await waitFor(() => {
      expect(queryClient.getQueryState(encodeQueueKey)?.isInvalidated).toBe(true)
    })

    const confirmedEditor = await enterEditing(user)
    expect(within(confirmedEditor).getByTestId('chapter-source')).toHaveTextContent('確認済み')
    await waitFor(() => expect(screen.getByRole('button', { name: '保存' })).toBeDisabled())
  })

  it('空の自動層も空の spans のまま確認できる', async () => {
    const user = userEvent.setup()
    const chapters: RecordingChapters = {
      version: 'empty-auto-v1',
      detectionPending: false,
      source: 'auto',
      spans: [],
    }
    const { fetchMock } = createFakeServer({ recording: recordingWithEncodedAsset(), chapters })
    await renderAt('/recordings/3')
    await enterEditing(user)

    await user.click(await screen.findByRole('button', { name: 'このまま確認' }))

    await waitFor(() => expect(screen.queryByTestId('chapter-edit-layout')).not.toBeInTheDocument())
    const request = chapterEditPut(fetchMock)
    expect(request).toBeDefined()
    expect(JSON.parse(String(request?.[1]?.body))).toEqual({ version: 'empty-auto-v1', spans: [] })
  })

  it('確認済みで未変更なら主ボタンを押せない', async () => {
    const user = userEvent.setup()
    const chapters: RecordingChapters = {
      version: 'user-v1',
      detectionPending: false,
      source: 'user',
      spans: [{ startMs: 10_000, endMs: 20_000, label: 'CM', cut: true }],
    }
    createFakeServer({ recording: recordingWithEncodedAsset(), chapters })
    await renderAt('/recordings/3')
    await enterEditing(user)

    await waitFor(() => expect(screen.getByRole('button', { name: '保存' })).toBeDisabled())
    expect(screen.queryByRole('button', { name: 'このまま確認' })).not.toBeInTheDocument()
  })

  it('stale な下書きは主ボタンで保存できない', async () => {
    const user = userEvent.setup()
    const chapters: RecordingChapters = {
      version: 'detected-v1',
      detectionPending: false,
      source: 'auto',
      spans: [{ startMs: 10_000, endMs: 20_000, label: 'CM', cut: true }],
    }
    const server = createFakeServer({ recording: recordingWithEncodedAsset(), chapters })
    const { queryClient } = await renderAt('/recordings/3')
    const editor = await enterEditing(user)
    const label = within(editor).getByLabelText('ラベル')
    await user.clear(label)
    await user.type(label, '手動修正')

    server.setChapters({
      ...chapters,
      version: 'detected-v2',
      spans: [{ startMs: 30_000, endMs: 40_000, label: 'CM', cut: true }],
    })
    await act(async () => {
      await queryClient.invalidateQueries({ queryKey: getGetRecordingChaptersQueryKey(3) })
    })

    expect(await screen.findByTestId('chapter-stale')).toBeInTheDocument()
    await waitFor(() => expect(screen.getByRole('button', { name: '保存' })).toBeDisabled())
  })

  it('検出中はチャプター編集へ入れず、確認ボタンも出さない', async () => {
    const user = userEvent.setup()
    const chapters: RecordingChapters = {
      version: 'detected-v1',
      detectionPending: true,
      source: 'auto',
      spans: [{ startMs: 10_000, endMs: 20_000, label: 'CM', cut: true }],
    }
    createFakeServer({ recording: recordingWithEncodedAsset(), chapters })
    await renderAt('/recordings/3')
    expect(await screen.findByTestId('chapter-detecting')).toBeInTheDocument()
    await screen.findByTestId('recording-player-frame')
    await user.click(screen.getByRole('button', { name: '再生設定' }))
    expect(screen.queryByRole('menuitem', { name: 'チャプターを直す' })).not.toBeInTheDocument()
    expect(screen.queryByTestId('chapter-edit-layout')).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'このまま確認' })).not.toBeInTheDocument()
  })

  it('cut-only asset がある録画も原本 TS から編集でき、編集開始で player を作り直さない', async () => {
    const user = userEvent.setup()
    const chapters: RecordingChapters = {
      version: 'recording-ts-v1',
      detectionPending: false,
      source: 'auto',
      spans: [{ startMs: 10_000, endMs: 20_000, label: 'CM', cut: true }],
    }
    createFakeServer({
      recording: sampleRecording({
        sizeBytes: 1_000_000,
        encodeProfiles: ['cut-only'],
        encodedAssets: [{ profile: 'cut-only', cut: true, sizeBytes: 500_000 }],
        playbackUrl: '/api/media/stores/media/recordings/3/ts/v1',
      }),
      chapters,
    })
    await renderAt('/recordings/3')
    await user.click(await screen.findByTestId('recording-playback-start'))
    const video = (await screen.findByLabelText('録画映像')) as HTMLVideoElement
    const tsUrl = '/api/media/stores/media/recordings/3/ts/v1'
    await waitFor(() => expect(video.getAttribute('data-ts-source')).toBe(tsUrl))

    await user.click(screen.getByRole('button', { name: '再生設定' }))
    await user.click(await screen.findByRole('menuitem', { name: 'チャプターを直す' }))
    await screen.findByTestId('chapter-edit-layout')

    expect(screen.getByLabelText('録画映像')).toBe(video)
    expect(video.getAttribute('data-ts-source')).toBe(tsUrl)
  })

  it('原本 TS の reset API が失敗したら編集画面と下書きを保つ', async () => {
    const user = userEvent.setup()
    const { fetchMock } = createFakeServer({
      recording: sampleRecording({
        sizeBytes: 1_000_000,
        encodeProfiles: ['cut-only'],
        encodedAssets: [{ profile: 'cut-only', cut: true, sizeBytes: 500_000 }],
        playbackUrl: '/api/media/stores/media/recordings/3/ts/v1',
      }),
      chapters: {
        version: 'user-v1',
        detectionPending: false,
        source: 'user',
        spans: [{ startMs: 10_000, endMs: 20_000, label: 'CM', cut: true }],
      },
      chapterDeleteResponse: () => jsonResponse({ error: 'server error' }, 500),
    })
    await renderAt('/recordings/3')
    await user.click(await screen.findByTestId('recording-playback-start'))
    const editor = await enterEditing(user)
    const label = within(editor).getByLabelText('ラベル')
    await user.clear(label)
    await user.type(label, '直した')

    await user.click(screen.getByRole('button', { name: '自動に戻す' }))

    await waitFor(() => expect(screen.queryByTestId('chapter-edit-layout')).toBeInTheDocument())
    await waitFor(() => expect(fetchMock.mock.calls.some(([input, init]) =>
      new URL(String(input), 'http://localhost').pathname === '/api/recordings/3/chapter-edits' && init?.method === 'DELETE',
    )).toBe(true))
    expect(screen.getByTestId('chapter-edit-layout')).toBeInTheDocument()
    expect(within(screen.getByTestId('chapter-edit-layout')).getByLabelText('ラベル')).toHaveValue('直した')
  })

  it('版タブからカット版と原本 TS を切り替え、再生中表示を追従させる', async () => {
    const user = userEvent.setup()
    createFakeServer({
      recording: sampleRecording({
        sizeBytes: 1_000_000,
        encodeProfiles: ['cut-only'],
        encodedAssets: [{ profile: 'cut-only', cut: true, sizeBytes: 500_000, cutStale: true }],
        playbackUrl: '/api/media/stores/media/recordings/3/ts/v1',
      }),
    })
    await renderAt('/recordings/3')
    await selectDetailTab('版')

    const originalButton = await screen.findByRole('button', { name: '原本 TS を再生' })
    await user.click(screen.getByRole('button', { name: 'カット版 (cut-only)を再生' }))
    await waitFor(() => expect(screen.getByRole('button', { name: 'カット版 (cut-only)を再生' })).toBeDisabled())
    const cutRow = screen.getByTestId('recording-version-row')
    expect(within(cutRow).getByText('再生中')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '作り直す' })).toBeInTheDocument()

    await user.click(originalButton)
    await waitFor(() => expect(document.querySelector('video')?.getAttribute('data-ts-source'))
      .toBe('/api/media/stores/media/recordings/3/ts/v1'))
    await waitFor(() => expect(within(screen.getByTestId('recording-original-row')).getByText('再生中')).toBeInTheDocument())
    expect(within(cutRow).queryByText('再生中')).not.toBeInTheDocument()
  })

  it('非カット版の再生中に版タブでカット版を選ぶと、映像もカット版に替わる', async () => {
    // カット版だけの録画では既定もカット版になり、選んだ版が届いていなくても通ってしまう。
    // 既定（非カット版）と違う版を選び、再生中表示ではなく映像の src を見る。
    const user = userEvent.setup()
    createFakeServer({
      recording: sampleRecording({
        sizeBytes: 1_000_000,
        encodeProfiles: ['hd', 'cut-only'],
        encodedAssets: [
          { profile: 'hd', sizeBytes: 900_000 },
          { profile: 'cut-only', cut: true, sizeBytes: 500_000, keepRanges: [{ startMs: 0, endMs: 1000 }] },
        ],
      }),
    })
    await renderAt('/recordings/3')
    await selectDetailTab('版')
    await user.click(await screen.findByRole('button', { name: 'hdを再生' }))
    await waitFor(() => expect(screen.getByLabelText('録画映像')).toHaveAttribute('src', '/api/media/recordings/3/file?profile=hd&fixture=1'))

    await user.click(screen.getByRole('button', { name: 'カット版 (cut-only)を再生' }))
    await waitFor(() => expect(screen.getByRole('button', { name: 'カット版 (cut-only)を再生' })).toBeDisabled())
    expect(screen.getByLabelText('録画映像')).toHaveAttribute('src', '/api/media/recordings/3/file?profile=cut-only&fixture=1')
  })

  it('原本がない古いカット版には作り直し操作を出さない', async () => {
    createFakeServer({
      recording: sampleRecording({
        encodedAssets: [{ profile: 'cut-only', cut: true, cutStale: true, sizeBytes: 500_000 }],
      }),
    })
    await renderAt('/recordings/3')

    await screen.findByRole('region', { name: '再生' })
    expect(screen.queryByRole('button', { name: '作り直す' })).not.toBeInTheDocument()
  })
})

describe('RecordingDetailPage メニューと版タブの細部 (#1018)', () => {
  it('⋮ の「ルールを開く」にルール名を添える', async () => {
    createFakeServer({
      recording: sampleRecording({ ruleId: 5, source: 'rule' }),
      rules: [sampleRule({ id: 5, name: 'ニュース全部' })],
    })
    await renderAt('/recordings/3')

    const menu = await openRecordingMenu()
    await waitFor(() => expect(within(menu).getByTestId('menu-rule-name')).toHaveTextContent('ニュース全部'))
  })

  it('原本が無い録画では「CM 検出をやり直す」を押せない形で出す', async () => {
    createFakeServer({
      recording: sampleRecording({
        encodedAssets: [{ profile: 'web', sizeBytes: 500_000 }],
        cmDetection: { state: 'failed', stage: 'logo' },
      }),
      cmDetectCapability: true,
    })
    await renderAt('/recordings/3')

    await openRecordingMenu()
    await waitFor(() => expect(screen.getByRole('menuitem', { name: 'CM 検出をやり直す' })).toHaveAttribute('aria-disabled', 'true'))
  })

  it('原本の保持が既定どおりなら「ルールの既定」と添える', async () => {
    createFakeServer({
      recording: sampleRecording({ ruleId: 5, source: 'rule', sizeBytes: 1_000_000, keepOriginal: 'always' }),
      rules: [sampleRule({ id: 5, keepOriginal: 'always' })],
    })
    await renderAt('/recordings/3')

    await selectDetailTab('版')
    expect(await screen.findByText('原本: 常に保持（ルールの既定）')).toBeInTheDocument()
  })

  it('説明は番組タブに繰り返さず、タイトル行の 1 か所だけに出す（押すと全文を開く）', async () => {
    const user = userEvent.setup()
    createFakeServer({ recording: sampleRecording({ description: '説明の本文です' }) })
    await renderAt('/recordings/3')

    const description = await screen.findByTestId('recording-description')
    await selectDetailTab('番組')
    expect(screen.getAllByText('説明の本文です')).toHaveLength(1)
    expect(description).toHaveAttribute('aria-expanded', 'false')
    await user.click(description)
    expect(description).toHaveAttribute('aria-expanded', 'true')
  })

  it('版タブは中身の無い区切り枠を先頭に出さない', async () => {
    // 版が 1 つも無い（エンコード待ちだけ）なら、行の無い枠そのものを出さない。
    createFakeServer({ recording: sampleRecording({ encodeProfiles: ['web'] }) })
    await renderAt('/recordings/3')

    await selectDetailTab('版')
    await screen.findByTestId('recording-assets-group')
    expect(screen.queryByRole('list', { name: '録画の版' })).not.toBeInTheDocument()
  })
})

// 録画の原本 TS の選択と世代切替を固定する。
describe('RecordingDetailPage 録画の原本 TS', () => {
  const tsUrlFor = (generation: number) => `/api/media/stores/media/recordings/3/ts/v${generation}`

  /** controllableVideo は jsdom の video に再生位置・一時停止・readyState の状態を持たせる。 */
  function controllableVideo(video: HTMLVideoElement) {
    const state = { currentTime: 0, paused: true, readyState: 0 }
    Object.defineProperty(video, 'currentTime', {
      get: () => state.currentTime,
      set: (value: number) => { state.currentTime = value },
      configurable: true,
    })
    Object.defineProperty(video, 'paused', { get: () => state.paused, configurable: true })
    Object.defineProperty(video, 'readyState', { get: () => state.readyState, configurable: true })
    return state
  }

  /**
   * resetByPlayer は error の時点の video の状態を作る。実 Chrome では、
   * paused が true、readyState と currentTime が 0 に戻っていた（観測）。
   */
  function resetByPlayer(media: ReturnType<typeof controllableVideo>) {
    media.paused = true
    media.readyState = 0
    media.currentTime = 0
  }

  /** tsRecording は playbackUrl を世代の URL にした録画を作る（null なら再生元なし）。 */
  function tsRecording(overrides: Partial<Recording>, generation: number | null): Recording {
    const base = sampleRecording(overrides)
    return {
      ...base,
      media: { ...base.media, playbackUrl: generation === null ? undefined : tsUrlFor(generation) },
    }
  }

  it('原本 TS はポスター操作後にのみ選択した世代の URL を player に渡す', async () => {
    const user = userEvent.setup()
    const url = tsUrlFor(1)
    createFakeServer({
      recording: tsRecording({ sizeBytes: 1_000_000, encodedAssets: [] }, 1),
    })
    await renderAt('/recordings/3')

    await screen.findByTestId('recording-playback-start')
    expect(document.querySelector('video')).toBeNull()
    // player を作らないので、原本 TS の配信を要求しない（偽 player は fetch しないので、生成の有無で見る）。
    expect(tsPlayerInstances()).toHaveLength(0)

    await user.click(screen.getByTestId('recording-playback-start'))
    await waitFor(() => expect(document.querySelector('video')?.getAttribute('data-ts-source')).toBe(url))
    // 録画詳細は再生元のラベル（「● 録画から再生中」はライブ画面だけ）を出さない。
    expect(screen.queryByText('● 録画から再生中')).not.toBeInTheDocument()
  })

  it('原本 TS の再生は画質の操作を出さず、音声・字幕・文字スーパー・再生速度は出す', async () => {
    const user = userEvent.setup()
    createFakeServer({ recording: tsRecording({ sizeBytes: 1_000_000, encodedAssets: [] }, 1) })
    await renderAt('/recordings/3')
    await user.click(await screen.findByTestId('recording-playback-start'))

    await user.click(await screen.findByRole('button', { name: '再生設定' }))
    const menu = await screen.findByRole('menu', { name: '再生設定' })
    // 行が描かれてから「無い」ことを見る（描かれる前に見ると空虚に通る）。
    expect(within(menu).getByRole('menuitem', { name: /再生速度/ })).toBeInTheDocument()
    expect(within(menu).getByRole('menuitem', { name: /音声/ })).toBeInTheDocument()
    expect(within(menu).getByRole('menuitemcheckbox', { name: '字幕' })).toBeInTheDocument()
    expect(within(menu).getByRole('menuitemcheckbox', { name: '文字スーパー' })).toBeInTheDocument()
    expect(within(menu).queryByRole('menuitem', { name: /画質/ })).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: '字幕' })).toBeInTheDocument()
  })

  it('再生元の TS がエラーになったら、最新の世代へ切り替え、保存位置から再生する', async () => {
    const user = userEvent.setup()
    const first = tsRecording({ sizeBytes: 1_000_000, encodedAssets: [] }, 1)
    const latest = tsRecording({ sizeBytes: 1_000_000, encodedAssets: [] }, 2)
    const fake = createFakeServer({
      recording: first,
      playbackState: { positionMs: 12_500 },
    })
    await renderAt('/recordings/3')

    await screen.findByText('単体ページの録画')
    await user.click(await screen.findByTestId('recording-playback-start'))
    await waitFor(() => expect(document.querySelector('video')?.getAttribute('data-ts-source')).toBe(tsUrlFor(1)))

    fake.setRecording(latest)
    // REST の最新（v2）が取れたら、同じ再生元の再試行を挟まず v2 へ移る。
    emitTsPlayerError(document.querySelector('video')!)
    await waitFor(() => expect(tsPlayerInstances().at(-1)?.load).toHaveBeenCalledWith(tsUrlFor(2)))
    const video = tsPlayerInstances().at(-1)!.video
    const media = controllableVideo(video)
    fireEvent.loadedMetadata(video)
    fireEvent.canPlay(video)
    expect(media.currentTime).toBe(12.5)
  })

  /**
   * 世代を替える間（temp を捨てて取り込みをやり直す間）は、API の playbackUrl が v1 → 無し → v2 と動く。
   * 無い間も再生元を選び直さず、最後の URL を保って v2 で最後の再生位置から続けることを固定する。
   */
  describe('世代の切り替え中（playbackUrl が一時的に無い）', () => {
    const base = {
      status: 'finished' as const,
      endedAt: '2026-01-01T12:02:00Z',
      encodedAssets: [],
      resumePositionMs: 12_500,
    }
    const v1 = tsRecording({
      ...base,
      ingest: { state: 'transferring', writtenBytes: 500, observedAt: '2026-01-01T12:03:00Z' },
    }, 1)
    const empty = tsRecording({ ...base, ingest: { state: 'pending' } }, null)
    const v2 = tsRecording({
      ...base,
      ingest: { state: 'transferring', writtenBytes: 100, observedAt: '2026-01-01T12:04:00Z' },
    }, 2)

    /** playV1 は v1 の URL で再生を始め、40 秒まで進めた状態を返す（セッション開始は 12.5 秒）。 */
    async function playV1() {
      vi.spyOn(HTMLMediaElement.prototype, 'load').mockImplementation(() => {})
      const play = vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue(undefined)
      const user = userEvent.setup()
      const fake = createFakeServer({ recording: v1 })
      const rendered = await renderAt('/recordings/3')
      await user.click(await screen.findByTestId('recording-playback-start'))
      await waitFor(() => expect(document.querySelector('video')?.getAttribute('data-ts-source')).toBe(tsUrlFor(1)))
      const video = document.querySelector('video')!
      const media = controllableVideo(video)
      fireEvent.loadedMetadata(video)
      fireEvent.canPlay(video)
      expect(media.currentTime).toBe(12.5)
      media.readyState = 4
      media.paused = false
      fireEvent.playing(video)
      media.currentTime = 40
      fireEvent.timeUpdate(video)
      return { ...fake, ...rendered, video, media, play }
    }

    it('無い間に player がエラーになっても、v2 の URL が来れば操作なしで最後の位置から再生を続ける', async () => {
      const server = await playV1()
      server.setRecording(empty)
      emitTsPlayerError(server.video)
      // URL が無い間は最後の URL（v1）で同じ位置から再試行し、失敗の表示は出さない。
      await waitFor(() => expect(tsPlayerInstances()).toHaveLength(2))
      await waitFor(() => expect(tsPlayerInstances()[1]?.load).toHaveBeenCalledWith(tsUrlFor(1)))
      expect(screen.queryByRole('button', { name: '再読み込み' })).not.toBeInTheDocument()
      const retried = tsPlayerInstances()[1]!.video
      const retriedMedia = controllableVideo(retried)
      fireEvent.loadedMetadata(retried)
      expect(retriedMedia.currentTime).toBe(40)

      server.setRecording(v2)
      await server.queryClient.invalidateQueries({ queryKey: recordingDetailQueryKey(3) })
      await waitFor(() => expect(tsPlayerInstances().at(-1)?.load).toHaveBeenCalledWith(tsUrlFor(2)))
    })

    it('無くなってもプレイヤーを外さず、v2 の URL で同じ要素のまま最後の位置から続ける', async () => {
      const server = await playV1()
      server.setRecording(empty)
      await server.queryClient.invalidateQueries({ queryKey: recordingDetailQueryKey(3) })
      // 再取得の応答が cache に届いてから、URL が無いことを確かめる。
      await waitFor(() =>
        expect(JSON.stringify(server.queryClient.getQueryData(recordingDetailQueryKey(3)))).not.toContain('/ts/v1'),
      )
      expect(document.querySelector('video')).toBe(server.video)
      expect(server.video.getAttribute('data-ts-source')).toBe(tsUrlFor(1))

      server.setRecording(v2)
      await server.queryClient.invalidateQueries({ queryKey: recordingDetailQueryKey(3) })
      await waitFor(() => expect(server.video.getAttribute('data-ts-source')).toBe(tsUrlFor(2)))
      expect(document.querySelector('video')).toBe(server.video)
      fireEvent.loadedMetadata(server.video)
      expect(server.media.currentTime).toBe(40)
      const playsBefore = server.play.mock.calls.length
      fireEvent.canPlay(server.video)
      expect(server.play.mock.calls.length).toBe(playsBefore + 1)
    })

    it('再生中に player がエラーになって v2 へ替わったら、新しい player でも操作なしで再生を続ける', async () => {
      const server = await playV1()
      const playsBefore = server.play.mock.calls.length
      server.setRecording(v2)
      resetByPlayer(server.media)
      emitTsPlayerError(server.video)
      await waitFor(() => expect(tsPlayerInstances().at(-1)?.load).toHaveBeenCalledWith(tsUrlFor(2)))
      const next = tsPlayerInstances().at(-1)!.video
      fireEvent.loadedMetadata(next)
      fireEvent.canPlay(next)
      expect(server.play.mock.calls.length).toBe(playsBefore + 1)
    })

    it('停止中に player がエラーになって v2 へ替わったら、新しい player は再生を始めない', async () => {
      const server = await playV1()
      server.media.paused = true
      fireEvent.pause(server.video)
      const playsBefore = server.play.mock.calls.length
      server.setRecording(v2)
      resetByPlayer(server.media)
      emitTsPlayerError(server.video)
      await waitFor(() => expect(tsPlayerInstances().at(-1)?.load).toHaveBeenCalledWith(tsUrlFor(2)))
      const next = tsPlayerInstances().at(-1)!.video
      fireEvent.loadedMetadata(next)
      fireEvent.canPlay(next)
      expect(server.play.mock.calls.length).toBe(playsBefore)
    })

    it.each([
      ['失敗', { status: 'failed' as const }],
      ['キャンセル', { status: 'canceled' as const }],
      ['ごみ箱', { deletedAt: '2026-01-01T13:00:00Z' }],
    ])('無い間に%sになったらプレイヤーを出さない', async (_label, overrides) => {
      const server = await playV1()
      server.setRecording(sampleRecording({ ...empty, ...overrides }))
      await server.queryClient.invalidateQueries({ queryKey: recordingDetailQueryKey(3) })
      await waitFor(() => expect(document.querySelector('video')).toBeNull())
    })
  })
})

describe('RecordingDetailPage 再生状態遷移', () => {
  it('同じ再生元でも版選択後は遅れて届いた error REST 応答で上書きしない', async () => {
    const user = userEvent.setup()
    let delayNextRead = false
    let releaseDelayedRead: ((response: Response) => void) | undefined
    let markDelayedReadStarted: (() => void) | undefined
    const delayedResponse = new Promise<Response>((resolve) => { releaseDelayedRead = resolve })
    const delayedReadStarted = new Promise<void>((resolve) => { markDelayedReadStarted = resolve })
    const initial = sampleRecording({
      encodedAssets: [
        { profile: 'hd', sizeBytes: 900_000 },
        { profile: 'web', sizeBytes: 500_000 },
      ],
    })
    const staleLatest = sampleRecording({
      ...initial,
      ingest: { state: 'transferring', writtenBytes: 100, observedAt: '2026-01-01T12:01:00Z' },
      playbackUrl: '/api/media/stores/media/recordings/3/ts/v1',
    })
    const fake = createFakeServer({
      recording: initial,
      recordingReadResponse: (requested) => {
        if (!delayNextRead) return Promise.resolve(jsonResponse(requested))
        markDelayedReadStarted?.()
        return delayedResponse
      },
    })
    await renderAt('/recordings/3')
    await waitFor(() => expect(screen.getByLabelText('録画映像')).toHaveAttribute('src', '/api/media/recordings/3/file?profile=hd&fixture=1'))

    delayNextRead = true
    fireEvent.error(screen.getByLabelText('録画映像'))
    await delayedReadStarted
    await selectDetailTab('版')
    await user.click(await screen.findByRole('button', { name: 'webを再生' }))
    await waitFor(() => expect(screen.getByLabelText('録画映像')).toHaveAttribute('src', '/api/media/recordings/3/file?profile=web&fixture=1'))

    await act(async () => {
      releaseDelayedRead?.(jsonResponse(staleLatest))
      await delayedResponse
    })
    await waitFor(() => expect(screen.getByLabelText('録画映像')).toHaveAttribute('src', '/api/media/recordings/3/file?profile=web&fixture=1'))
    expect(fake.fetchMock.mock.calls.filter(([input]) =>
      new URL(String(input), 'http://localhost').pathname === '/api/recordings/3',
    )).toHaveLength(2)
  })

  it('版タブの手動選択は再生中の位置を次の版の開始位置に使い、保存位置へ戻さない', async () => {
    createFakeServer({
      recording: sampleRecording({
        resumePositionMs: 90_000,
        sizeBytes: 1_000_000,
        encodedAssets: [
          { profile: 'hd', sizeBytes: 900_000 },
          { profile: 'web', sizeBytes: 500_000 },
        ],
      }),
    })

    await renderAt('/recordings/3')
    const firstVideo = (await screen.findByLabelText('録画映像')) as HTMLVideoElement
    await waitFor(() => expect(firstVideo).toHaveAttribute('src', '/api/media/recordings/3/file?profile=hd&fixture=1'))
    setMediaProps(firstVideo, { currentTime: 30, duration: 300 })
    fireEvent.loadedMetadata(firstVideo)
    // 初回の読み込みは保存位置 90 秒へ戻すので、再生位置 30 秒を改めて置いてから報告させる。
    setMediaProps(firstVideo, { currentTime: 30, duration: 300 })
    fireEvent.timeUpdate(firstVideo)

    await selectDetailTab('版')
    fireEvent.click(await screen.findByRole('button', { name: 'webを再生' }))
    await waitFor(() => expect(screen.getByLabelText('録画映像')).toHaveAttribute('src', '/api/media/recordings/3/file?profile=web&fixture=1'))

    const nextVideo = screen.getByLabelText('録画映像') as HTMLVideoElement
    setMediaProps(nextVideo, { currentTime: 0, duration: 300 })
    fireEvent.loadedMetadata(nextVideo)
    expect(nextVideo.currentTime).toBe(30)
  })

  it('エラーの REST 応答の遅延中に別の録画へ移ると、移動前の録画の応答で移動先の再生元を替えない', async () => {
    let delayNextRead = false
    let releaseDelayedRead: ((response: Response) => void) | undefined
    let markDelayedReadStarted: (() => void) | undefined
    const delayedResponse = new Promise<Response>((resolve) => { releaseDelayedRead = resolve })
    const delayedReadStarted = new Promise<void>((resolve) => { markDelayedReadStarted = resolve })
    const origin = sampleRecording({
      id: 3,
      title: '作品X 第1話',
      series: '作品X',
      sizeBytes: 1_000_000,
      encodedAssets: [{ profile: 'h264', sizeBytes: 900_000 }],
    })
    const next = sampleRecording({
      id: 4,
      title: '作品X 第2話',
      series: '作品X',
      sizeBytes: 1_000_000,
      encodedAssets: [{ profile: 'h264', sizeBytes: 900_000 }],
      startAt: '2026-01-08T12:00:00Z',
    })
    // 適用されれば原本 TS を選ぶ応答（録画 3 の単体取得への古い応答）。
    const staleLatest = sampleRecording({
      ...origin,
      ingest: { state: 'transferring', writtenBytes: 100, observedAt: '2026-01-01T12:01:00Z' },
      playbackUrl: '/api/media/stores/media/recordings/3/ts/v1',
    })
    createFakeServer({
      recording: origin,
      seriesRecordings: [origin, next],
      recordingReadResponse: (requested) => {
        if (!delayNextRead) return Promise.resolve(jsonResponse(requested))
        markDelayedReadStarted?.()
        return delayedResponse
      },
    })

    // 録画 4 を先に読んで詳細の cache に入れる。cache があると移動で読み込み表示に戻らず、
    // 同じ RecordingDetail に録画 4 が来る（読み込み中に作り直すと、前の録画の応答は別の部品に届く）。
    const { router, queryClient } = await renderAt('/recordings/4')
    await waitFor(() => expect(screen.getByLabelText('録画映像')).toHaveAttribute('src', '/api/media/recordings/4/file?profile=h264&fixture=1'))
    await act(async () => {
      await router.navigate({ to: '/recordings/$id', params: { id: '3' }, hash: '' })
    })
    await waitFor(() => expect(screen.getByLabelText('録画映像')).toHaveAttribute('src', '/api/media/recordings/3/file?profile=h264&fixture=1'))

    delayNextRead = true
    fireEvent.error(screen.getByLabelText('録画映像'))
    await delayedReadStarted
    delayNextRead = false

    await act(async () => {
      await router.navigate({ to: '/recordings/$id', params: { id: '4' }, hash: '' })
    })
    await waitFor(() => expect(screen.getByLabelText('録画映像')).toHaveAttribute('src', '/api/media/recordings/4/file?profile=h264&fixture=1'))

    await act(async () => {
      releaseDelayedRead?.(jsonResponse(staleLatest))
      await delayedResponse
    })
    // 単体取得の応答は、再生元の適用より前に詳細 cache へ書かれる。書かれたことを待ち、
    // 適用が起きていれば描画されるように React の保留中の更新を流してから見る。
    await waitFor(() => expect(queryClient.getQueryData(recordingDetailQueryKey(3))).toMatchObject({
      data: { ingest: { state: 'transferring' } },
    }))
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0))
    })
    expect(screen.getByLabelText('録画映像')).toHaveAttribute('src', '/api/media/recordings/4/file?profile=h264&fixture=1')
  })
})

describe('RecordingDetailPage 版を 1 本ずつ削除する', () => {
  async function openRemoveDialog(user: ReturnType<typeof userEvent.setup>, label: string) {
    await selectDetailTab('版')
    await user.click(await screen.findByRole('button', { name: `${label}のその他の操作` }))
    await user.click(await screen.findByRole('menuitem', { name: /この版を削除/ }))
    return screen.findByRole('alertdialog')
  }

  it('原本ありなら空く量・残る版・作り直せることを出し、確定すると DELETE して行が消える', async () => {
    const user = userEvent.setup()
    const { fetchMock } = createFakeServer({
      recording: sampleRecording({
        sizeBytes: 3_000_000,
        encodeProfiles: ['h264', 'h265'],
        encodedAssets: [
          { profile: 'h264', sizeBytes: 2_000_000 },
          { profile: 'h265', sizeBytes: 1_000_000 },
        ],
      }),
    })
    await renderAt('/recordings/3')

    await selectDetailTab('版')
    await user.click(await screen.findByRole('button', { name: 'h264のその他の操作' }))
    expect(await screen.findByRole('menuitem', { name: /この版を削除/ })).toHaveTextContent('1.9 MB 空きます')
    await user.click(screen.getByRole('menuitem', { name: /この版を削除/ }))
    const dialog = await screen.findByRole('alertdialog')

    expect(within(dialog).getByText('1.9 MB が空きます')).toBeInTheDocument()
    const remaining = within(dialog).getByRole('list', { name: '残る版' })
    expect(within(remaining).getByText('h265')).toBeInTheDocument()
    expect(within(remaining).getByText('原本 TS')).toBeInTheDocument()
    expect(within(remaining).queryByText('h264')).not.toBeInTheDocument()
    expect(within(dialog).getByText('あとから「＋ エンコードを追加」で作り直せます。')).toBeInTheDocument()
    expect(within(dialog).getByText('この録画だけが対象です。今後の録画はルールの設定に従います。')).toBeInTheDocument()
    expect(within(dialog).queryByText(/元に戻せません/)).not.toBeInTheDocument()
    expect(within(dialog).queryByText(/チャプターを直せなくなります/)).not.toBeInTheDocument()
    expect(within(dialog).queryByText(/常に保持/)).not.toBeInTheDocument()

    await user.click(within(dialog).getByRole('button', { name: '削除する' }))
    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith('/api/recordings/3/encoded/h264', expect.objectContaining({ method: 'DELETE' })),
    )
    expect(await screen.findByText('「h264」を削除しました')).toBeInTheDocument()
    await waitFor(() => expect(screen.queryByRole('button', { name: 'h264のその他の操作' })).not.toBeInTheDocument())
    expect(screen.getByRole('button', { name: 'h265のその他の操作' })).toBeInTheDocument()
  })

  it('原本なしなら「元に戻せません」を赤枠で出し、作り直せるとは言わない', async () => {
    const user = userEvent.setup()
    createFakeServer({
      recording: sampleRecording({
        encodeProfiles: ['h264', 'h265'],
        encodedAssets: [
          { profile: 'h264', sizeBytes: 2_000_000 },
          { profile: 'h265', sizeBytes: 1_000_000 },
        ],
      }),
    })
    await renderAt('/recordings/3')

    const dialog = await openRemoveDialog(user, 'h264')
    expect(within(dialog).getByRole('alert')).toHaveTextContent('元に戻せません')
    expect(within(dialog).queryByText(/作り直せます/)).not.toBeInTheDocument()
    expect(within(dialog).queryByText('原本 TS')).not.toBeInTheDocument()
    expect(within(dialog).queryByText(/チャプターを直せなくなります/)).not.toBeInTheDocument()
  })

  it('原本なしで残るのがカット版だけなら「チャプターを直せなくなります」も出す', async () => {
    const user = userEvent.setup()
    createFakeServer({
      recording: sampleRecording({
        encodeProfiles: ['h264', 'cut-only'],
        encodedAssets: [
          { profile: 'h264', sizeBytes: 2_000_000 },
          { profile: 'cut-only', cut: true, sizeBytes: 1_000_000, keepRanges: [{ startMs: 0, endMs: 1000 }] },
        ],
      }),
    })
    await renderAt('/recordings/3')

    const dialog = await openRemoveDialog(user, 'h264')
    const alerts = within(dialog).getAllByRole('alert')
    expect(alerts.map((a) => a.textContent)).toEqual([
      expect.stringContaining('元に戻せません'),
      expect.stringContaining('チャプターを直せなくなります'),
    ])
  })

  it('until_encoded で最後の desired を外すときだけ「常に保持」に切り替わると出す', async () => {
    const user = userEvent.setup()
    createFakeServer({
      recording: sampleRecording({
        sizeBytes: 3_000_000,
        keepOriginal: 'until_encoded',
        encodeProfiles: ['h264'],
        encodedAssets: [
          { profile: 'h264', sizeBytes: 2_000_000 },
          { profile: 'h265', sizeBytes: 1_000_000 },
        ],
      }),
    })
    await renderAt('/recordings/3')

    let dialog = await openRemoveDialog(user, 'h264')
    expect(within(dialog).getByText('原本の保持は「常に保持」に切り替わります。')).toBeInTheDocument()
    await user.click(within(dialog).getByRole('button', { name: 'キャンセル' }))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument())

    // h265 は desired に無いので、外しても desired は [h264] のまま。
    await user.click(screen.getByRole('button', { name: 'h265のその他の操作' }))
    await user.click(await screen.findByRole('menuitem', { name: /この版を削除/ }))
    dialog = await screen.findByRole('alertdialog')
    expect(within(dialog).getByText('この録画だけが対象です。今後の録画はルールの設定に従います。')).toBeInTheDocument()
    expect(within(dialog).queryByText(/常に保持/)).not.toBeInTheDocument()
  })

  it('原本なしで最後の版なら項目を無効にし、ごみ箱へ誘導する', async () => {
    const user = userEvent.setup()
    const { fetchMock } = createFakeServer({
      recording: sampleRecording({
        encodeProfiles: ['h264'],
        encodedAssets: [{ profile: 'h264', sizeBytes: 2_000_000 }],
      }),
    })
    await renderAt('/recordings/3')

    await selectDetailTab('版')
    await user.click(await screen.findByRole('button', { name: 'h264のその他の操作' }))
    const item = await screen.findByRole('menuitem', { name: /この版を削除/ })
    expect(item).toHaveAttribute('aria-disabled', 'true')
    expect(item).toHaveTextContent('最後の版です。録画ごと消すときはごみ箱へ')
    await user.click(item)
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument()
    expect(fetchMock.mock.calls.filter(([url]) => String(url).includes('/encoded/'))).toHaveLength(0)
  })

  it('409 は日本語の文言に訳してトーストに出す', async () => {
    const user = userEvent.setup()
    createFakeServer({
      recording: sampleRecording({
        encodeProfiles: ['h264', 'h265'],
        encodedAssets: [
          { profile: 'h264', sizeBytes: 2_000_000 },
          { profile: 'h265', sizeBytes: 1_000_000 },
        ],
      }),
      encodedRemoveResponse: () => jsonResponse({ error: 'this is the last viewable copy' }, 409),
    })
    await renderAt('/recordings/3')

    const dialog = await openRemoveDialog(user, 'h264')
    await user.click(within(dialog).getByRole('button', { name: '削除する' }))
    expect(
      await screen.findByText('外すと再生できる版が残らないため削除できませんでした。録画ごと消すときはごみ箱へ移してください。'),
    ).toBeInTheDocument()
    expect(screen.queryByText(/last viewable copy/)).not.toBeInTheDocument()
  })

  it('400 はカット版だけが残る旨の日本語に訳し、英語の本文は出さない', async () => {
    const user = userEvent.setup()
    createFakeServer({
      recording: sampleRecording({
        encodeProfiles: ['h264', 'cut'],
        encodedAssets: [
          { profile: 'h264', sizeBytes: 2_000_000 },
          { profile: 'cut', sizeBytes: 1_000_000 },
        ],
      }),
      encodedRemoveResponse: () => jsonResponse({ error: 'cut-only selection is not allowed' }, 400),
    })
    await renderAt('/recordings/3')

    const dialog = await openRemoveDialog(user, 'h264')
    await user.click(within(dialog).getByRole('button', { name: '削除する' }))
    expect(
      await screen.findByText('カット版だけが残るため削除できませんでした。チャプターを確認できる版が無くなります。'),
    ).toBeInTheDocument()
    expect(screen.queryByText(/cut-only selection/)).not.toBeInTheDocument()
  })

  it('再生中の版を消すと、再取得後に残る版へ張り直す', async () => {
    const user = userEvent.setup()
    createFakeServer({
      recording: sampleRecording({
        sizeBytes: 3_000_000,
        encodeProfiles: ['h264', 'h265'],
        encodedAssets: [
          { profile: 'h264', sizeBytes: 2_000_000 },
          { profile: 'h265', sizeBytes: 1_000_000 },
        ],
      }),
    })
    await renderAt('/recordings/3')

    await waitFor(() => expect(screen.getByLabelText('録画映像')).toHaveAttribute('src', '/api/media/recordings/3/file?profile=h264&fixture=1'))
    const dialog = await openRemoveDialog(user, 'h264')
    await user.click(within(dialog).getByRole('button', { name: '削除する' }))
    await waitFor(() => expect(screen.getByLabelText('録画映像')).toHaveAttribute('src', '/api/media/recordings/3/file?profile=h265&fixture=1'))
  })

  const lastEncodedRemovalCases: Array<{
    label: string
    playbackUrl: string | undefined
    expected: 'poster' | 'unavailable'
  }> = [
    {
      label: '原本 TS が残る',
      playbackUrl: '/api/media/stores/media/recordings/3/ts/v1',
      expected: 'poster',
    },
    { label: '原本 TS も無い', playbackUrl: undefined, expected: 'unavailable' },
  ]

  it.each(lastEncodedRemovalCases)('最後のエンコード版を消すと、$label の状態へ移る', async ({ playbackUrl, expected }) => {
    const user = userEvent.setup()
    createFakeServer({
      recording: sampleRecording({
        sizeBytes: 3_000_000,
        encodeProfiles: ['h264'],
        encodedAssets: [{ profile: 'h264', sizeBytes: 2_000_000 }],
        playbackUrl,
      }),
    })
    await renderAt('/recordings/3')

    await waitFor(() => expect(screen.getByLabelText('録画映像')).toHaveAttribute('src', '/api/media/recordings/3/file?profile=h264&fixture=1'))
    const dialog = await openRemoveDialog(user, 'h264')
    await user.click(within(dialog).getByRole('button', { name: '削除する' }))
    await waitFor(() => expect(screen.queryByRole('button', { name: 'h264のその他の操作' })).not.toBeInTheDocument())
    if (expected === 'poster') {
      expect(await screen.findByTestId('recording-playback-start')).toBeInTheDocument()
      expect(document.querySelector('video')).toBeNull()
    } else {
      expect(await screen.findByText(/ブラウザ再生用のエンコードがまだありません/)).toBeInTheDocument()
      expect(screen.getByRole('link', { name: 'VLC 等で開く' })).toBeInTheDocument()
      expect(document.querySelector('video')).toBeNull()
    }
  })
})

describe('RecordingDetailPage のドロップ位置', () => {
  const cutAsset = { profile: 'cut', cut: true, sizeBytes: 400_000, keepRanges: [{ startMs: 60_000, endMs: 600_000 }] }
  const webAsset = { profile: 'web', sizeBytes: 500_000 }
  const dropSummary = { packets: 1000, drops: 1, errors: 0, scrambled: 0 }
  const dropStats = [
    { pid: 256, pidType: 'video', packets: 1000, drops: 1, errors: 0, scrambled: 0, positions: [{ byteOffset: 1880, elapsedMs: 90_000 }] },
  ]

  async function expectOriginalAxis() {
    await selectDetailTab('記録')
    expect(await screen.findByText('録画開始からの経過')).toBeInTheDocument()
    expect(screen.getByText(/^1:30\.000/)).toBeInTheDocument()
    expect(screen.queryByText(/約 /)).not.toBeInTheDocument()
  }

  async function expectCutAxis() {
    await selectDetailTab('記録')
    expect(await screen.findByText('約 0:30')).toBeInTheDocument()
    expect(screen.getByText('（原本 1:30.000、byte 1,880）')).toBeInTheDocument()
  }

  it('版を切り替えると、ドロップ位置が切り替え先の版の時刻に追従する', async () => {
    createFakeServer({
      recording: sampleRecording({ sizeBytes: 1_000_000, encodedAssets: [webAsset, cutAsset], dropSummary }),
      dropStats,
    })
    await renderAt('/recordings/3')
    // 既定はカットしない版。
    await expectOriginalAxis()

    await selectDetailTab('版')
    fireEvent.click(screen.getByRole('button', { name: 'カット版 (cut)を再生' }))
    await expectCutAxis()

    await selectDetailTab('版')
    fireEvent.click(screen.getByRole('button', { name: 'webを再生' }))
    await expectOriginalAxis()
  })

  it('記録タブを開いたままプレイヤーの画質メニューで切り替えても追従する', async () => {
    createFakeServer({
      recording: sampleRecording({ sizeBytes: 1_000_000, encodedAssets: [webAsset, cutAsset], dropSummary }),
      dropStats,
    })
    await renderAt('/recordings/3')
    await expectOriginalAxis()

    fireEvent.click(screen.getByRole('button', { name: '再生設定' }))
    fireEvent.click(within(screen.getByTestId('playback-settings')).getByRole('menuitem', { name: '画質' }))
    fireEvent.click(within(screen.getByTestId('playback-settings')).getByRole('menuitemradio', { name: /cut/ }))

    expect(await screen.findByText('約 0:30')).toBeInTheDocument()
  })

  it('原本を消してカット版だけが残った録画でも、カット版の時刻を出す', async () => {
    createFakeServer({
      recording: sampleRecording({
        encodedAssets: [cutAsset],
        media: recordingMedia(3, [cutAsset], { original: false }),
        dropSummary,
      }),
      dropStats,
    })
    await renderAt('/recordings/3')
    await expectCutAxis()
  })

  it('原本 TS を再生元にしている間は原本の経過時間のままで、カット版に切り替えると変わる', async () => {
    createFakeServer({
      recording: sampleRecording({
        sizeBytes: 1_000_000,
        playbackUrl: '/api/media/stores/takamatsu/recordings/3/ts/v1',
        encodedAssets: [cutAsset],
        dropSummary,
      }),
      dropStats,
    })
    await renderAt('/recordings/3')
    await expectOriginalAxis()

    await selectDetailTab('版')
    fireEvent.click(screen.getByRole('button', { name: 'カット版 (cut)を再生' }))
    await expectCutAxis()
  })

  it('keep 区間が無いカット版では原本の経過時間のままにする', async () => {
    createFakeServer({
      recording: sampleRecording({ encodedAssets: [{ profile: 'cut', cut: true, sizeBytes: 400_000 }], dropSummary }),
      dropStats,
    })
    await renderAt('/recordings/3')
    await expectOriginalAxis()
  })
})
