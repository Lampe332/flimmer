import { keepPreviousData, useInfiniteQuery, useQuery } from '@tanstack/react-query'
import { useEffect, useState, type KeyboardEvent } from 'react'
import { useSearchParams } from 'react-router'
import { useI18n } from '../i18n'
import { api, type MediaType, type SearchConcept, type SearchHit, type SearchPerson } from '../lib/api'
import { cardTilt } from '../lib/tilt'
import GenreTiles from './GenreTiles'
import Icon from './Icon'
import { initials, usePersonOpener } from './PersonPanel'
import { TopCard } from './PosterCard'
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
  // the head and the search page both show the list: a change in one reaches the other
  useEffect(() => {
    const read = () => setList(readRecent())
    window.addEventListener('flimmer:recent', read)
    return () => window.removeEventListener('flimmer:recent', read)
  }, [])
  const save = (next: string[]) => {
    setList(next)
    writeRecent(next)
    window.dispatchEvent(new Event('flimmer:recent'))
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
    // offline: an error with retry instead of a silently paused search
    networkMode: 'always',
  })
  const seen = new Set<string>()
  const all: SearchHit[] = []
  for (const h of res.data?.pages.flatMap((p) => p.results) ?? []) {
    const k = `${h.type}-${h.id}`
    if (!seen.has(k)) (seen.add(k), all.push(h))
  }
  const first = res.data?.pages[0]
  const corrected = first?.corrected_query ?? null
  // genres and themes read out of the words; their works come with page 1 only
  const concepts = first?.concepts ?? []
  const rawConcept = (first?.concept_results ?? []).filter((h) => !h.minor)
  const described = first?.concept_mode === 'description' && rawConcept.length > 0
  const key = (h: SearchHit) => `${h.type}-${h.id}`
  // a work shows once: in the main answer, not again in the side part (page 1 only, so later pages never move the shelf)
  const titleKeys = new Set((first?.results ?? []).map(key))
  const conceptKeys = new Set(rawConcept.map(key))
  const conceptHits = described ? rawConcept : rawConcept.filter((h) => !titleKeys.has(key(h)))
  const main = all.filter((h) => !h.minor && !(described && conceptKeys.has(key(h))))
  // only minor hits ("%%%&&&") count as nothing found; they are offered below the empty state
  const people = first?.people ?? []
  const none = q.length > 0 && !res.isPending && !res.isPlaceholderData && !res.error && main.length === 0 && conceptHits.length === 0 && people.length === 0
  // tab counts come from the first page only, so loading more pages never changes them
  const counted = [...conceptHits, ...(first?.results ?? []).filter((h) => !h.minor && !(described && conceptKeys.has(key(h))))]
  const more = (first?.total_pages ?? 0) > 1
  return { res, main, minor: all.filter((h) => h.minor), corrected, none, counted, more, concepts, conceptHits, described, people }
}

export function PersonPhoto({ p }: { p: SearchPerson }) {
  return <span className="xp-photo">{p.photo ? <img src={p.photo} alt="" loading="lazy" decoding="async" /> : <span aria-hidden="true">{initials(p.name)}</span>}</span>
}

/** People whose name was typed, one strip above the titles; a press opens the person window. */
export function PeopleStrip({ people, onOpen }: { people: SearchPerson[]; onOpen?: () => void }) {
  const { t } = useI18n()
  const open = usePersonOpener()
  if (people.length === 0) return null
  return (
    <section className="xp-people" aria-labelledby="xp-people-title">
      <h2 id="xp-people-title">{t('extra.people')}</h2>
      <ul>
        {people.map((p) => (
          <li key={p.id}>
            <button
              type="button"
              className="xp-person"
              aria-haspopup="dialog"
              onClick={(e) => {
                onOpen?.()
                open(p.id, e.currentTarget)
              }}
            >
              <PersonPhoto p={p} />
              <span>
                <b>{p.name}</b>
                {p.known_for && <small>{p.known_for}</small>}
              </span>
            </button>
          </li>
        ))}
      </ul>
    </section>
  )
}

