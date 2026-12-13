import type { Recording, RecordingTimelineItem } from '@/api/generated'

/**
 * recordingTimelineList は GET /api/recordings/timeline のサーバーの振る舞いを写す。
 * 時間軸を描く項目だけを返し、dropSummary は計測済みの行（一覧と同じく項目がある行）
 * にだけ入れる。一覧の他の項目は載せないので、時間軸がそれを読むと型と表示で気づける。
 */
export function recordingTimelineList(recordings: readonly Recording[]): RecordingTimelineItem[] {
  return recordings.map((recording) => ({
    id: recording.id,
    site: recording.site,
    channelType: recording.channelType,
    title: recording.title,
    startAt: recording.startAt,
    durationMs: recording.durationMs,
    status: recording.status,
    ...(recording.dropSummary === undefined ? {} : { dropSummary: recording.dropSummary }),
  }))
}
