/** Client for the 1.2 endpoints (`server/src/watch.rs`, `lists.rs`). The types are the contract between server and pages. */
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
  /** one of `genres` is enough */
  anyGenre?: boolean
  without?: number[]
  yearFrom?: number
  yearTo?: number
  ratingMin?: number
  ratingMax?: number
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
  /** network or service of a show */
  network: string | null
  /** how a film starts */
  release: 'cinema' | 'digital' | null
  /** followed by the viewer, not just popular */
  mine: boolean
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
  where: (type: MediaType, id: number) => request<WhereToWatch>(`/where/${type}/${id}?region=${region()}`),
  services: () => request<Service[]>(`/services?region=${region()}`),
  discover: (type: MediaType, q: DiscoverQuery) => {
    const p = new URLSearchParams({ page: String(q.page ?? 1), sort: q.sort ?? 'popular', region: region() })
    if (q.genres?.length) p.set('genres', q.genres.join(','))
    if (q.anyGenre && q.genres && q.genres.length > 1) p.set('genres_mode', 'any')
    if (q.without?.length) p.set('without_genres', q.without.join(','))
    if (q.yearFrom) p.set('year_from', String(q.yearFrom))
    if (q.yearTo) p.set('year_to', String(q.yearTo))
    if (q.ratingMin) p.set('rating_min', String(q.ratingMin))
    if (q.ratingMax) p.set('rating_max', String(q.ratingMax))
    if (q.votesMin) p.set('votes_min', String(q.votesMin))
    if (q.votesMax) p.set('votes_max', String(q.votesMax))
    if (q.runtimeMax) p.set('runtime_max', String(q.runtimeMax))
    if (q.original) p.set('original', q.original)
    if (q.services?.length) p.set('services', q.services.join(','))
    return request<{ page: number; total_pages: number; total_results?: number; results: Item[] }>(`/discover/${type}?${p}`)
  },
  /** Upcoming episodes and releases of titles on the watchlist, in progress or liked; `all`: popular titles as well. */
  calendar: (from: string, days = 42, all = false) =>
    request<{ days: CalendarDay[] }>(`/calendar?from=${from}&days=${days}&region=${region()}${all ? '&scope=all' : ''}`),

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
