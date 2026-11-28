import { useInfiniteQuery, useQueries, useQuery } from '@tanstack/react-query'
import { useEffect, useRef, type KeyboardEvent } from 'react'
import { Link, useSearchParams } from 'react-router'
import Icon from '../components/Icon'
import PosterCard, { WideImg } from '../components/PosterCard'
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

const TABS: Record<MediaType, { id: ListKind; label: Key; hint: Key }[]> = {
  movie: [
    { id: 'popular', label: 'browse.popular', hint: 'browse.popularHint' },
    { id: 'top_rated', label: 'browse.top', hint: 'browse.topHint' },
    { id: 'trending', label: 'browse.trending', hint: 'browse.trendingHint' },
    { id: 'now_playing', label: 'browse.nowPlaying', hint: 'browse.nowPlayingHint' },
  ],
  tv: [
    { id: 'popular', label: 'browse.popular', hint: 'browse.popularHint' },
    { id: 'top_rated', label: 'browse.top', hint: 'browse.topHint' },
    { id: 'trending', label: 'browse.trending', hint: 'browse.trendingHint' },
    { id: 'on_the_air', label: 'browse.onAir', hint: 'browse.onAirHint' },
  ],
}

/** Every genre of the type as a tile with a picture of its own; the chosen one keeps a lamp ring. */
function GenreStrip({ type, base, genre }: { type: MediaType; base: string; genre: number | null }) {
  const { t } = useI18n()
  const wrap = useRef<HTMLDivElement>(null)
  const genres = useQuery({ queryKey: ['genres', type], queryFn: () => api.genres(type), staleTime: Infinity })
  const all = genres.data ?? []
  const pages = useQueries({
    queries: all.map((g) => ({
      queryKey: ['browse-genre-img', type, g.id],
      queryFn: () => api.list(type, 'popular', 1, g.id),
      staleTime: 10 * 60_000,
    })),
  })
  const used = new Set<string>()
  const tiles = all.map((g, n) => {
    const hit = pages[n]?.data?.results.find((i) => i.backdrop && !used.has(i.backdrop))
    if (hit?.backdrop) used.add(hit.backdrop)
    return { id: g.id, name: g.name, backdrop: hit?.backdrop ?? null }
  })

  // a genre from the address bar may sit far right in the strip: bring it into view
  const count = all.length
  useEffect(() => {
    if (genre === null || !count) return
    const el = wrap.current?.querySelector<HTMLElement>('.card-tile.is-on')
    const track = el?.closest<HTMLElement>('.row-track')
    if (!el || !track) return
    const a = el.getBoundingClientRect()
    const b = track.getBoundingClientRect()
    if (a.width === 0 || (a.left >= b.left && a.right <= b.right)) return
    track.scrollLeft += a.left - b.left - (b.width - a.width) / 2
  }, [genre, count])

  return (
    <div className="bw-genres" ref={wrap}>
      <Row title={t('home.genres')} look="tiles">
        <article className={`card card-wide card-tile bw-all${genre === null ? ' is-on' : ''}`}>
          <Link
            to={base}
            replace
            preventScrollReset
            className="card-link"
            aria-current={genre === null ? 'true' : undefined}
          >
            <div className="card-poster">
              <span className="tile-name">{t('browse.allGenres')}</span>
            </div>
          </Link>
        </article>
        {tiles.map((g) => {
          const on = g.id === genre
          return (
            <article key={g.id} className={`card card-wide card-tile${on ? ' is-on' : ''}`}>
              <Link
                to={on ? base : `${base}?genre=${g.id}`}
                replace
                preventScrollReset
                className="card-link"
                aria-current={on ? 'true' : undefined}
              >
                <div className="card-poster">
                  {g.backdrop && <WideImg src={g.backdrop} alt="" />}
                  <span className="tile-name">{g.name}</span>
                </div>
              </Link>
            </article>
          )
        })}
      </Row>
    </div>
  )
}

