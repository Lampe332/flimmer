import { keepPreviousData, useInfiniteQuery, useQuery } from '@tanstack/react-query'
import { useState, type KeyboardEvent } from 'react'
import { useSearchParams } from 'react-router'
import { useI18n } from '../i18n'
import { api, type MediaType, type SearchHit } from '../lib/api'
import { cardTilt } from '../lib/tilt'
import GenreTiles from './GenreTiles'
import Icon from './Icon'
import { TopCard, WideCard, WideSkeletons } from './PosterCard'
import ResultGrid, { CoverShelf, useTrending } from './ResultGrid'
import Row from './Row'
import { ErrorState } from './States'

/* ---- recent searches (kept in this browser only) ---- */
const RECENT_KEY = 'flimmer.recentSearches'
const RECENT_MAX = 8

function readRecent(): string[] {
  try {
    const v = JSON.parse(localStorage.getItem(RECENT_KEY) ?? '[]')
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string').slice(0, RECENT_MAX) : []
  } catch {
    return []
  }
}
function writeRecent(list: string[]) {
  try {
    localStorage.setItem(RECENT_KEY, JSON.stringify(list))
  } catch {
    // private mode: the list just is not kept
  }
}

export function useRecent() {
  const [list, setList] = useState(readRecent)
  const save = (next: string[]) => {
    setList(next)
    writeRecent(next)
  }
  return {
    list,
    remember: (term: string) => {
      const s = term.trim()
      if (s) save([s, ...list.filter((x) => x.toLowerCase() !== s.toLowerCase())].slice(0, RECENT_MAX))
    },
    forget: (term: string) => save(list.filter((x) => x !== term)),
    clear: () => save([]),
  }
}

/* ---- the query: server order kept, minor hits (no poster or hardly any votes) held apart ---- */
export function useSearchHits(q: string) {
  const res = useInfiniteQuery({
    queryKey: ['search', q],
    queryFn: ({ pageParam }) => api.search(q, pageParam),
    initialPageParam: 1,
    getNextPageParam: (last) => (last.page < last.total_pages ? last.page + 1 : undefined),
    enabled: q.length > 0,
    placeholderData: keepPreviousData,
  })
  const seen = new Set<string>()
  const all: SearchHit[] = []
  for (const h of res.data?.pages.flatMap((p) => p.results) ?? []) {
    const k = `${h.type}-${h.id}`
    if (!seen.has(k)) (seen.add(k), all.push(h))
  }
  const corrected = res.data?.pages[0]?.corrected_query ?? null
  const main = all.filter((h) => !h.minor)
  // only minor hits ("%%%&&&") count as nothing found; they are offered below the empty state
  const none = q.length > 0 && !res.isPending && !res.isPlaceholderData && main.length === 0
  // tab counts come from the first page only, so loading more pages never changes them
  const first = res.data?.pages[0]
  const counted = (first?.results ?? []).filter((h) => !h.minor)
  const more = (first?.total_pages ?? 0) > 1
  return { res, main, minor: all.filter((h) => h.minor), corrected, none, counted, more }
}

/** Movies and shows apart: `?typ=movie|tv` next to `?q=`, so a link keeps the choice. */
export function useTypeFilter<T extends { type: MediaType }>(items: T[], counted: { type: MediaType }[] = items, more = false) {
  const [params, setParams] = useSearchParams()
  const raw = params.get('typ')
  const typ: MediaType | null = raw === 'movie' || raw === 'tv' ? raw : null
  const counts = { all: counted.length, movie: counted.filter((i) => i.type === 'movie').length, tv: counted.filter((i) => i.type === 'tv').length }
  const set = (x: MediaType | null) => {
    const next = new URLSearchParams(params)
    if (x) next.set('typ', x)
    else next.delete('typ')
    setParams(next, { replace: true })
  }
  const pick = <U extends { type: MediaType }>(list: U[]) => (typ ? list.filter((i) => i.type === typ) : list)
  return { typ, counts, more, set, pick, shown: pick(items) }
}

