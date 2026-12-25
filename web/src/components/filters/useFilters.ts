import { useInfiniteQuery, useQueries, useQuery } from '@tanstack/react-query'
import { useCallback, useLayoutEffect, useMemo, useRef } from 'react'
import { useLocation, useNavigate, useSearchParams } from 'react-router'
import { useI18n, type Key } from '../../i18n'
import { api, ApiError, type Item, type ListKind, type MediaType } from '../../lib/api'
import { extra, region } from '../../lib/extra'
import { locale } from '../../lib/format'
import { useHistory } from '../../lib/progress'
import { reducedMotion } from '../../lib/tilt'

/**
 * The filters of Filme and Serien. The address is the only place they live in, so Back, reload and shared links all
 * land on the same selection. PC, tablet and phone draw their own controls on top of `useFilters` and `useResults`.
 */
export type Sort = 'popular' | 'top' | 'new' | 'trend'
export type Filters = {
  /** null: no order chosen. Without any other filter the page shows its shelves instead of the grid. */
  sort: Sort | null
  genres: number[]
  /** genres that must not be there */
  without: number[]
  /** one of `genres` is enough; else a title has to have all of them */
  anyGenre: boolean
  yearFrom: number | null
  yearTo: number | null
  ratingMin: number | null
  ratingMax: number | null
  votesMin: number | null
  /** minutes, films only */
  runtimeMax: number | null
  /** ISO 639-1 */
  original: string | null
  services: number[]
  hideSeen: boolean
}
export type Mark = { id: string; label: string }
export type Batch = { page: number; total_pages: number; total_results?: number; results: Item[] }

export const SORTS: { id: Sort; label: Key }[] = [
  { id: 'popular', label: 'browse.popular' },
  { id: 'top', label: 'stoebern.sortTop' },
  { id: 'new', label: 'browse.newest' },
  { id: 'trend', label: 'stoebern.sortTrend' },
]
export const RATINGS: { from: number; label: Key }[] = [
  { from: 6, label: 'stoebern.ratingOk' },
  { from: 7, label: 'stoebern.ratingGood' },
  { from: 8, label: 'stoebern.ratingGreat' },
  { from: 8.5, label: 'stoebern.ratingBest' },
]
export const VOTES = [100, 1000]
/** The server takes this many genres at once, each way. */
const MAX_GENRES = 10
export const RUNTIMES = [90, 105, 120, 150]
export const LANGUAGES = ['de', 'en', 'fr', 'es', 'it', 'ja', 'ko', 'da', 'sv', 'no', 'pl', 'tr', 'pt', 'zh', 'hi']
export const YEAR_MIN = 1920
export const YEAR_MAX = new Date().getFullYear() + 1
/** Newest first; the last one stands for everything before. */
export const DECADES = [2020, 2010, 2000, 1990, 1980, 1970, 1960]

export const NONE: Filters = {
  sort: null,
  genres: [],
  without: [],
  anyGenre: false,
  yearFrom: null,
  yearTo: null,
  ratingMin: null,
  ratingMax: null,
  votesMin: null,
  runtimeMax: null,
  original: null,
  services: [],
  hideSeen: false,
}

/** Without a filter every order is a list of its own on the server. */
const LIST: Record<MediaType, Record<Sort, ListKind>> = {
  movie: { popular: 'popular', top: 'top_rated', new: 'now_playing', trend: 'trending' },
  tv: { popular: 'popular', top: 'top_rated', new: 'on_the_air', trend: 'trending' },
}
/** Old addresses (?liste=…) from Home and bookmarks. */
const OLD: Record<string, Sort> = { popular: 'popular', top_rated: 'top', now_playing: 'new', on_the_air: 'new', trending: 'trend' }

const ids = (raw: string | null) =>
  (raw ?? '')
    .split(',')
    .map(Number)
    .filter((n, i, a) => Number.isInteger(n) && n > 0 && a.indexOf(n) === i)

function num(raw: string | null, min: number, max: number) {
  const n = Number(raw)
  return raw && Number.isFinite(n) && n >= min && n <= max ? n : null
}

