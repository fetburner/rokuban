const nodeArrayFixture: string[] = []

// @ts-expect-error noUncheckedIndexedAccess must report an unchecked array read.
export const nodeUncheckedArrayValue: string = nodeArrayFixture[0]

// @ts-expect-error noImplicitReturns must report this missing return path.
export function nodeMissingReturn(value: boolean) {
  if (value) return 1
}
