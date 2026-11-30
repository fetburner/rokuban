import type { LiveLoadError } from '@/lib/live'
import type { PlaybackErrorMessages } from '@/lib/playback-mode'

/** LiveErrorMessage は再生 strategy が選んだエラー分類と文言を表示する。 */
export function LiveErrorMessage({
  error,
  errorMessages,
}: {
  error: LiveLoadError
  errorMessages: PlaybackErrorMessages
}) {
  if (error.kind === 'unreachable') {
    return (
      <p className="text-sm text-muted-foreground">
        録画サーバーの自宅側に接続できません。自宅サーバーが起動しているか、
        ネットワークが繋がっているかを確認してください。
      </p>
    )
  }
  if (error.kind === 'capacity') {
    return (
      <div className="text-sm text-destructive">
        <p>{errorMessages.capacity.title}</p>
        <p className="text-muted-foreground">{errorMessages.capacity.guidance}</p>
        {error.message !== '' && <p className="text-muted-foreground">{error.message}</p>}
      </div>
    )
  }
  return (
    <div className="text-sm text-destructive">
      <p>{errorMessages.otherTitle}</p>
      {error.message !== '' && <p className="text-muted-foreground">{error.message}</p>}
    </div>
  )
}
