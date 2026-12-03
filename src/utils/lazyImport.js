// Lazy-loaded libraries (html2pdf, jszip, heic-to) are built into files whose
// names change on every deploy. A tab opened before a deploy still asks for
// the old file names, which no longer exist, so the import fails with
// "Failed to fetch dynamically imported module" (Chrome), "Importing a module
// script failed" (Safari/iPad), etc. Reloading the page picks up the current
// build. This turns that failure into a clear message the user can act on and
// marks it so callers that have no unsaved state can reload automatically.

const STALE_CHUNK_PATTERNS = [
  /failed to fetch dynamically imported module/i,
  /importing a module script failed/i,
  /error loading dynamically imported module/i,
  /not a valid javascript mime type/i,
]

export const STALE_APP_MESSAGE = 'La aplicación se actualizó. Recarga la página e intenta de nuevo.'

export function isStaleChunkError(err) {
  if (err?.staleChunk) return true
  const msg = String(err?.message ?? err ?? '')
  return STALE_CHUNK_PATTERNS.some(re => re.test(msg))
}

export async function lazyImport(loader) {
  try {
    return await loader()
  } catch (err) {
    if (!isStaleChunkError(err)) throw err
    const wrapped = new Error(STALE_APP_MESSAGE, { cause: err })
    wrapped.staleChunk = true
    throw wrapped
  }
}
