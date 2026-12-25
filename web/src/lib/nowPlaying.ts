import { request, type MediaType } from './api'

/** What a device of this Flimmer is playing (`GET /api/now-playing`). */
export interface NowPlaying {
  device: string
  kind: 'pc' | 'phone' | 'tablet'
  type: MediaType
  id: number
  season: number
  episode: number
  title: string
  poster: string | null
  position: number
  duration: number
  paused: boolean
  /** Milliseconds, or an ISO time. */
  updated_at: number | string
  self: boolean
}

export type Playing = Omit<NowPlaying, 'device' | 'kind' | 'updated_at' | 'self'>

export const nowPlayingApi = {
  list: () => request<NowPlaying[]>('/now-playing'),
}

const EVERY_MS = 10_000
let last: { at: number; paused: boolean; key: string } | null = null
// One after the other: a late report must not arrive after the clear.
let queue: Promise<unknown> = Promise.resolve()
const send = (init: RequestInit) => {
  queue = queue.then(() => request('/now-playing', init)).catch(() => undefined)
}

/** Tell the other devices what plays here: at most every 10 seconds, at once on pause, resume or another title. */
export function reportPlaying(p: Playing) {
  const key = `${p.type}/${p.id}/${p.season}/${p.episode}`
  const now = Date.now()
  // The player saves on a 10 second timer; a little slack keeps every tick instead of every second one.
  if (last && last.key === key && last.paused === p.paused && now - last.at < EVERY_MS - 500) return
  last = { at: now, paused: p.paused, key }
  send({ method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(p) })
}

/** The player closed: nothing plays here any more. */
export function clearPlaying() {
  if (!last) return
  last = null
  send({ method: 'DELETE' })
}