/** What the search understood: "Genre · Dark Fantasy", "Theme · Shark" (the typed words in the tooltip). */
function ConceptChips({ concepts, described }: { concepts: SearchConcept[]; described: boolean }) {
  const { t } = useI18n()
  const label = described ? t('search.byDescription') : t('search.understood')
  return (
    <div className="srch-concepts">
      <span className="srch-chips-label">
        <Icon name="layers" size={15} />
        {label}
      </span>
      <ul aria-label={label}>
        {concepts.map((c) => (
          <li key={c.id} className={`srch-concept is-${c.kind}`} title={c.matched.length ? t('search.fromWords', { q: c.matched.join(' ') }) : undefined}>
            <small>{c.kind === 'genre' ? t('search.kindGenre') : t('search.kindTheme')}</small>
            {c.name}
          </li>
        ))}
      </ul>
    </div>
  )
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
export function SearchResults({ hits, q, onPick, onPerson }: { hits: ReturnType<typeof useSearchHits>; q: string; onPick: (term: string) => void; onPerson?: () => void }) {
  const { t } = useI18n()
  const { res, main, minor, corrected, concepts, conceptHits, described, people } = hits
  const f = useTypeFilter(main, hits.counted, hits.more)
  const few = !described && !res.isPending && !res.hasNextPage && main.length > 0 && main.length <= 4
  const [open, setOpen] = useState<string | null>(null)
  const showMinor = open === q
  const minorShown = f.pick(minor)
  const conceptShown = f.pick(conceptHits)
  // a description ("dark fantesy", "film über einen hai"): its works are the answer, titles with the words follow
  const primary = described ? conceptShown : f.shown
  const any = main.length > 0 || conceptHits.length > 0
  const names = concepts.map((c) => c.name).join(' · ')
  const fix = any && corrected && !described ? corrected : null
  // a description typed with a slip is not "corrected": the note says what was searched for
  const typo = any && described && concepts.some((c) => (c as SearchConcept & { typo?: boolean }).typo)
  if (res.error) return <ErrorState error={res.error} onRetry={() => void res.refetch()} />
  return (
    <div className="srch-results">
      {/* one fixed line right under the search field on every screen, held while loading: the typo note, what a
          description searched for or the order; nothing below moves when it comes */}
      {(any || res.isPending) && (
        <div className="srch-note" role="status">
          {fix ? (
            <p className="srch-fix">
              <Icon name="info" size={16} />
              <span className="srch-note-text">
                {t('search.fixed')} <b>{fix}</b>
                <span className="srch-fix-from">{t('search.fixedFrom', { q })}</span>
              </span>
              <button type="button" className="srch-fix-take" onClick={() => onPick(fix)}>
                {t('search.fixedTake', { q: fix })}
              </button>
            </p>
          ) : typo ? (
            <p className="srch-fix is-plain">
              <Icon name="info" size={16} />
              <span className="srch-note-text">
                {t('search.searchedFor')} <b>{names}</b>
              </span>
            </p>
          ) : any && concepts.length === 0 ? (
            <span className="srch-sum srch-note-text">{t('search.order')}</span>
          ) : null}
        </div>
      )}
      {(any || res.isPending) && (
        <div className={`srch-bar${concepts.length ? ' has-concepts' : ''}`}>
          {any && <TypeFilter f={f} />}
          {any && concepts.length > 0 && <ConceptChips concepts={concepts} described={described} />}
        </div>
      )}
      <div className="srch-main">
        <PeopleStrip people={people} onOpen={onPerson} />
        {/* every hit is a cover in one grid, the best first; while loading its placeholders hold the place */}
        {(res.isPending || primary.length > 0 || (!described && res.hasNextPage)) && (
          <ResultGrid
            items={primary}
            loading={res.isPending}
            hasMore={!described && !!res.hasNextPage}
            loadingMore={!described && res.isFetchingNextPage}
            onMore={() => {
              if (!described && res.hasNextPage && !res.isFetchingNextPage) void res.fetchNextPage()
            }}
            showType
          />
        )}
        {/* a title fits: the works of the understood genres follow the title hits as a side shelf */}
        {!described && conceptShown.length > 0 && (
          <div className="srch-side">
            <CoverShelf title={names ? t('search.alsoFits', { names }) : t('search.byDescription')} items={conceptShown.slice(0, 10)} showType />
          </div>
        )}
        {described && f.shown.length > 0 && (
          <div className="srch-side">
            <CoverShelf title={t('search.titleHits')} items={f.shown.slice(0, 20)} showType />
          </div>
        )}
        {!res.isPending && f.shown.length === 0 && conceptShown.length === 0 && any && <p className="srch-empty-type">{t('search.noneType')}</p>}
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
      {/* trending waits for the "like" shelf, so that one never lands above it and pushes it away */}
      {!like.isPending && trending.length > 0 && <CoverShelf title={t('search.trending')} items={trending.slice(0, 12)} showType />}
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