export default function Browse({ type }: { type: MediaType }) {
  const { t } = useI18n()
  const [params, setParams] = useSearchParams()
  const tabs = TABS[type]
  const base = type === 'movie' ? '/filme' : '/serien'
  const heading = t(type === 'movie' ? 'nav.movies' : 'nav.tv')
  useTitle(heading)

  const listParam = params.get('liste')
  const tab = (tabs.find((x) => x.id === listParam) ?? tabs[0])!
  const list = tab.id
  const genreRaw = Number(params.get('genre'))
  const genre = Number.isInteger(genreRaw) && genreRaw > 0 ? genreRaw : null

  const genres = useQuery({ queryKey: ['genres', type], queryFn: () => api.genres(type), staleTime: Infinity })
  const genreName = genre === null ? null : (genres.data?.find((g) => g.id === genre)?.name ?? null)

  const q = useInfiniteQuery({
    queryKey: ['list', type, genre === null ? list : 'genre', genre],
    queryFn: ({ pageParam }) => api.list(type, genre === null ? list : 'popular', pageParam, genre),
    initialPageParam: 1,
    getNextPageParam: (last) => (last.page < Math.min(last.total_pages, 500) ? last.page + 1 : undefined),
  })

  // TMDB pages can overlap when popularity shifts between requests
  const seen = new Set<string>()
  const items = (q.data?.pages.flatMap((p) => p.results) ?? []).filter((i) => {
    const k = `${i.type}-${i.id}`
    if (seen.has(k)) return false
    seen.add(k)
    return true
  })

  // the title on stage: the first of the list with a picture; the last one stays while the next list loads
  const first = items.find((i) => i.backdrop) ?? null
  const kept = useRef<{ type: MediaType; item: Item } | null>(null)
  if (first) kept.current = { type, item: first }
  const spot = first ?? (kept.current?.type === type ? kept.current.item : null)
  const backdrop = spot?.backdrop ?? null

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

  const setTab = (id: ListKind) => setParams(id === 'popular' ? {} : { liste: id }, { replace: true })
  const clearGenre = () => setParams({}, { replace: true })

  const onTabKey = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.key !== 'ArrowRight' && e.key !== 'ArrowLeft') return
    const all = Array.from(e.currentTarget.querySelectorAll<HTMLButtonElement>('[role="tab"]'))
    const at = all.indexOf(document.activeElement as HTMLButtonElement)
    if (at < 0) return
    e.preventDefault()
    const next = all[(at + (e.key === 'ArrowRight' ? 1 : all.length - 1)) % all.length]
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

  const sub = genre === null ? t(tab.hint) : genreName ? t('browse.genreSorted', { genre: genreName }) : ''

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
            {genre === null ? t(tab.label) : heading}
          </p>
          <h1 className="bw-title">{genre === null ? heading : (genreName ?? heading)}</h1>
          <p className="bw-sub">{sub}</p>
          <div className="bw-spot">
            {spot && (
              <>
                <Link to={titlePath(spot)} className="bw-spot-title">
                  {spot.title}
                </Link>
                <StageFacts item={spot} />
                <div className="actions stage-actions">
                  <Link to={playStartPath(spot)} className="btn btn-primary btn-lg">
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
        <div className="bw-tabs" role="tablist" aria-label={t('browse.sort', { heading })} onKeyDown={onTabKey}>
          {tabs.map((x) => (
            <button
              key={x.id}
              type="button"
              role="tab"
              className="bw-tab"
              aria-selected={genre === null && list === x.id}
              onClick={() => setTab(x.id)}
            >
              {t(x.label)}
            </button>
          ))}
        </div>
      </section>

      <div className="shelves bw-shelves" ref={cardTilt}>
        <GenreStrip type={type} base={base} genre={genre} />

        <section className="row bw-results" aria-busy={q.isPending}>
          <div className="row-head bw-head">
            <h2 className="row-title">{genre === null ? t(tab.label) : (genreName ?? heading)}</h2>
            {genre !== null && (
              <button type="button" className="bw-clear" onClick={clearGenre}>
                {t('browse.allGenres')}
                <Icon name="close" size={14} />
              </button>
            )}
          </div>
          {q.isError ? (
            <ErrorState error={q.error} onRetry={() => void q.refetch()} />
          ) : !q.isPending && items.length === 0 ? (
            <EmptyState title={t('browse.emptyTitle')} text={t('browse.emptyText')} />
          ) : (
            <>
              <div className="row-track bw-grid">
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
      </div>
    </div>
  )
}
