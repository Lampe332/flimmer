import { useEffect } from 'react'
import { useNavigationType } from 'react-router'
import { basePath, useFilters, useGenreList, useResults, useTooTight, writeFilters, type FilterState } from '../components/filters/useFilters'
import { useFocusReturn } from '../components/PosterCard'
import { ErrorState } from '../components/States'
import { useI18n, type Key } from '../i18n'
import type { MediaType } from '../lib/api'
import { locale } from '../lib/format'
import { useTitle } from '../lib/title'
import { FilterChips, filtersFor, GridEnd } from './browse-filters'
import { Cover, CoverSkeletons, ListShelf, uid, useShares, type Src } from './home-cards'
import GenreGrid from './home-genres'
import { know, PressArea } from './home-press'
import { EmptyState, PageTitle, PullToRefresh, Segments } from './ui'
import './start.css'

type Plan = { src: Src; title?: Key; more: string; top?: boolean }
const genre = (id: number, sort?: 'new' | 'top'): Plan => ({
  src: { list: 'popular', genre: id, sort },
  title: sort === 'new' ? 'browse.newIn' : sort === 'top' ? 'browse.bestIn' : undefined,
  more: `?genre=${id}${sort ? `&sort=${sort}` : ''}`,
})
const PLAN: Record<MediaType, Plan[]> = {
  movie: [
    { src: { list: 'trending' }, title: 'home.topMoviesToday', more: '?sort=trend', top: true },
    { src: { list: 'popular' }, title: 'home.popularMovies', more: '?sort=popular' },
    { src: { list: 'now_playing' }, title: 'home.inCinemas', more: '?sort=new' },
    { src: { list: 'top_rated' }, title: 'home.topMovies', more: '?sort=top' },
    genre(28),
    genre(16, 'new'),
    genre(18, 'top'),
    genre(35),
    genre(878, 'top'),
    genre(27, 'new'),
    genre(10749),
  ],
  tv: [
    { src: { list: 'trending' }, title: 'home.topTvToday', more: '?sort=trend', top: true },
    { src: { list: 'popular' }, title: 'home.popularTv', more: '?sort=popular' },
    { src: { list: 'on_the_air' }, title: 'home.onAir', more: '?sort=new' },
    { src: { list: 'top_rated' }, title: 'home.topTv', more: '?sort=top' },
    genre(10759),
    genre(16, 'new'),
    genre(18, 'top'),
    genre(35),
    genre(80, 'top'),
    genre(10765, 'new'),
    genre(9648),
  ],
}

export default function PhoneBrowse({ type }: { type: MediaType }) {
  const { t } = useI18n()
  const state = useFilters(type)
  const how = useNavigationType()
  useTitle(t(type === 'movie' ? 'nav.movies' : 'nav.tv'))
  useFocusReturn()
  // the switch replaces the page: its other half starts at the top, not at the old depth
  useEffect(() => {
    if (how === 'REPLACE') window.scrollTo(0, 0)
    // only on arrival
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])
  const to = (m: MediaType) => basePath(m) + writeFilters(m === type ? state.filters : filtersFor(m, state.filters))

  return (
    <PullToRefresh keys={state.grid ? [['browse', type], ['list', type]] : [['home-list', type]]}>
      <PressArea className="pst-page pst-browse">
        <PageTitle title={t('hstart.discover')} />
        <div className="pst-pad">
          <Segments
            label={t('hstart.kind')}
            value={type}
            options={[
              { id: 'movie', label: t('nav.movies'), to: to('movie') },
              { id: 'tv', label: t('nav.tv'), to: to('tv') },
            ]}
          />
        </div>
        <div className="pst-under">
          <FilterChips type={type} state={state} />
          {state.grid ? <Results type={type} state={state} /> : <Shelves type={type} />}
        </div>
      </PressArea>
    </PullToRefresh>
  )
}

function Shelves({ type }: { type: MediaType }) {
  const { t } = useI18n()
  const names = useGenreList(type).data
  return (
    <div className="pst-shelves">
      <GenreGrid type={type} />
      {PLAN[type].map((p) => {
        const name = names?.find((g) => g.id === p.src.genre)?.name ?? ''
        const title = p.title ? t(p.title, { genre: name }) : name
        return <ListShelf key={p.more} type={type} src={p.src} title={title} more={basePath(type) + p.more} top={p.top} />
      })}
    </div>
  )
}

function Results({ type, state }: { type: MediaType; state: FilterState }) {
  const { t } = useI18n()
  const { filters, marks, remove, reset } = state
  const { q, items, hidden } = useResults(type, filters)
  const shares = useShares()
  const covers = items.filter((i) => i.poster)
  know(covers)
  const total = q.data?.pages[0]?.total_pages ?? 0
  const done = !!q.data && !q.hasNextPage
  const empty = done && covers.length === 0
  const tight = useTooTight(type, filters, marks, hidden, empty)

  if (q.isError && !q.data) return <ErrorState error={q.error} onRetry={() => void q.refetch()} />
  if (empty)
    return (
      <EmptyState icon="search" title={t('stoebern.emptyTitle')} text={tight.pending ? t('stoebern.emptyCheck') : t(tight.found.length ? 'stoebern.emptyMany' : 'stoebern.emptyAll')}>
        <div className="pst-release">
          {tight.found.slice(0, 3).map((m) => (
            <button key={m.id} type="button" className="p-btn is-quiet" onClick={() => remove(m.id)}>
              {t('stoebern.release', { name: m.label })}
            </button>
          ))}
          <button type="button" className="p-btn" onClick={reset}>
            {t('stoebern.reset')}
          </button>
        </div>
      </EmptyState>
    )
  const n = done ? covers.length : (total - 1) * 20
  return (
    <section className="pst-results" data-more={!q.data || q.hasNextPage || undefined} aria-busy={q.isPlaceholderData}>
      <div className="pst-count">
        <p role="status">{q.data ? t(done ? 'stoebern.hits' : 'stoebern.hitsOver', { n: n.toLocaleString(locale()) }) : t('common.loading')}</p>
        <button type="button" onClick={reset}>
          {t('hstart.reset')}
        </button>
      </div>
      <div className={`pst-grid${q.isPlaceholderData ? ' is-old' : ''}`}>
        {q.data ? covers.map((i) => <Cover key={uid(i)} item={i} share={shares.get(uid(i))} />) : <CoverSkeletons count={12} />}
        {q.hasNextPage && !q.isFetchNextPageError && <CoverSkeletons count={12} from={covers.length} />}
      </div>
      {q.isFetchNextPageError ? (
        <div className="pst-again">
          <p>{t('hstart.moreFailed')}</p>
          <button type="button" className="p-btn is-quiet" onClick={() => void q.fetchNextPage()}>
            {t('hstart.retry')}
          </button>
        </div>
      ) : (
        <GridEnd key={q.data?.pages.length ?? 0} active={q.hasNextPage && !q.isFetchingNextPage && !q.isPlaceholderData} onNear={() => void q.fetchNextPage()} />
      )}
    </section>
  )
}
