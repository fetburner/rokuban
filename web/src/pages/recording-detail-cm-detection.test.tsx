import { act, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it } from 'vitest'
import { getGetCapabilitiesQueryKey, getGetRecordingChaptersQueryKey } from '@/api/generated'
import type { RecordingChapters } from '@/api/generated'
import {
  createFakeServer,
  jsonResponse,
  openRecordingMenu,
  renderAt,
  sampleRecording,
  selectDetailTab,
} from '@/test/recording-detail-page'

// CM 検出の API から DOM までを検査する。工程メッセージの対応表は lib/cm-detect-stage.test.ts で検査する。

describe('RecordingDetailPage CM 検出の有効化導線', () => {
  it('cm_detect.enabled が false のデプロイでは、無効な録画に「検出を有効化」を出さない', async () => {
    createFakeServer({ recording: sampleRecording({ sizeBytes: 1_000_000 }) })

    const { queryClient } = await renderAt('/recordings/3')

    // 要求が投げられた時点ではなく、無効という応答が反映された後に項目の不在を見る。
    await waitFor(() => expect(queryClient.getQueryState(getGetCapabilitiesQueryKey())?.status).toBe('success'))
    const menu = await openRecordingMenu()
    expect(within(menu).queryByRole('menuitem', { name: 'CM 検出を有効にする' })).not.toBeInTheDocument()
  })

  it('cm_detect.enabled が true なら「検出を有効化」が出る', async () => {
    createFakeServer({ recording: sampleRecording({ sizeBytes: 1_000_000 }), cmDetectCapability: true })

    await renderAt('/recordings/3')

    await openRecordingMenu()
    expect(screen.getByRole('menuitem', { name: 'CM 検出を有効にする' })).toBeInTheDocument()
  })

  it.each([
    ['logo', 'ロゴを見つけられず、CM を検出できませんでした。', true, true],
    ['area', '教えた枠が録画の解像度と合わないため、枠を使えませんでした。', true, true],
    ['match', '覚えたロゴがこの録画にほとんど映っておらず、CM を検出できませんでした。局のロゴが変わった可能性があります。', true, true],
    ['resolution', '覚えたロゴは別の解像度の録画から作られたため、この録画には使えませんでした。', true, true],
    ['adopt', 'この局はロゴの採用待ちです。局の画面で候補を確かめて採用してください。', true, false],
    ['setup', 'CM 検出の処理が失敗しました。ロゴの枠では直せない失敗です。', false, true],
    [undefined, '失敗の種類が記録されていない古い試行です。', false, true],
  ] as const)(
    '失敗工程 %s は記録タブに説明と枠の導線を出し、再検出は採用待ち以外で見出しメニューに置く',
    async (stage, expectedMessage, linkExpected, retryExpected) => {
      createFakeServer({
        recording: sampleRecording({
          sizeBytes: 1_000_000,
          cmDetection: { state: 'failed', ...(stage === undefined ? {} : { stage }) },
        }),
        cmDetectCapability: true,
      })

      await renderAt('/recordings/3')

      await selectDetailTab('記録')
      const cmRow = screen.getAllByTestId('recording-diagnostic-row').find((row) => row.textContent?.includes('CM 検出'))
      expect(cmRow).toHaveTextContent(expectedMessage)
      // 局で直せる段階だけ、局の CM ロゴ画面へ録画の局と録画 id を渡す。
      const linkName = stage === 'adopt' ? 'ロゴ候補を確認して採用する' : 'CM 検出のロゴを教える'
      const logoLink = within(cmRow!).queryByRole('link', { name: linkName })
      if (linkExpected) {
        expect(logoLink).toHaveAttribute('href', '/cm-logos/32678/5168?recording=3')
      } else {
        expect(logoLink).not.toBeInTheDocument()
      }
      const menu = await openRecordingMenu()
      if (retryExpected) {
        expect(within(menu).getByRole('menuitem', { name: 'CM 検出をやり直す' })).toBeInTheDocument()
      } else {
        // 再試行項目の不在は、メニューが開いて停止項目が見えてから確認する。
        await within(menu).findByRole('menuitem', { name: 'CM 検出を止める' })
        expect(within(menu).queryByRole('menuitem', { name: 'CM 検出をやり直す' })).not.toBeInTheDocument()
      }
    },
  )

  it('検出済みの録画には見出しメニューに再検出を出す', async () => {
    createFakeServer({
      recording: sampleRecording({ sizeBytes: 1_000_000, cmDetection: { state: 'detected', ranges: [] } }),
      cmDetectCapability: true,
    })
    await renderAt('/recordings/3')

    const menu = await openRecordingMenu()
    expect(within(menu).getByRole('menuitem', { name: 'CM 検出をやり直す' })).toBeInTheDocument()
  })

  it('失敗の技術的な詳細は既定で閉じ、開くと改行を保ったまま表示する', async () => {
    const user = userEvent.setup()
    const error = 'ffmpeg: first line\nlogoframe: second line'
    createFakeServer({
      recording: sampleRecording({
        sizeBytes: 1_000_000,
        cmDetection: { state: 'failed', stage: 'logo', error },
      }),
      cmDetectCapability: true,
    })

    await renderAt('/recordings/3')

    await selectDetailTab('記録')
    const details = await screen.findByTestId('cm-detection-technical-details')
    expect((details as HTMLDetailsElement).open).toBe(false)
    expect(details.querySelector('pre')).not.toBeNull()

    await user.click(screen.getByText('技術的な詳細'))
    expect((details as HTMLDetailsElement).open).toBe(true)
    expect(details.querySelector('pre')?.textContent).toBe(error)
  })
})