export function readFilters(p: URLSearchParams, type: MediaType): Filters {
  const raw = p.get('sort') ?? OLD[p.get('liste') ?? ''] ?? null
  const lang = p.get('sprache')
  const genres = ids(p.get('genre')).slice(0, MAX_GENRES)
  const ratingMin = num(p.get('ab'), 0.5, 10)
  const ratingMax = num(p.get('hoechstens'), 0.5, 9.99)
  return {
    sort: SORTS.find((s) => s.id === raw)?.id ?? null,
    genres,
    without: ids(p.get('ohne'))
      .filter((g) => !genres.includes(g))
      .slice(0, MAX_GENRES),
    anyGenre: p.get('eines') === '1',
    yearFrom: num(p.get('von'), 1870, 2100),
    yearTo: num(p.get('bis'), 1870, 2100),
    ratingMin,
    ratingMax: ratingMax && ratingMin && ratingMax < ratingMin ? null : ratingMax,
    votesMin: num(p.get('stimmen'), 1, 1_000_000),
    runtimeMax: type === 'movie' ? num(p.get('laenge'), 1, 600) : null,
    original: lang && /^[a-z]{2}$/.test(lang) ? lang : null,
    services: ids(p.get('dienste')).slice(0, 60),
    hideSeen: p.get('gesehen') === '0',
  }
}

/** The address of a selection, "?…" or empty. */
export function writeFilters(f: Filters): string {
  const p = new URLSearchParams()
  if (f.genres.length) p.set('genre', f.genres.join(','))
  if (f.without.length) p.set('ohne', f.without.join(','))
  if (f.anyGenre) p.set('eines', '1')
  if (f.sort) p.set('sort', f.sort)
  if (f.yearFrom) p.set('von', String(f.yearFrom))
  if (f.yearTo) p.set('bis', String(f.yearTo))
  if (f.ratingMin) p.set('ab', String(f.ratingMin))
  if (f.ratingMax) p.set('hoechstens', String(f.ratingMax))
  if (f.votesMin) p.set('stimmen', String(f.votesMin))
  if (f.runtimeMax) p.set('laenge', String(f.runtimeMax))
  if (f.original) p.set('sprache', f.original)
  if (f.services.length) p.set('dienste', f.services.join(','))
  if (f.hideSeen) p.set('gesehen', '0')
  const qs = p.toString().replace(/%2C/g, ',')
  return qs ? `?${qs}` : ''
}

export const basePath = (type: MediaType) => (type === 'movie' ? '/filme' : '/serien')

/** What only the discover route can answer; genre, years and order also work with the plain lists. */
const needsDiscover = (f: Filters) =>
  !!(
    f.without.length ||
    (f.anyGenre && f.genres.length > 1) ||
    f.genres.length > 5 ||
    f.ratingMin ||
    f.ratingMax ||
    f.votesMin ||
    f.runtimeMax ||
    f.original ||
    f.services.length ||
    (f.sort === 'trend' && (f.genres.length || f.yearFrom || f.yearTo))
  )
const narrowed = (f: Filters) => !!(f.genres.length || f.yearFrom || f.yearTo || needsDiscover(f))

async function fetchPage(type: MediaType, f: Filters, page: number): Promise<Batch> {
  const sort = f.sort ?? 'popular'
  if (!narrowed(f)) return api.list(type, LIST[type][sort], page, null)
  if (needsDiscover(f)) {
    try {
      return await extra.discover(type, {
        page,
        sort,
        genres: f.genres,
        anyGenre: f.anyGenre,
        without: f.without,
        yearFrom: f.yearFrom ?? undefined,
        yearTo: f.yearTo ?? undefined,
        ratingMin: f.ratingMin ?? undefined,
        ratingMax: f.ratingMax ?? undefined,
        votesMin: f.votesMin ?? undefined,
        runtimeMax: f.runtimeMax ?? undefined,
        original: f.original ?? undefined,
        services: f.services,
      })
    } catch (e) {
      // a server from before the discover route: genre, years and order still work
      if (!(e instanceof ApiError && e.status === 404)) throw e
    }
  }
  const years: [number, number] | undefined = f.yearFrom || f.yearTo ? [f.yearFrom ?? 1870, f.yearTo ?? YEAR_MAX] : undefined
  return api.list(type, 'popular', page, f.genres.length ? f.genres.slice(0, 5) : null, sort === 'trend' ? 'popular' : sort, years)
}

