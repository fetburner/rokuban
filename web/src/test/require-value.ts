/** requireValue fails a test immediately when a fixture lookup is missing. */
export function requireValue<T>(value: T | undefined, description = 'test value'): T {
  if (value === undefined) throw new Error(`Expected ${description} to exist`)
  return value
}
