const P = (p: any) => p.children ?? null
const handler = { get: () => P }
export const Tooltip: any = new Proxy({}, handler)
export const Dialog: any = new Proxy({}, handler)
export const AlertDialog: any = new Proxy({}, handler)
