import { useListRecordingDropStats, type DropStat, type KeepRange, type Recording } from '@/api/generated'
import { unwrap } from '@/api/unwrap'
import { DetailHeading, DetailSummary } from '@/components/detail-heading'
import { formatPlaybackTime, formatPlaybackTimeMs, formatTimeSeconds } from '@/lib/format'
import { originalMsToKeptCutMs } from '@/lib/playback-position'
import { cn } from '@/lib/utils'

// pidTypeLabels は PID 種別（M2-13）の表示名。
// 値の権威は Go 側（internal/tsstat）にあり、ここに無い値はそのまま表示する。
// 字幕と文字スーパーは stream_type だけでは区別できないので other にまとまる。
const pidTypeLabels: Record<string, string> = {
  video: '映像',
  audio: '音声',
  other: 'その他',
  pat: 'PAT',
  pmt: 'PMT',
  cat: 'CAT',
  nit: 'NIT',
  sdt: 'SDT',
  eit: 'EIT',
  tot: 'TOT',
}

type DropPosition = NonNullable<DropStat['positions']>[number]

/**
 * ドロップ位置 1 件。`keepRanges` があれば（カット版の再生中）カット版の時刻を主に出し、
 * 原本の経過時間を添える。放送時刻が分かる位置は括弧の中に添える。
 */
function DropPositionText({
  position,
  keepRanges,
}: {
  position: DropPosition
  keepRanges: readonly KeepRange[] | undefined
}) {
  const byte = `byte ${position.byteOffset.toLocaleString()}`
  const original = position.elapsedMs == null ? undefined : formatPlaybackTimeMs(position.elapsedMs / 1000)
  // TOT の秒切り捨てなどで数秒ずれうるので「約」。
  const broadcast = position.broadcastAt == null ? '' : `放送 約 ${formatTimeSeconds(position.broadcastAt)}、`
  if (position.elapsedMs == null || keepRanges === undefined) {
    return (
      <span>
        {original ?? '時刻不明'}{' '}
        <span className="inline-block text-muted-foreground">
          （{broadcast}
          {byte}）
        </span>
      </span>
    )
  }
  const cutMs = originalMsToKeptCutMs(position.elapsedMs, keepRanges)
  return (
    <span>
      {/* 経過時間の起点（最初の PCR）と、切り出しが keep 区間を当てる起点（入力の最早 start_time）がずれるので「約」。 */}
      {cutMs === null ? 'カット済み区間' : `約 ${formatPlaybackTime(cutMs / 1000)}`}{' '}
      {/* 狭い画面で折り返すときは、原本の経過と byte をまとめて次の行へ送る。 */}
      <span className="inline-block text-muted-foreground">
        （原本 {original}、{broadcast}
        {byte}）
      </span>
    </span>
  )
}

export function DropStatsTable({
  recordingId,
  keepRanges,
}: {
  recordingId: Recording['id']
  /** 再生中のカット版の keep 区間。原本・カットしない版の再生中と、再生していないときは省く。 */
  keepRanges?: readonly KeepRange[]
}) {
  const query = useListRecordingDropStats(recordingId)
  const stats = unwrap(query.data) ?? []
  const cutView = keepRanges !== undefined

  if (query.isPending) {
    return (
      <p role="status" className="text-muted-foreground">
        ドロップ統計を読み込み中…
      </p>
    )
  }
  if (query.isError) return <p className="text-destructive">ドロップ統計の取得に失敗しました</p>
  if (stats.length === 0) return null

  return (
    <details data-testid="drop-stats-details" className="group">
      <DetailSummary>
        <DetailHeading compact>PID 別ドロップ統計</DetailHeading>
      </DetailSummary>
      <div className="min-w-0 max-w-full overflow-x-auto">
        {/* カット版の表示は位置の行が長く、7 列目に置くと右が切れる。位置は PID の行の下に全幅で置く。 */}
        <div
          className={cn(
            'grid gap-x-3 gap-y-0.5',
            cutView ? 'grid-cols-[auto_auto_1fr_1fr_1fr_1fr]' : 'grid-cols-[auto_auto_1fr_1fr_1fr_1fr_minmax(0,2fr)]',
          )}
        >
          <span className="text-muted-foreground">PID</span>
          <span className="text-muted-foreground">種別</span>
          <span className="text-right text-muted-foreground">packets</span>
          <span className="text-right text-muted-foreground">ドロップ</span>
          <span className="text-right text-muted-foreground">エラー</span>
          <span className="text-right text-muted-foreground">スクランブル</span>
          <span className={cn('text-muted-foreground', cutView && 'col-span-full pl-4')}>
            {cutView ? 'カット版の時刻（原本の経過）' : '録画開始からの経過'}
          </span>
          {stats.map((s) => {
            const positions = s.positions ?? []
            return (
              <div key={s.pid} className={cn('grid grid-cols-subgrid', cutView ? 'col-span-full' : 'col-span-7')}>
                <span>0x{s.pid.toString(16).padStart(4, '0')}</span>
                {/* 分類できなかった PID は種別なし（PID 番号だけで統計は成立する） */}
                <span className="text-muted-foreground">
                  {s.pidType ? (pidTypeLabels[s.pidType] ?? s.pidType) : '—'}
                </span>
                <span className="text-right">{s.packets.toLocaleString()}</span>
                <span className={cn('text-right', s.drops > 0 && 'text-destructive')}>
                  {s.drops.toLocaleString()}
                </span>
                <span className={cn('text-right', s.errors > 0 && 'text-destructive')}>
                  {s.errors.toLocaleString()}
                </span>
                <span className={cn('text-right', s.scrambled > 0 && 'text-destructive')}>
                  {s.scrambled.toLocaleString()}
                </span>
                {/* カット版の表示は位置が別の行になるので、ドロップが無い PID の「—」は省く。 */}
                {!(cutView && positions.length === 0 && s.drops === 0) && (
                  <div className={cn('min-w-0', cutView && 'col-span-full pl-4')}>
                    <div className="flex flex-col">
                      {positions.map((position) => (
                        <DropPositionText key={position.byteOffset} position={position} keepRanges={keepRanges} />
                      ))}
                      {/* 上限で切り詰めた場合だけ「N 件中 M 件」。positions が 0 件なのは
                          上限ではなく未採取（この機能より前の録画）なので別の文言にする。 */}
                      {positions.length > 0 && s.drops > positions.length && (
                        <span className="text-muted-foreground">
                          {s.drops.toLocaleString()} 件中 {positions.length.toLocaleString()} 件を表示
                        </span>
                      )}
                      {positions.length === 0 && (s.drops === 0 ? '—' : '位置は未採取')}
                    </div>
                  </div>
                )}
              </div>
            )
          })}
        </div>
      </div>
    </details>
  )
}
