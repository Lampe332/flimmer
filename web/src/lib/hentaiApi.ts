import type { Entry } from './localLibrary'

type DateParts = { year: number | null; month: number | null; day: number | null }
type Person = { id: number; name: { full: string | null; native: string | null }; image?: { large: string | null } }
export type Studio = { id: number; name: string }
export interface Media {
  /** When it was put on a list (ms). */
  addedAt?: number
  id: number
  isAdult: boolean
  title: { romaji: string | null; native: string | null; english: string | null }
  synonyms: string[]
  description: string | null
  coverImage: { large: string | null; extraLarge: string | null; color: string | null }
  bannerImage: string | null
  episodes: number | null
  duration: number | null
  status: string | null
  format: string | null
  seasonYear: number | null
  startDate: DateParts | null
  endDate: DateParts | null
  averageScore: number | null
  popularity: number | null
  genres: string[]
  tags: { name: string; rank: number }[]
  studios: { nodes: { id?: number; name: string }[] }
  siteUrl: string | null
  source: string | null
  characters?: { edges?: { role: string | null }[]; nodes: Person[] }
  staff?: { nodes: Person[] }
  airingSchedule?: { nodes: { episode: number; airingAt: number }[] }
  relations?: { edges: { relationType: string; node: Pick<Media, 'id' | 'title' | 'coverImage' | 'isAdult'> & { type: string } }[] }
}
export type SearchResult = { items: Media[]; hasNextPage: boolean; page: number }
export type HentaiFilters = {
  genres: string[]
  tags: { name: string; category: string | null; isAdult: boolean }[]
}
export const hubLink = (id: number) => '/hentais/online/' + id

export type BrowseOptions = {
  yearMin?: number
  yearMax?: number
  ratingMin?: number
  ratingMax?: number
  votes?: number
  q?: string
  tags?: string[]
  genres?: string[]
  exclude?: string[]
  excludeGenres?: string[]
  sort?: 'popular' | 'newest' | 'score' | 'search' | 'oldest' | 'title' | 'title_desc' | 'episodes' | 'trending'
  studioId?: number
  any?: boolean
  year?: string | number
  format?: string
  status?: string
}
export type HentaiCatalog = { popular: Media[]; recent: Media[] }

// This client has no write method. In particular, it never receives playback events or local marks.
async function get<T>(path: string, signal?: AbortSignal): Promise<T> {
  const response = await fetch('/api/hentai/' + path, { signal, cache: 'no-store' })
  if (!response.ok) throw new Error(String(response.status))
  return response.json()
}
export const hentaiApi = {
  filters: (signal?: AbortSignal) => get<HentaiFilters>('filters', signal),
  studios: (q: string, signal?: AbortSignal) => get<Studio[]>('studios?' + new URLSearchParams({ q }), signal),
  browse: (options: BrowseOptions, page = 1, signal?: AbortSignal) => {
    const params = new URLSearchParams({ page: String(page) })
    for (const [key, val] of Object.entries(options)) {
      if (val === undefined || val === false || val === '' || (Array.isArray(val) && !val.length)) continue
      params.set(key, Array.isArray(val) ? val.join(',') : String(val))
    }
    return get<SearchResult>('browse?' + params, signal).then(page => {
      // AniList sometimes includes both score boundaries despite its strict
      // comparison names. Enforce the user's inclusive slider values exactly.
      if (!options.ratingMin && !options.ratingMax && !options.yearMin && !options.yearMax) return page
      const items = page.items.filter(item => {
        const year = item.startDate?.year ?? item.seasonYear
        if (options.yearMin && (!year || year < options.yearMin)) return false
        if (options.yearMax && (!year || year > options.yearMax)) return false
        if (options.ratingMin && (item.averageScore == null || item.averageScore < options.ratingMin * 10)) return false
        if (options.ratingMax && (item.averageScore == null || item.averageScore > options.ratingMax * 10)) return false
        return true
      })
      return { ...page, items }
    })
  },
  home: (signal?: AbortSignal) => get<HentaiCatalog>('home', signal),
  search: (q: string, page = 1, signal?: AbortSignal) =>
    get<SearchResult>('search?' + new URLSearchParams({ q: q.trim(), page: String(page) }), signal),
  title: (id: number, signal?: AbortSignal) => get<Media>('title/' + id, signal),
}

export const localAniId = (item: Entry & { anilistId?: number }): number | undefined => {
  if (item.anilistId) return item.anilistId
  const m = /^al(\d+)-s\d+e\d+$/i.exec(item.id)
  return m ? Number(m[1]) : undefined
}
export function mediaTitle(item: Pick<Media, 'title' | 'id'>, lang: string) {
  const { native, english, romaji } = item.title
  return (lang === 'ja' && native) || (lang === 'en' && english) || romaji || english || native || '#' + item.id
}
export const catalogImage = (src?: string | null) => src?.startsWith('/api/hentai/image/') ? src : undefined
export const mediaCover = (item: Pick<Media, 'coverImage'>) =>
  catalogImage(item.coverImage?.extraLarge) ?? catalogImage(item.coverImage?.large)
export function mediaTags(item: Media) {
  const seen = new Set<string>(['hentai', 'hd'])
  return [...(item.genres ?? []), ...(item.tags ?? []).map(t => t.name)].filter(tag => {
    const key = tag.trim().toLowerCase()
    if (!key || seen.has(key)) return false
    seen.add(key)
    return true
  })
}
export function tagKey(tag: string) {
  const compact = tag.toLowerCase().replace(/[^a-z0-9]/g, '')
  switch (compact) {
    case 'pregnancy': return 'pregnant'
    case 'netorare': return 'ntr'
    case 'bigboobs': case 'bigbreasts': return 'largebreasts'
    default: return compact || tag.trim().toLowerCase()
  }
}
export function isBlocked(item: Media, blocked: string[]) {
  const keys = new Set(blocked.map(tagKey))
  return !item.isAdult || mediaTags(item).some(tag => keys.has(tagKey(tag)))
}
