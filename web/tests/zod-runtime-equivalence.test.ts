import { expect, it } from 'vitest'
import * as classic from '../src/api/zod.ts'
import { ListProgramsQueryParams } from '../src/api/zod/list-programs.ts'
import { ListRecordingsQueryParams } from '../src/api/zod/list-recordings.ts'
import { PutRecordingPlaybackPositionBody } from '../src/api/zod/put-recording-playback-position.ts'
import { SearchProgramsBody } from '../src/api/zod/search-programs.ts'

const start = '2026-12-04T12:00:00+09:00'
const end = '2026-12-04T13:00:00+09:00'
const match = { target: 'name', mode: 'keyword', value: '番組' }

it.each([
  {
    name: '番組表: タイムゾーン、サービス ID の範囲と整数性',
    mini: ListProgramsQueryParams,
    full: classic.ListProgramsQueryParams,
    accepts: [{ start, end }, { start, end, service: [1, 6553565535] }],
    rejects: [
      { start: '2026-12-04T12:00:00', end },
      { start, end, service: [1, 0] },
      { start, end, service: [6553565536] },
      { start, end, service: [1.5] },
      { start, end, service: ['1'] },
    ],
  },
  {
    name: '録画一覧: 既定値、列挙値、正規表現と値域',
    mini: ListRecordingsQueryParams,
    full: classic.ListRecordingsQueryParams,
    accepts: [
      {},
      { genre: [0, 15], site: ['123', 'osaka_2'], limit: 200, status: 'finished' },
      { order: 'asc', trash: false, before: start, beforeId: 4, unknownKey: 'strip' },
    ],
    rejects: [
      { status: 'bogus' }, { site: ['Bad--Name'] }, { genre: [1, 16] },
      { limit: 0 }, { limit: 201 }, { limit: '100' },
    ],
  },
  {
    name: '番組検索: ネストした既定値、null、未知のキーと曜日の値域',
    mini: SearchProgramsBody,
    full: classic.SearchProgramsBody,
    accepts: [
      {},
      { isFree: null, durationMinMs: null, textMatches: [match], unknownKey: 'strip' },
      { textMatches: [{ ...match, negate: true }], times: [{ weekdays: 127, startSec: 86400, endSec: 0 }] },
    ],
    rejects: [
      { textMatches: [{ ...match, caseSensitive: null }] },
      { textMatches: [{ ...match, target: 'bogus' }] },
      { times: [{ weekdays: 0, startSec: 0, endSec: 100 }] },
      { times: [{ weekdays: 1, startSec: 0, endSec: 86401 }] },
    ],
  },
  {
    name: '再生位置: 最小値と整数性',
    mini: PutRecordingPlaybackPositionBody,
    full: classic.PutRecordingPlaybackPositionBody,
    accepts: [{ positionMs: 2000 }, { positionMs: 3000, unknownKey: 'strip' }],
    rejects: [{ positionMs: 1999 }, { positionMs: 2000.5 }, { positionMs: '2000' }, {}],
  },
])('$name の受理・拒否と出力が従来の生成スキーマと一致する', ({ mini, full, accepts, rejects }) => {
  for (const input of accepts) {
    const expected = full.safeParse(input)
    expect(expected.success, JSON.stringify(input)).toBe(true)
    expect(mini.safeParse(input)).toEqual(expected)
  }
  for (const input of rejects) {
    expect(full.safeParse(input).success, JSON.stringify(input)).toBe(false)
    expect(mini.safeParse(input).success, JSON.stringify(input)).toBe(false)
  }
})
