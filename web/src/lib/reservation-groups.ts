import type { CapacityOverage, Reservation, ReservationPageMember } from '@/api/generated'
import { overageWindow, worstOverage } from '@/lib/capacity'
import { programTitle } from '@/lib/program-labels'
import { reservationVerdict } from '@/lib/reservation-labels'

export type ReservationGroup = {
  /** シリーズは値、series=null は予約ごとの site/programId で識別する。 */
  key: string
  series: string | null
  title: string
  /** 全体のグループ件数を作る compact member。詳細 API をまだ取得していない行も含む。 */
  members: ReservationPageMember[]
  /** 読み込み済みの詳細行だけ。画面で展開して表示する。 */
  reservations: Reservation[]
  /** スキップを飛ばした次回。すべてスキップなら最初の予約。 */
  next: ReservationPageMember
  /** 結論ごとの件数。録画予定（不足なし）は無印なので数えない。 */
  badges: {
    notRecorded: number
    skipExcluded: number
    skipDuplicate: number
    capacityShortfall: number
  }
  /** 集約した容量バッジの遷移先と説明に使う、最も不足の大きい区間。 */
  capacityTarget?: CapacityOverage
}

type ProgramKey = `${string}:${number}`

/**
 * groupReservations は、全体の compact member から件数・順番・結論を作り、
 * rich rows から読み込み済みの詳細だけを添える。
 *
 * null は共有可能なシリーズ値ではないため、同じ null 同士もまとめない。
 * グループの並びはスキップを除いた次回の開始時刻で決め、次回候補が全てスキップなら
 * 最初の予約を使う。件数とバッジは未取得の詳細も含む。
 */
export function groupReservations(
  members: readonly ReservationPageMember[],
  reservations: readonly Reservation[],
  overages: readonly CapacityOverage[],
): ReservationGroup[] {
  const loadedByProgram = new Map<ProgramKey, Reservation>()
  for (const reservation of reservations) {
    loadedByProgram.set(programKey(reservation.site, reservation.programId), reservation)
  }
  const grouped = new Map<string, { series: string | null; members: ReservationPageMember[] }>()

  for (const member of members) {
    const series = member.series
    const key = series === null
      ? `reservation:${member.site}:${member.programId}`
      : `series:${series}`
    const group = grouped.get(key)
    if (group) group.members.push(member)
    else grouped.set(key, { series, members: [member] })
  }

  const rows = [...grouped].map(([key, group]): ReservationGroup => {
    const episodes = [...group.members].sort(compareMembers)
    const firstEpisode = episodes.at(0)
    if (!firstEpisode) throw new Error('Reservation group has no members')
    const next = episodes.find((member) => !member.skip) ?? firstEpisode
    const badges = {
      notRecorded: 0,
      skipExcluded: 0,
      skipDuplicate: 0,
      capacityShortfall: 0,
    }
    const relatedOverages: CapacityOverage[] = []

    for (const member of episodes) {
      const verdict = reservationVerdict(member, overages)
      switch (verdict.kind) {
        case 'not-recorded':
          badges.notRecorded += 1
          break
        case 'skip-excluded':
          badges.skipExcluded += 1
          break
        case 'skip-duplicate':
          badges.skipDuplicate += 1
          break
        case 'scheduled-shortfall':
          badges.capacityShortfall += 1
          relatedOverages.push(...verdict.overages)
          break
        case 'scheduled':
          break
      }
    }

    const loaded = episodes.flatMap((member) => {
      const reservation = loadedByProgram.get(programKey(member.site, member.programId))
      return reservation === undefined ? [] : [reservation]
    })
    return {
      key,
      series: group.series,
      title: group.series ?? programTitle(firstEpisode.title),
      members: episodes,
      reservations: loaded,
      next,
      badges,
      capacityTarget: worstOverage(relatedOverages) ?? undefined,
    }
  })

  return rows.sort((a, b) => {
    const byNext = Date.parse(a.next.startAt) - Date.parse(b.next.startAt)
    return byNext || a.title.localeCompare(b.title, 'ja') || a.key.localeCompare(b.key, 'ja')
  })
}

function programKey(site: string, programId: number): ProgramKey {
  return `${site}:${programId}`
}

function compareMembers(a: ReservationPageMember, b: ReservationPageMember): number {
  return (
    Date.parse(a.startAt) - Date.parse(b.startAt) ||
    a.site.localeCompare(b.site, 'ja') ||
    a.programId - b.programId
  )
}

/** 代表する容量不足区間の時刻。バッジから番組表の該当時間へ進む。 */
export function reservationGroupCapacityAt(group: ReservationGroup): number | undefined {
  const target = group.capacityTarget
  return target === undefined ? undefined : overageWindow(target).startMs
}
