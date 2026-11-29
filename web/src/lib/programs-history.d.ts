import '@tanstack/react-router'

declare module '@tanstack/react-router' {
  interface HistoryState {
    /** True when the current ProgramsPage history entry picked its day manually. */
    programsManualDay?: true
  }
}
