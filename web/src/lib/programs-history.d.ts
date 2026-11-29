import '@tanstack/react-router'

declare module '@tanstack/react-router' {
  interface HistoryState {
    /** 番組表の日付ストリップでこの履歴 entry の日付を手動選択したことを示す。 */
    programsManualDay?: true
  }
}
