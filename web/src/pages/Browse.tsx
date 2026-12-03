import { useInfiniteQuery, useQuery, useQueryClient } from '@tanstack/react-query'
import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type KeyboardEvent } from 'react'
import { Link, useLocation, useNavigate, useSearchParams } from 'react-router'
import BrowseShelves from '../components/BrowseShelves'
import { GenreTile, genreTint, useGenrePictures } from '../components/GenreTiles'
import Icon from '../components/Icon'
import PosterCard, { useFocusReturn } from '../components/PosterCard'
import Row from '../components/Row'
import SaveButton from '../components/SaveButton'
import { StageFacts, StageImg } from '../components/Stage'
import { CardSkeletons, EmptyState, ErrorState } from '../components/States'
import { useI18n, type Key } from '../i18n'
import { bindAmbient, imageColor, setAmbient } from '../lib/ambient'
import { api, playStartPath, titlePath, type Item, type ListKind, type MediaType } from '../lib/api'
import { cardTilt } from '../lib/tilt'
import { useTitle } from '../lib/title'
import '../browse.css'

type Sort = 'popular' | 'top' | 'new' | 'trend'
type Batch = { page: number; total_pages: number; results: Item[] }
const nextPage = (last: Batch) => (last.page < Math.min(last.total_pages, 500) ? last.page + 1 : undefined)

const SORTS: { id: Sort; label: Key }[] = [
  { id: 'popular', label: 'browse.popular' },
  { id: 'top', label: 'browse.top' },
  { id: 'new', label: 'browse.newest' },
  { id: 'trend', label: 'browse.trending' },
]
/** Without a genre every order is a list of its own on the server. */
const LIST: Record<MediaType, Record<Sort, { list: ListKind; hint: Key }>> = {
  movie: {
    popular: { list: 'popular', hint: 'browse.popularHint' },
    top: { list: 'top_rated', hint: 'browse.topHint' },
    new: { list: 'now_playing', hint: 'browse.nowPlayingHint' },
    trend: { list: 'trending', hint: 'browse.trendingHint' },
  },
  tv: {
    popular: { list: 'popular', hint: 'browse.popularHint' },
    top: { list: 'top_rated', hint: 'browse.topHint' },
    new: { list: 'on_the_air', hint: 'browse.onAirHint' },
    trend: { list: 'trending', hint: 'browse.trendingHint' },
  },
}
/** Old addresses (?liste=…) from Home and bookmarks. */
const OLD: Record<string, Sort> = { top_rated: 'top', now_playing: 'new', on_the_air: 'new', trending: 'trend' }

function readState(params: URLSearchParams, type: MediaType) {
  const raw = params.get('sort') ?? OLD[params.get('liste') ?? ''] ?? 'popular'
  const genres = (params.get('genre') ?? '')
    .split(',')
    .map(Number)
    .filter((n, i, a) => Number.isInteger(n) && n > 0 && a.indexOf(n) === i)
  let sort = (SORTS.some((s) => s.id === raw) ? raw : 'popular') as Sort
  // trending knows no genre on TMDB
  if (sort === 'trend' && genres.length) sort = 'popular'
  // no genre and no order chosen: the page shows its overview of shelves instead of the grid
  const explicit = params.has('sort') || params.has('liste')
  return { genres, sort, explicit, grid: genres.length > 0 || explicit, base: type === 'movie' ? '/filme' : '/serien' }
}

