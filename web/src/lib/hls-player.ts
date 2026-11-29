import type Hls from 'hls.js'

/** HlsLike はプレイヤーが使う hls.js の宣言済み API に絞った契約。 */
export type HlsLike = Pick<
  Hls,
  | 'destroy'
  | 'loadSource'
  | 'attachMedia'
  | 'subtitleDisplay'
  | 'audioTrack'
  | 'audioTracks'
  | 'on'
  | 'latency'
  | 'mainForwardBufferInfo'
>
