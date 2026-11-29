import type { LiveAudioChoice } from '@/lib/live'

/** PlaybackAudioOption は音声メニューに出す選択肢と値を表す。 */
export type PlaybackAudioOption = {
  value: LiveAudioChoice | undefined
  label: string
}

/** TilePreview はシーク位置に出すタイルと時刻ラベルの配置を表す。 */
export type TilePreview = {
  x: number
  y: number
  left: number
  width: number
  height: number
  /** ホバー位置の再生位置（秒）。タイルの下の時刻ラベルに使う。 */
  seconds: number
} | null

/**
 * PLAYBACK_RATES は再生速度のメニューに並べる速度。
 * チャプター編集の帯の速度ボタンもこの順に速度を切り替える。
 */
export const PLAYBACK_RATES = [0.5, 0.75, 1, 1.25, 1.5, 1.75, 2]