export function TypeFilter({ f }: { f: ReturnType<typeof useTypeFilter> }) {
  const { t } = useI18n()
  const opts: { id: MediaType | null; label: string; n: number }[] = [
    { id: null, label: t('search.all'), n: f.counts.all },
    { id: 'movie', label: t('nav.movies'), n: f.counts.movie },
    { id: 'tv', label: t('nav.tv'), n: f.counts.tv },
  ]
  const onKey = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.key !== 'ArrowRight' && e.key !== 'ArrowLeft') return
    const all = Array.from(e.currentTarget.querySelectorAll<HTMLButtonElement>('[role="tab"]'))
    const at = all.indexOf(document.activeElement as HTMLButtonElement)
    if (at < 0) return
    e.preventDefault()
    const next = all[(at + (e.key === 'ArrowRight' ? 1 : all.length - 1)) % all.length]
    next?.focus()
    next?.click()
  }
  return (
    <div className="bw-tabs pg-filter" role="tablist" aria-label={t('nav.search')} onKeyDown={onKey}>
      {opts.map((o) => (
        <button key={o.id ?? 'all'} type="button" role="tab" className="bw-tab" aria-selected={f.typ === o.id} onClick={() => f.set(o.id)}>
          {o.label}
          <span className="pg-count">
            {o.n}
            {f.more && o.n > 0 ? '+' : ''}
          </span>
        </button>
      ))}
    </div>
  )
}

/** Ranked hits: the best few as large landscape covers, then posters, the minor ones behind a button. */
export function SearchResults({ hits, q, onPick }: { hits: ReturnType<typeof useSearchHits>; q: string; onPick: (term: string) => void }) {
  const { t } = useI18n()
  const { res, main, minor, corrected } = hits
  const f = useTypeFilter(main, hits.counted, hits.more)
  const few = !res.isPending && !res.hasNextPage && main.length > 0 && main.length <= 4
  const [open, setOpen] = useState<string | null>(null)
  const showMinor = open === q
  const minorShown = f.pick(minor)
  const lead = f.shown.slice(0, 4).filter((i) => i.backdrop)
  const rest = f.shown.filter((i) => !lead.includes(i))
  if (res.error) return <ErrorState error={res.error} onRetry={() => void res.refetch()} />
  return (
    <div className="srch-results">
      {corrected && (
        <p className="srch-fix" role="status">
          <Icon name="info" size={16} />
          <span>
            {t('search.fixed')} <b>{corrected}</b>
            <span className="srch-fix-from">{t('search.fixedFrom', { q })}</span>
          </span>
          <button type="button" className="srch-fix-take" onClick={() => onPick(corrected)}>
            {t('search.fixedTake', { q: corrected })}
          </button>
        </p>
      )}
      {(main.length > 0 || res.isPending) && (
        <div className="srch-bar">
          {main.length > 0 && <TypeFilter f={f} />}
          {main.length > 0 && <span className="srch-sum">{t('search.order')}</span>}
        </div>
      )}
      <div className="srch-main">
        {/* while loading, the lead covers' place is held, so the grid below does not move down */}
        {(lead.length > 0 || res.isPending) && (
          <div className={`shelves srch-lead${few ? ' is-few' : ''}${lead.length ? '' : ' is-loading'}`} ref={cardTilt}>
            <section className="row" aria-label={t('search.best')} aria-busy={res.isPending || undefined}>
              <div className="row-track srch-lead-grid">
                {lead.length > 0 ? lead.map((item) => <WideCard key={`${item.type}-${item.id}`} item={item} />) : <WideSkeletons count={4} />}
              </div>
            </section>
          </div>
        )}
        {(rest.length > 0 || res.isPending || res.hasNextPage) && (
          <ResultGrid
            items={rest}
            loading={res.isPending}
            hasMore={!!res.hasNextPage}
            loadingMore={res.isFetchingNextPage}
            onMore={() => {
              if (res.hasNextPage && !res.isFetchingNextPage) void res.fetchNextPage()
            }}
            showType
          />
        )}
        {!res.isPending && f.shown.length === 0 && main.length > 0 && <p className="srch-empty-type">{t('search.noneType')}</p>}
        {few && main[0] && <FewHits top={main[0]} />}
      </div>
      {minorShown.length > 0 && !showMinor && (
        <div className="srch-more">
          <button type="button" className="btn btn-glass srch-more-btn" onClick={() => setOpen(q)}>
            {t('search.moreHits', { n: minorShown.length })}
            <Icon name="down" size={16} />
          </button>
          <span className="srch-more-note">{t('search.minorNote')}</span>
        </div>
      )}
      {showMinor && minorShown.length > 0 && (
        <div className="srch-minor">
          <CoverShelf title={t('search.minorTitle')} items={minorShown} showType />
        </div>
      )}
    </div>
  )
}

