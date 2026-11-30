const appArrayFixture: string[] = []

// @ts-expect-error noUncheckedIndexedAccess must report an unchecked array read.
export const appUncheckedArrayValue: string = appArrayFixture[0]

// @ts-expect-error noImplicitReturns must report this missing return path.
export function appMissingReturn(value: boolean) {
  if (value) return 1
}