describe('RecordingDetailPage の検出器結果', () => {
  const rawRanges = [{ startMs: 10_000, endMs: 20_000 }]
  const autoChapters: RecordingChapters = {
    version: 'chapters-v1',
    detectionPending: false,
    source: 'auto',
    spans: [],
  }

  it('検出器の生区間が空なら一文だけを出して詳細を作らない', async () => {
    createFakeServer({ recording: sampleRecording({ cmDetection: { state: 'detected', ranges: [] } }) })
    await renderAt('/recordings/3')
    await selectDetailTab('記録')
    expect(await screen.findByText('0 区間')).toBeInTheDocument()
    expect(screen.queryByTestId('cm-detector-results-details')).not.toBeInTheDocument()
  })

  it('チャプターを編集できない原本だけの録画では検出器の区間を表示する', async () => {
    createFakeServer({
      recording: sampleRecording({ sizeBytes: 500, cmDetection: { state: 'detected', ranges: rawRanges } }),
    })
    await renderAt('/recordings/3')
    await selectDetailTab('記録')
    const details = await screen.findByTestId('cm-detector-results-details')
    expect(details.querySelector('summary')).toHaveTextContent('検出器の結果')
    expect(details.textContent).toContain('0:10〜0:20')
  })

  it('チャプター取得中は検出器の詳細を表示しない', async () => {
    let resolveChapters!: (response: Response) => void
    const response = new Promise<Response>((resolve) => {
      resolveChapters = resolve
    })
    createFakeServer({
      recording: sampleRecording({
        encodedAssets: [{ profile: 'web', sizeBytes: 500 }],
        cmDetection: { state: 'detected', ranges: rawRanges },
      }),
      chaptersResponse: () => response,
    })
    await renderAt('/recordings/3')
    await screen.findByTestId('recording-assets-group')
    await selectDetailTab('記録')
    expect(screen.queryByTestId('cm-detector-results-details')).not.toBeInTheDocument()
    await act(async () => resolveChapters(jsonResponse(autoChapters)))
    expect(await screen.findByTestId('cm-detector-results-details')).toBeInTheDocument()
  })

  it('チャプター取得エラーでは検出器の区間を表示する', async () => {
    createFakeServer({
      recording: sampleRecording({
        encodedAssets: [{ profile: 'web', sizeBytes: 500 }],
        cmDetection: { state: 'detected', ranges: rawRanges },
      }),
      chaptersResponse: () => Promise.resolve(jsonResponse({ error: 'unavailable' }, 500)),
    })
    const { queryClient } = await renderAt('/recordings/3')
    await waitFor(() => {
      expect(queryClient.getQueryState(getGetRecordingChaptersQueryKey(3))?.status).toBe('error')
    })
    await selectDetailTab('記録')
    expect(await screen.findByTestId('cm-detector-results-details')).toBeInTheDocument()
  })

  it('ユーザーが保存したチャプターがあれば検出器の区間を表示する', async () => {
    createFakeServer({
      recording: sampleRecording({
        encodedAssets: [{ profile: 'web', sizeBytes: 500 }],
        cmDetection: { state: 'detected', ranges: rawRanges },
      }),
      chapters: { ...autoChapters, source: 'user', spans: [{ startMs: 10_000, endMs: 20_000, label: 'CM', cut: true }] },
    })
    await renderAt('/recordings/3')
    await selectDetailTab('記録')
    expect(await screen.findByTestId('cm-detector-results-details')).toBeInTheDocument()
  })

  it('自動チャプターが空なら検出器の区間を表示する', async () => {
    createFakeServer({
      recording: sampleRecording({
        encodedAssets: [{ profile: 'web', sizeBytes: 500 }],
        cmDetection: { state: 'detected', ranges: rawRanges },
      }),
      chapters: autoChapters,
    })
    await renderAt('/recordings/3')
    await selectDetailTab('記録')
    expect(await screen.findByTestId('cm-detector-results-details')).toBeInTheDocument()
  })

  it('自動チャプターに区間があれば検出器の詳細を省く', async () => {
    createFakeServer({
      recording: sampleRecording({
        encodedAssets: [{ profile: 'web', sizeBytes: 500 }],
        cmDetection: { state: 'detected', ranges: rawRanges },
      }),
      chapters: {
        ...autoChapters,
        spans: [{ startMs: 10_000, endMs: 20_000, label: 'CM', cut: true }],
      },
    })
    const { queryClient } = await renderAt('/recordings/3')
    await waitFor(() => {
      expect(queryClient.getQueryState(getGetRecordingChaptersQueryKey(3))?.status).toBe('success')
    })
    await selectDetailTab('記録')
    expect(screen.queryByTestId('cm-detector-results-details')).not.toBeInTheDocument()
  })

  it('検出状態でなければ検出器結果を表示しない', async () => {
    createFakeServer({ recording: sampleRecording({ cmDetection: { state: 'disabled' } }) })
    await renderAt('/recordings/3')
    await selectDetailTab('記録')
    expect(await screen.findByText(/無効/)).toBeInTheDocument()
    expect(screen.queryByTestId('cm-detector-results-details')).not.toBeInTheDocument()
    expect(screen.queryByText('0 区間')).not.toBeInTheDocument()
  })
})
