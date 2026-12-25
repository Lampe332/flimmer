/** Client for the 1.2 endpoints (`server/src/free.rs`, `watch.rs`, `lists.rs`). The types are the contract between server and pages. */
import { request, type Item, type MediaType } from './api'
import { getPrefs } from './prefs'

const json = (method: string, body?: unknown): RequestInit =>
  body === undefined ? { method } : { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }

/** Where a device stands says more than its language: many Swiss and Austrian ones are set to "Deutsch (Deutschland)". */
const ZONES: Record<string, string> = { Zurich: 'CH', Vienna: 'AT', Berlin: 'DE', Busingen: 'DE', Paris: 'FR', Rome: 'IT', Madrid: 'ES', London: 'GB', Amsterdam: 'NL', Warsaw: 'PL', Lisbon: 'PT', Istanbul: 'TR' }

/** The viewer's country: the setting, else the place of the clock, else the system's region, else Switzerland. */
export function region(): string {
  const set = getPrefs().region
  if (set !== 'auto') return set
  const here = ZONES[Intl.DateTimeFormat().resolvedOptions().timeZone?.replace('Europe/', '')]
  if (here) return here
  for (const tag of navigator.languages ?? [navigator.language]) {
    const r = /-([A-Z]{2})\b/.exec(tag)?.[1]
    if (r && r !== 'US') return r
  }
  return 'CH'
}

// ---- free and legal sources: public broadcasters' libraries, public domain films ----
export type FreeSource = 'mediathek' | 'archive'
export interface FreeHit {
  /** opaque, for `open` and `/play/frei/:id` */
  id: string
  source: FreeSource
  /** "ZDF", "ARTE.DE", "Internet Archive" */
  channel: string
  title: string
  /** show or series the entry belongs to, may be empty */
  topic: string
  description: string
  minutes: number
  height: number | null
  /** audio language, ISO 639-1, null when unknown */
  language: string | null
  /** "audio description", "original with subtitles" and the like */
  note: 'ad' | 'ov' | 'sign' | null
  subtitles: boolean
  /** ISO date it was broadcast or published */
  date: string | null
  website: string | null
  /** the TMDB title it was matched to, when the match is certain */
  item: Item | null
  season: number | null
  episode: number | null
  /** age limit in the file's name; such films are often closed by day. Entries stored earlier lack it. */
  age?: number | null
}
export type FreeKind = 'film' | 'serie' | 'doku' | 'kinder' | 'klassiker'
export interface FreePage {
  page: number
  more: boolean
  results: FreeHit[]
}
export interface FreeStream {
  stream_id: string
  kind: 'hls' | 'mp4'
  hit: FreeHit
  /** WebVTT served by Flimmer */
  subtitle_url: string | null
}

// ---- where to watch, discover, calendar ----
export interface Service {
  id: number
  name: string
  /** full image URL */
  logo: string | null
}
export interface WhereToWatch {
  region: string
  /** TMDB's "watch" page of the title (data: JustWatch, must be named) */
  link: string | null
  flatrate: Service[]
  free: Service[]
  ads: Service[]
  rent: Service[]
  buy: Service[]
}
export interface DiscoverQuery {
  page?: number
  sort?: 'popular' | 'top' | 'new' | 'trend'
  genres?: number[]
  yearFrom?: number
  yearTo?: number
  ratingMin?: number
  votesMin?: number
  votesMax?: number
  runtimeMax?: number
  /** original language, ISO 639-1 */
  original?: string
  services?: number[]
}
export interface CalendarEntry {
  item: Item
  kind: 'episode' | 'movie'
  season: number | null
  episode: number | null
  episode_name: string | null
  still: string | null
}
export interface CalendarDay {
  /** YYYY-MM-DD */
  date: string
  entries: CalendarEntry[]
}

// ---- own lists ----
export interface ListInfo {
  id: number
  name: string
  count: number
  /** up to four posters, newest first */
  covers: string[]
  updated_at: string
  /** only with `has`: the asked title is on this list */
  has?: boolean
}
export interface ListFull {
  id: number
  name: string
  items: Item[]
}
export interface ImportResult {
  added: number
  known: number
  /** titles that could not be matched */
  missed: string[]
}

export const extra = {
  /** Free ways to watch this title, best first. Empty when there are none. */
  free: (type: MediaType, id: number, s?: number, e?: number) =>
    request<{ results: FreeHit[] }>(`/free/title/${type}/${id}${type === 'tv' && s !== undefined && e !== undefined ? `?s=${s}&e=${e}` : ''}`),
  freeOpen: (id: string) => request<FreeStream>('/free/open', json('POST', { id })),
  freeBrowse: (kind: FreeKind, opts: { q?: string; channel?: string; page?: number } = {}) => {
    const p = new URLSearchParams({ kind, page: String(opts.page ?? 1) })
    if (opts.q) p.set('q', opts.q)
    if (opts.channel) p.set('channel', opts.channel)
    return request<FreePage>(`/free/browse?${p}`)
  },

  where: (type: MediaType, id: number) => request<WhereToWatch>(`/where/${type}/${id}?region=${region()}`),
  services: () => request<Service[]>(`/services?region=${region()}`),
  discover: (type: MediaType, q: DiscoverQuery) => {
    const p = new URLSearchParams({ page: String(q.page ?? 1), sort: q.sort ?? 'popular', region: region() })
    if (q.genres?.length) p.set('genres', q.genres.join(','))
    if (q.yearFrom) p.set('year_from', String(q.yearFrom))
    if (q.yearTo) p.set('year_to', String(q.yearTo))
    if (q.ratingMin) p.set('rating_min', String(q.ratingMin))
    if (q.votesMin) p.set('votes_min', String(q.votesMin))
    if (q.votesMax) p.set('votes_max', String(q.votesMax))
    if (q.runtimeMax) p.set('runtime_max', String(q.runtimeMax))
    if (q.original) p.set('original', q.original)
    if (q.services?.length) p.set('services', q.services.join(','))
    return request<{ page: number; total_pages: number; results: Item[] }>(`/discover/${type}?${p}`)
  },
  /** Upcoming episodes and releases of titles on the watchlist, in progress or liked. */
  calendar: (from: string, days = 42) => request<{ days: CalendarDay[] }>(`/calendar?from=${from}&days=${days}&region=${region()}`),

  lists: (has?: { type: MediaType; id: number }) => request<ListInfo[]>(`/lists${has ? `?has=${has.type}:${has.id}` : ''}`),
  list: (id: number) => request<ListFull>(`/lists/${id}`),
  listCreate: (name: string) => request<ListInfo>('/lists', json('POST', { name })),
  listRename: (id: number, name: string) => request<void>(`/lists/${id}`, json('PUT', { name })),
  listDelete: (id: number) => request<void>(`/lists/${id}`, json('DELETE')),
  listAdd: (id: number, item: Item) => request<void>(`/lists/${id}/items/${item.type}/${item.id}`, json('PUT', item)),
  listRemove: (id: number, type: MediaType, tmdb: number) => request<void>(`/lists/${id}/items/${type}/${tmdb}`, json('DELETE')),

  /** A Letterboxd, IMDb or Trakt CSV export; `target` is the watchlist or the history ("watched"). */
  importCsv: (text: string, target: 'watchlist' | 'watched') => request<ImportResult>('/import/csv', json('POST', { text, target })),
}