const nextPage = (last: Batch) => (last.page < Math.min(last.total_pages, 500) ? last.page + 1 : undefined)
/** Hiding seen titles happens here, not on the server, so it shares its pages with the same selection. */
const resultKey = (type: MediaType, f: Filters) =>
  narrowed(f) ? ['browse', type, writeFilters({ ...f, sort: f.sort ?? 'popular', hideSeen: false }), f.services.length ? region() : ''] : ['list', type, LIST[type][f.sort ?? 'popular'], null]

/** False on a server without the discover route: rating, length, language and services cannot be asked for there. */
export function useCanDiscover(): boolean {
  const q = useQuery({
    queryKey: ['discover-ok'],
    queryFn: () =>
      extra.discover('movie', { sort: 'popular' }).then(
        () => true,
        (e: unknown) => !(e instanceof ApiError && e.status === 404),
      ),
    staleTime: Infinity,
    gcTime: Infinity,
  })
  return q.data ?? true
}

/** Services the user can pick from, in his region; empty while loading or when the server has none. */
export function useServiceList(enabled = true) {
  return useQuery({ queryKey: ['services', region()], queryFn: extra.services, staleTime: 24 * 60 * 60_000, enabled })
}

export function useGenreList(type: MediaType) {
  return useQuery({ queryKey: ['genres', type], queryFn: () => api.genres(type), staleTime: Infinity })
}

export function languageName(code: string) {
  try {
    const n = new Intl.DisplayNames([locale()], { type: 'language' }).of(code)
    return n ? n.charAt(0).toUpperCase() + n.slice(1) : code
  } catch {
    return code
  }
}

/** The next state of a genre: free, wanted, left out, free. `full`: the server can leave genres out. */
export function cycleGenre(f: Pick<Filters, 'genres' | 'without'>, id: number, full: boolean): Pick<Filters, 'genres' | 'without'> {
  const genres = f.genres.filter((g) => g !== id)
  const without = f.without.filter((g) => g !== id)
  if (f.without.includes(id)) return { genres, without }
  if (f.genres.includes(id)) return { genres, without: full ? [...without, id].slice(-MAX_GENRES) : without }
  return { genres: [...genres, id].slice(-(full ? MAX_GENRES : 5)), without }
}

/** The same selection with one mark released. */
export function release(f: Filters, mark: string): Filters {
  if (mark.startsWith('genre:')) return { ...f, genres: f.genres.filter((g) => g !== Number(mark.slice(6))) }
  if (mark === 'year') return { ...f, yearFrom: null, yearTo: null }
  if (mark.startsWith('without:')) return { ...f, without: f.without.filter((g) => g !== Number(mark.slice(8))) }
  if (mark === 'rating') return { ...f, ratingMin: null, ratingMax: null }
  if (mark === 'votes') return { ...f, votesMin: null }
  if (mark === 'runtime') return { ...f, runtimeMax: null }
  if (mark === 'original') return { ...f, original: null }
  if (mark === 'services') return { ...f, services: [] }
  if (mark === 'seen') return { ...f, hideSeen: false }
  return f
}