/** The day's top ten as on the start page (same cache as the start page's shelf). */
function TopShelf({ type, title }: { type: MediaType; title: string }) {
  const q = useQuery({
    queryKey: ['home-list', type, 'trending', null],
    queryFn: () => api.list(type, 'trending', 1, null),
    staleTime: 10 * 60_000,
  })
  const items = (q.data?.results ?? []).filter((i) => i.backdrop).slice(0, 10)
  if (items.length === 0) return null
  return (
    <Row title={title} look="top">
      {items.map((item, n) => (
        <TopCard key={`${item.type}-${item.id}`} item={item} rank={n + 1} />
      ))}
    </Row>
  )
}

/** Before the first key: quick picks, then the start page's top tens and genres. */
export function SearchIdle({ onPick, recent }: { onPick: (term: string) => void; recent?: ReturnType<typeof useRecent> }) {
  const { t } = useI18n()
  const trending = useTrending()
  return (
    <div className="srch-idle">
      <div className="srch-picks">
        {recent && recent.list.length > 0 && (
          <div className="srch-chips">
            <span className="srch-chips-label">
              <Icon name="clock" size={15} />
              {t('m.recent')}
            </span>
            {recent.list.map((term) => (
              <span key={term} className="srch-chip srch-chip-recent">
                <button type="button" onClick={() => onPick(term)}>
                  {term}
                </button>
                <button type="button" className="srch-chip-x" onClick={() => recent.forget(term)} aria-label={t('m.forget', { q: term })}>
                  <Icon name="close" size={12} />
                </button>
              </span>
            ))}
          </div>
        )}
        {trending.length > 0 && (
          <div className="srch-chips">
            <span className="srch-chips-label">
              <Icon name="bolt" size={15} />
              {t('search.try')}
            </span>
            {trending.slice(0, 7).map((i) => (
              <button key={`${i.type}-${i.id}`} type="button" className="srch-chip" onClick={() => onPick(i.title)}>
                {i.title}
              </button>
            ))}
          </div>
        )}
      </div>
      <div className="shelves" ref={cardTilt}>
        <TopShelf type="movie" title={t('home.topMoviesToday')} />
        <TopShelf type="tv" title={t('home.topTvToday')} />
        <GenreTiles type="movie" />
      </div>
    </div>
  )
}

/** Only a few hits: fill the page with works like the best one and what is trending. */
function FewHits({ top }: { top: SearchHit }) {
  const { t } = useI18n()
  const trending = useTrending()
  const like = useQuery({ queryKey: ['title', top.type, top.id], queryFn: () => api.title(top.type, top.id), staleTime: 300_000 })
  const recs = (like.data?.recommendations ?? []).slice(0, 18)
  return (
    <div className="srch-few">
      {recs.length > 0 && <CoverShelf title={t('search.like', { title: top.title })} items={recs} showType />}
      {trending.length > 0 && <CoverShelf title={t('search.trending')} items={trending.slice(0, 12)} showType />}
    </div>
  )
}

/** Nothing found: say so plainly, offer a way out and something to watch. */
export function NoHits({ q, onClear, minor = [] }: { q: string; onClear: () => void; minor?: SearchHit[] }) {
  const { t } = useI18n()
  const trending = useTrending()
  return (
    <div className="srch-none-wrap">
      <div className="srch-none">
        <span className="srch-none-mark" aria-hidden="true">
          <Icon name="search" size={28} />
        </span>
        <h2>{t('search.noneTitle')}</h2>
        <p>{t('search.noneText', { q })}</p>
        <ul className="srch-none-tips">
          <li>{t('search.tipShort')}</li>
          <li>{t('search.tipOriginal')}</li>
        </ul>
        <button type="button" className="btn btn-glass" onClick={onClear}>
          <Icon name="close" size={16} />
          {t('search.again')}
        </button>
      </div>
      {minor.length > 0 && <CoverShelf title={t('search.minorTitle')} items={minor} showType />}
      {trending.length > 0 && <CoverShelf title={t('search.trending')} items={trending.slice(0, 12)} showType />}
    </div>
  )
}
