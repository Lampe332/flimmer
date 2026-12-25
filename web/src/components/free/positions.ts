/** Where a film without a TMDB title stopped: kept on this device under the entry's id, the last 200. */
const KEY = 'flimmer.free.at'
const KEEP = 200

type Row = [id: string, seconds: number]

function read(): Row[] {
  try {
    const v: unknown = JSON.parse(localStorage.getItem(KEY) ?? '[]')
    return Array.isArray(v) ? v.filter((r): r is Row => Array.isArray(r) && typeof r[0] === 'string' && Number.isFinite(r[1])) : []
  } catch {
    return []
  }
}

export const readPosition = (id: string): number => read().find((r) => r[0] === id)?.[1] ?? 0

/** Newest first. The first seconds and the credits count as "from the start". */
export function savePosition(id: string, seconds: number, duration: number) {
  const rest = read().filter((r) => r[0] !== id)
  const inside = seconds >= 5 && (duration <= 0 || seconds < duration * 0.95)
  try {
    localStorage.setItem(KEY, JSON.stringify((inside ? [[id, Math.floor(seconds)] as Row, ...rest] : rest).slice(0, KEEP)))
  } catch {
    // storage full or blocked: it starts from the beginning next time
  }
}

/** The PC keeps the spot now. */
export function forgetPosition(id: string) {
  const all = read()
  const rest = all.filter((r) => r[0] !== id)
  if (rest.length < all.length) localStorage.setItem(KEY, JSON.stringify(rest))
}