export function useFilters(type: MediaType) {
  const { t } = useI18n()
  const [params] = useSearchParams()
  const navigate = useNavigate()
  const location = useLocation()
  const base = basePath(type)
  const can = useCanDiscover()
  const genreList = useGenreList(type).data

  const filters = useMemo(() => {
    const f = readFilters(params, type)
    return can ? f : { ...f, without: [], anyGenre: false, ratingMin: null, ratingMax: null, votesMin: null, runtimeMax: null, original: null, services: [] }
  }, [params, type, can])

  // Quick clicks come before the page has drawn the last one: they build on the selection already asked for.
  const asked = useRef<{ from: string; f: Filters } | null>(null)
  if (asked.current && asked.current.from !== location.key) asked.current = null
  const now = useCallback(() => asked.current?.f ?? filters, [filters])

  /** Goes on the sticky filter bar, the first child of the box it sticks in: a new selection starts right below the
      bar instead of deep inside the old grid, and the bar itself never jumps under the pointer. */
  const bar = useRef<HTMLDivElement>(null)
  const hold = useRef<{ y: number; stuck: boolean } | null>(null)
  /** Scroll position from which on the bar stands at the top. */
  const dockAt = () => {
    const el = bar.current
    if (!el?.parentElement) return null
    const box = el.parentElement
    const inner = box.getBoundingClientRect().top + window.scrollY + (parseFloat(getComputedStyle(box).paddingTop) || 0)
    return Math.max(0, Math.round(inner - (parseFloat(getComputedStyle(el).top) || 0)))
  }

  /** A filter is a history entry, so Back undoes it. `replace`: one more step of the same drag. */
  const apply = useCallback(
    (f: Filters, replace = false) => {
      const at = dockAt()
      hold.current = { y: window.scrollY, stuck: at !== null && window.scrollY >= at - 1 }
      asked.current = { from: location.key, f }
      // an open filter sheet (tablet) holds a history entry of its own: the choice takes its place, else Back needs one step more
      const sheet = !!window.history.state?.flimmerSheet && !!document.querySelector('.sb-sheet')
      navigate(base + writeFilters(f), { preventScrollReset: true, replace: replace || sheet })
    },
    [navigate, base, location.key],
  )
  useLayoutEffect(() => {
    const h = hold.current
    if (!h) return
    hold.current = null
    const at = dockAt()
    window.scrollTo(0, at === null ? h.y : h.stuck ? at : Math.min(h.y, at))
  }, [location.key])
  /** Before a filter opens: the page glides up until the bar stands at the top, so there is room below it. */
  const dock = useCallback(() => {
    const at = dockAt()
    if (at !== null && window.scrollY < at) window.scrollTo({ top: at, behavior: reducedMotion() ? 'auto' : 'smooth' })
  }, [])

  const set = useCallback((patch: Partial<Filters>, replace = false) => apply({ ...now(), ...patch }, replace), [apply, now])
  const remove = useCallback((mark: string) => apply(release(now(), mark)), [apply, now])
  const reset = useCallback(() => apply(NONE), [apply])

  const marks = useMemo<Mark[]>(() => {
    const name = (id: number) => genreList?.find((g) => g.id === id)?.name ?? '…'
    const out: Mark[] = filters.genres.map((id) => ({ id: `genre:${id}`, label: name(id) }))
    for (const id of filters.without) out.push({ id: `without:${id}`, label: t('stoebern.not', { name: name(id) }) })
    if (filters.yearFrom || filters.yearTo) out.push({ id: 'year', label: yearLabel(filters, t) })
    if (filters.ratingMin || filters.ratingMax) out.push({ id: 'rating', label: ratingLabel(filters, t) })
    if (filters.votesMin) out.push({ id: 'votes', label: votesLabel(filters.votesMin, t) })
    if (filters.runtimeMax) out.push({ id: 'runtime', label: t('stoebern.runtimeTo', { n: filters.runtimeMax }) })
    if (filters.original) out.push({ id: 'original', label: languageName(filters.original) })
    if (filters.services.length) out.push({ id: 'services', label: t('stoebern.services') })
    return out
  }, [filters, genreList, t])

  return {
    base,
    filters,
    marks,
    /** the grid stands in for the shelves */
    grid: filters.sort !== null || filters.hideSeen || marks.length > 0,
    /** see useCanDiscover */
    can,
    bar,
    dock,
    set,
    remove,
    reset,
  }
}
export type FilterState = ReturnType<typeof useFilters>

export function ratingLabel(f: Pick<Filters, 'ratingMin' | 'ratingMax'>, t: ReturnType<typeof useI18n>['t']) {
  const num = (n: number) => n.toLocaleString(locale())
  if (f.ratingMin && f.ratingMax) return t('stoebern.ratingSpan', { a: num(f.ratingMin), b: num(f.ratingMax) })
  return f.ratingMax ? t('stoebern.ratingTo', { n: num(f.ratingMax) }) : t('stoebern.ratingFrom', { n: num(f.ratingMin ?? 0) })
}
export const votesLabel = (n: number, t: ReturnType<typeof useI18n>['t']) => t('stoebern.votesMark', { n: n.toLocaleString(locale()) })