export default function Browse({ type }: { type: MediaType }) {
  const { t } = useI18n()
  const [params] = useSearchParams()
  const navigate = useNavigate()
  const location = useLocation()
  const { genres: picked, sort, explicit, grid, base } = readState(params, type)
  const heading = t(type === 'movie' ? 'nav.movies' : 'nav.tv')
  useTitle(heading)
  useFocusReturn()

  const href = (genres: number[], s: Sort, ex = explicit) => {
    const p = new URLSearchParams()
    if (genres.length) p.set('genre', genres.join(','))
    if (s !== 'popular' || (ex && !genres.length)) p.set('sort', s)
    const qs = p.toString().replace(/%2C/g, ',')
    return qs ? `${base}?${qs}` : base
  }
  // Quick clicks come before the page has drawn the last one: they build on the filter already asked for, not the one shown.
  const asked = useRef<{ search: string; genres: number[] } | null>(null)
  if (asked.current && asked.current.search === location.search) asked.current = null
  const now = () => asked.current?.genres ?? picked
  const toggle = (id: number, from = picked) => (from.includes(id) ? from.filter((x) => x !== id) : [...from, id])
  const [trendWhy, setTrendWhy] = useState(false)
  useEffect(() => setTrendWhy(false), [location.search])

  // a filter is a history entry (so Back undoes it) but not a new page: the window stays where it was
  const hold = useRef<{ y: number; reveal: boolean } | null>(null)
  const results = useRef<HTMLElement>(null)
  const keep = (reveal = false) => {
    hold.current = { y: window.scrollY, reveal }
  }
  const go = (genres: number[], s: Sort, ex = explicit) => {
    keep()
    const to = href(genres, s, ex)
    asked.current = { search: to.slice(base.length), genres }
    navigate(to, { preventScrollReset: true })
  }
  useLayoutEffect(() => {
    const h = hold.current
    if (!h) return
    hold.current = null
    window.scrollTo(0, h.y)
    const el = results.current
    if (!h.reveal || !el) return
    const top = el.getBoundingClientRect().top
    if (top < window.innerHeight * 0.6) return
    const head = parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--header-h')) || 68
    window.scrollTo({ top: window.scrollY + top - head - 8, behavior: 'smooth' })
  }, [location.key])

  const genreList = useQuery({ queryKey: ['genres', type], queryFn: () => api.genres(type), staleTime: Infinity })
  const all = genreList.data ?? []
  // on a phone the chips are one scrolling strip: a chosen genre out of sight is brought into it
  const chips = useRef<HTMLDivElement>(null)
  useEffect(() => {
    // measured in the next frame, after the browser's own layout: a read right after the commit forces a layout of
    // the whole fresh page
    const frame = requestAnimationFrame(() => {
      const strip = chips.current
      const on = strip?.querySelector<HTMLElement>('.bw-chip[aria-pressed="true"]')
      if (!strip || !on || strip.scrollWidth <= strip.clientWidth) return
      const left = on.offsetLeft - strip.offsetLeft
      if (left >= strip.scrollLeft && left + on.offsetWidth <= strip.scrollLeft + strip.clientWidth) return
      strip.scrollLeft = left - 16
    })
    return () => cancelAnimationFrame(frame)
  }, [location.key, all.length])
  const names = picked.flatMap((id) => all.find((g) => g.id === id)?.name ?? [])

  // the stage belongs to the page, not to the filter: the most popular title stays on it
  // it is the first page of the plain "popular" list, so both share one request
  const qc = useQueryClient()
  const hero = useQuery({
    queryKey: ['browse-hero', type],
    queryFn: async (): Promise<Batch> => {
      const d = await qc.ensureInfiniteQueryData({
        queryKey: ['list', type, 'popular', null],
        queryFn: ({ pageParam }: { pageParam: number }): Promise<Batch> => api.list(type, 'popular', pageParam, null),
        initialPageParam: 1,
        getNextPageParam: nextPage,
        networkMode: 'always',
      })
      return d.pages[0] as Batch
    },
    staleTime: 10 * 60_000,
    networkMode: 'always',
  })
  const spot = hero.data?.results.find((i) => i.backdrop) ?? null
  const backdrop = spot?.backdrop ?? null

  const plain = LIST[type][sort]
  const q = useInfiniteQuery<Batch>({
    queryKey: picked.length ? ['browse-genres', type, picked.join(','), sort] : ['list', type, plain.list, null],
    queryFn: ({ pageParam }) =>
      picked.length
        ? api.list(type, 'popular', pageParam as number, picked, sort === 'trend' ? 'popular' : sort)
        : api.list(type, plain.list, pageParam as number, null),
    initialPageParam: 1,
    getNextPageParam: nextPage,
    // the old covers stay until the new selection is there: no empty flash between two filters
    placeholderData: (prev) => prev,
    // offline the fetch fails at once and shows the error with retry, instead of a silently paused query
    networkMode: 'always',
    enabled: grid,
  })

  // TMDB pages can overlap when popularity shifts between requests
  const seen = new Set<string>()
  const items = (q.data?.pages.flatMap((p) => p.results) ?? []).filter((i) => {
    const k = `${i.type}-${i.id}`
    if (seen.has(k)) return false
    seen.add(k)
    return true
  })

  // the mood light of the page takes the colour of the stage picture (lib/ambient)
  useEffect(() => {
    if (!backdrop) return
    let on = true
    void imageColor(backdrop).then((c) => {
      if (on) setAmbient('hero', c)
    })
    return () => {
      on = false
    }
  }, [backdrop])
  useEffect(() => () => setAmbient('hero', null), [])

  // tiles: the tile for all genres shows the four most popular titles after the one on stage, the genres
  // one picture each that is neither on stage nor in that square
  const quad = (hero.data?.results ?? []).filter((i) => i.backdrop).slice(1, 5).map((i) => i.backdrop)
  // a genre tile asks for its picture when it comes into view, not all genres at once on opening
  const [reached, setReached] = useState(0)
  const pics = useGenrePictures(
    type,
    all.slice(0, reached).map((g) => g.id),
    true,
    [backdrop, ...quad],
  )

  // a genre from the address bar may sit far right in the strip: bring the first chosen tile into view
  const strip = useRef<HTMLDivElement>(null)
  const firstPicked = picked[0] ?? null
  const count = all.length
  useEffect(() => {
    if (firstPicked === null || !count) return
    const el = strip.current?.querySelector<HTMLElement>('.gt-tile.is-on')
    const track = el?.closest<HTMLElement>('.row-track')
    if (!el || !track) return
    const a = el.getBoundingClientRect()
    const b = track.getBoundingClientRect()
    if (a.width === 0 || (a.left >= b.left && a.right <= b.right)) return
    track.scrollLeft += a.left - b.left - (b.width - a.width) / 2
  }, [firstPicked, count])

  useEffect(() => {
    const tiles = Array.from(strip.current?.querySelectorAll('.gt-tile') ?? [])
    if (!tiles.length) return
    const io = new IntersectionObserver(
      (entries) => {
        const far = Math.max(0, ...entries.filter((e) => e.isIntersecting).map((e) => tiles.indexOf(e.target)))
        if (far) setReached((r) => Math.max(r, far + 1))
      },
      { rootMargin: '200px 0px' },
    )
    tiles.forEach((el) => io.observe(el))
    return () => io.disconnect()
  }, [count])

  const onSortKey = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.key !== 'ArrowRight' && e.key !== 'ArrowLeft') return
    const tabs = Array.from(e.currentTarget.querySelectorAll<HTMLButtonElement>('[role="tab"]:not(:disabled)'))
    const at = tabs.indexOf(document.activeElement as HTMLButtonElement)
    if (at < 0) return
    e.preventDefault()
    const next = tabs[(at + (e.key === 'ArrowRight' ? 1 : tabs.length - 1)) % tabs.length]
    next?.focus()
    next?.click()
  }

  // load the next page shortly before the end of the grid comes into view
  const sentinel = useRef<HTMLDivElement>(null)
  const more = useRef(() => {})
  more.current = () => {
    if (q.hasNextPage && !q.isFetchingNextPage) void q.fetchNextPage()
  }
  const hasMore = q.hasNextPage
  useEffect(() => {
    const el = sentinel.current
    if (!el || !hasMore) return
    const io = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting)) more.current()
      },
      { rootMargin: '600px 0px' },
    )
    io.observe(el)
    return () => io.disconnect()
  }, [hasMore, items.length])

  const sortLabel = t(SORTS.find((s) => s.id === sort)!.label)
  const resultTitle = !grid ? t('browse.explore') : names.length ? names.join(' + ') : sortLabel
  const resultSub = !grid
    ? t('browse.exploreHint')
    : !picked.length
    ? t(plain.hint)
    : picked.length > 1
      ? t('browse.everyGenre', { sort: sortLabel })
      : t('browse.oneGenre', { sort: sortLabel })

  return (
    <div className="home browse">
      <div className="home-ambient" aria-hidden="true" ref={bindAmbient}>
        <i />
        <i />
      </div>

      <section className="bw-hero">
        <div className="bw-stage" aria-hidden="true">
          {backdrop && <StageImg key={backdrop} src={backdrop} className="bw-img" eager />}
          <div className="bw-shade" />
        </div>
        <div className="bw-body">
          <p className="bw-kicker">
            <Icon name={type === 'movie' ? 'film' : 'tv'} size={15} />
            {t('browse.popular')}
          </p>
          <h1 className="bw-title">{heading}</h1>
          <p className="bw-sub">{t('browse.popularHint')}</p>
          <div className="bw-spot">
            {spot && (
              <>
                <Link to={titlePath(spot)} className="bw-spot-title">
                  {spot.title}
                </Link>
                <StageFacts item={spot} />
                <div className="actions stage-actions">
                  <Link to={playStartPath(spot)} className="btn btn-primary btn-lg btn-play">
                    <Icon name="play" size={20} />
                    {t('common.play')}
                  </Link>
                  <Link to={titlePath(spot)} className="btn btn-glass btn-lg">
                    <Icon name="info" size={20} />
                    {t('common.details')}
                  </Link>
                  <SaveButton item={spot} variant="round" />
                </div>
              </>
            )}
          </div>
        </div>
      </section>

      <div className="shelves bw-shelves" ref={cardTilt}>
        {/* the strip keeps its place while the genres load, so the results below do not jump */}
        <div className={`bw-genres${all.length > 0 ? '' : ' is-wait'}`} ref={strip}>
          {all.length > 0 && (
            <Row title={t('home.genres')} look="tiles">
              <GenreTile
                to={href([], sort)}
                name={t('browse.allGenres')}
                tint="var(--gt-warm, 255 184 62)"
                quad={quad}
                sub={t('browse.genreCount', { n: all.length })}
                on={picked.length === 0}
                onClick={() => keep(true)}
              />
              {all.map((g, n) => (
                <GenreTile
                  key={g.id}
                  to={href(toggle(g.id), sort)}
                  name={g.name}
                  tint={genreTint(g.id)}
                  hit={pics[n]}
                  on={picked.includes(g.id)}
                  onClick={() => keep(true)}
                />
              ))}
            </Row>
          )}
        </div>

        <section className={`row bw-results${grid ? '' : ' is-overview'}`} aria-busy={q.isFetching && !q.isFetchingNextPage} ref={results}>
          <div className="bw-filter">
            <div className="bw-chips" ref={chips} role="group" aria-label={t('browse.genreFilter')}>
              <button
                type="button"
                className="bw-chip bw-chip-all"
                aria-pressed={picked.length === 0}
                onClick={() => go([], sort)}
              >
                {t('browse.allGenres')}
              </button>
              {all.map((g) => {
                const on = picked.includes(g.id)
                return (
                  <button
                    key={g.id}
                    type="button"
                    className="bw-chip"
                    aria-pressed={on}
                    style={{ '--tint': genreTint(g.id) } as CSSProperties}
                    onClick={() => go(toggle(g.id, now()), sort)}
                  >
                    {on ? <Icon name="check" size={14} /> : <i className="bw-dot" aria-hidden="true" />}
                    {g.name}
                  </button>
                )
              })}
            </div>
          </div>

          <div className="row-head bw-head">
            <div className="bw-head-text">
              <h2 className="row-title">{resultTitle}</h2>
              <p className="bw-head-sub" id="bw-head-sub" aria-live="polite">
                {trendWhy ? t('browse.trendLocked') : resultSub}
              </p>
            </div>
            {grid && (
              <button type="button" className="bw-clear" onClick={() => go([], picked.length ? sort : 'popular', false)}>
                {t(picked.length ? 'browse.allGenres' : 'browse.overview')}
                <Icon name="close" size={14} />
              </button>
            )}
            <div className="bw-tabs bw-sorts" role="tablist" aria-label={t('browse.sort', { heading })} onKeyDown={onSortKey}>
              {SORTS.map((s) => (
                <button
                  key={s.id}
                  type="button"
                  role="tab"
                  className="bw-tab"
                  aria-selected={grid && sort === s.id}
                  {...(s.id === 'trend' && picked.length > 0
                    ? { 'aria-disabled': true, title: t('browse.trendLocked'), 'aria-describedby': 'bw-head-sub' }
                    : {})}
                  onClick={() => (s.id === 'trend' && picked.length > 0 ? setTrendWhy(true) : go(picked, s.id, true))}
                >
                  {t(s.label)}
                </button>
              ))}
            </div>
          </div>
          {!grid ? null : q.isError ? (
            <ErrorState error={q.error} onRetry={() => void q.refetch()} />
          ) : !q.isPending && items.length === 0 ? (
            <EmptyState title={t('browse.emptyTitle')} text={t('browse.emptyText')} />
          ) : (
            <>
              <div className={`row-track bw-grid${q.isPlaceholderData ? ' is-stale' : ''}`}>
                {q.isPending ? (
                  <CardSkeletons count={18} />
                ) : (
                  items.map((item) => <PosterCard key={`${item.type}-${item.id}`} item={item} />)
                )}
                {q.isFetchingNextPage && <CardSkeletons count={6} />}
              </div>
              {q.hasNextPage && !q.isPending && (
                <div className="grid-more" ref={sentinel}>
                  <button
                    type="button"
                    className="btn btn-glass"
                    onClick={() => more.current()}
                    disabled={q.isFetchingNextPage}
                  >
                    {q.isFetchingNextPage ? t('grid.loading') : t('grid.more')}
                  </button>
                </div>
              )}
            </>
          )}
        </section>

        {!grid &&
          (hero.isError && !hero.data ? (
            <ErrorState error={hero.error} onRetry={() => void hero.refetch()} />
          ) : (
            <BrowseShelves type={type} base={base} heading={heading} popular={hero.data?.results} spot={spot} />
          ))}
      </div>
    </div>
  )
}
