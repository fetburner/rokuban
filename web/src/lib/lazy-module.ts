/** Normalize lazy import failures for the route and nested-component error boundaries. */
export function importLazyModule<T>(importer: () => Promise<T>): () => Promise<T> {
  return () => importer().catch((cause: unknown) => {
    throw new Error('Lazy module import failed', { cause })
  })
}