export function yearLabel(f: Pick<Filters, 'yearFrom' | 'yearTo'>, t: ReturnType<typeof useI18n>['t']) {
  if (f.yearFrom && f.yearTo) {
    if (f.yearFrom === f.yearTo) return String(f.yearFrom)
    if (f.yearFrom % 10 === 0 && f.yearTo === f.yearFrom + 9) return t('stoebern.decade', { n: f.yearFrom })
    return t('stoebern.yearSpan', { a: f.yearFrom, b: f.yearTo })
  }
  return f.yearFrom ? t('stoebern.yearFrom', { n: f.yearFrom }) : t('stoebern.yearTo', { n: f.yearTo ?? YEAR_MAX })
}

/** Finished films and series with at least one finished episode. */
function useSeenIds(type: MediaType, enabled: boolean) {
  const { data } = useHistory()
  return useMemo(() => {
    if (!enabled || !data) return null
    return new Set(data.filter((h) => h.item.type === type && h.finished).map((h) => h.item.id))
  }, [data, type, enabled])
}

export function useResults(type: MediaType, f: Filters, enabled = true) {
  const q = useInfiniteQuery<Batch>({
    queryKey: resultKey(type, f),
    queryFn: ({ pageParam }) => fetchPage(type, f, pageParam as number),
    initialPageParam: 1,
    getNextPageParam: nextPage,
    // the old covers stay until the new selection is there: no empty flash between two filters
    placeholderData: (prev, last) => (last?.queryKey[1] === type ? prev : undefined),
    // long enough that Back finds every loaded page again and lands on the same row
    staleTime: 30 * 60_000,
    // offline the fetch fails at once and shows the error with retry, instead of a silently paused query
    networkMode: 'always',
    enabled,
  })
  const seen = useSeenIds(type, f.hideSeen)
  const { items, hidden } = useMemo(() => {
    // TMDB pages can overlap when popularity shifts between requests
    const had = new Set<number>()
    let gone = 0
    const list = (q.data?.pages.flatMap((p) => p.results) ?? []).filter((i) => {
      if (had.has(i.id)) return false
      had.add(i.id)
      if (!seen?.has(i.id)) return true
      gone += 1
      return false
    })
    return { items: list, hidden: gone }
  }, [q.data, seen])
  return { q, items, hidden, pages: q.data?.pages.length ?? 0 }
}

/** How many titles the selection finds (null: no filter set, or a server that does not count). */
export function useHits(type: MediaType, f: FilterState) {
  const { q } = useResults(type, f.filters, f.grid)
  return { n: f.grid ? (q.data?.pages[0]?.total_results ?? null) : null, busy: q.isPlaceholderData }
}

/** For an empty grid: how much each filter alone holds back, the most generous first. */
export function useTooTight(type: MediaType, f: Filters, marks: Mark[], hidden: number, enabled: boolean) {
  const { t } = useI18n()
  const tries = enabled ? marks : []
  const qs = useQueries({
    queries: tries.map((m) => {
      const g = release(f, m.id)
      return { queryKey: ['browse-tight', type, writeFilters({ ...g, hideSeen: false })], queryFn: () => fetchPage(type, g, 1), staleTime: 30 * 60_000 }
    }),
  })
  const found = tries
    .map((m, n) => {
      const d = qs[n]?.data
      const pages = d?.total_pages ?? 0
      const exact = d?.total_results
      return { ...m, count: exact ?? (pages > 1 ? (pages - 1) * 20 : (d?.results.length ?? 0)), about: exact === undefined && pages > 1 }
    })
    .filter((m) => m.count > 0)
    .sort((a, b) => b.count - a.count)
  if (enabled && f.hideSeen && hidden > 0) found.unshift({ id: 'seen', label: t(type === 'movie' ? 'stoebern.hideSeen' : 'stoebern.hideStarted'), count: hidden, about: false })
  return { found, pending: qs.some((x) => x.isPending) }
}
