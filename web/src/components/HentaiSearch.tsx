import { IS_ANDROID_APP } from '../lib/platform'
import { memo, useEffect, useMemo, useRef, useState } from 'react'
import { useInfiniteQuery, useQuery, useQueryClient } from '@tanstack/react-query'
import { Link, useLocation } from 'react-router'
import { useI18n } from '../i18n'
import { knownMatches, titleSuggestions } from '../lib/hubSuggestions'
import { hentaiApi, isBlocked, localAniId, mediaTitle, tagKey, type BrowseOptions, type Media, type Studio } from '../lib/hentaiApi'
import { likedAt } from '../lib/hubMarks'
import { isOnlineDone, useHentaiPrefs } from '../lib/hentaiPrefs'
import { applyFilter, episodeRows, readFilter, STATUSES, toRows, type Filter, type Row, type Sort } from '../lib/localFilter'
import { collectionOf, coverOf, details, episodeArt, groupTitles, image, play, type Entry } from '../lib/localLibrary'
import { blockedTags, setBlockedTags, useMarks } from '../lib/localMarks'
import { Segmented } from './Controls'
import { HentaiCard, SavedProgress } from './HentaiHome'
import { HubActions } from './HubActions'
import { useFilterText } from './LocalFilterBar'
import Icon from './Icon'
import LocalTagDialog from './LocalTagDialog'
import { useFocusReturn } from './PosterCard'
import HentaiTagDialog from './HentaiTagDialog'
import { CardSkeletons } from './States'
import HentaiSearchFilters, { type OnlineFilters } from './HentaiSearchFilters'
import { ratingLabel, votesLabel, yearLabel } from './filters/useFilters'
import '../browse.css'
import '../search.css'
import '../local.css'
import '../hentai-search.css'

// Existing posters keep their own mark and preference subscriptions as new pages arrive.
const CatalogCard = memo(HentaiCard)

type Selection = OnlineFilters & {
  scope: 'online' | 'local'
  q: string
  tags: string[]
  localTags: string[]
  format: string
  status: string
  any: boolean
  localAny: boolean
  localSort: Sort
  likesOnly: boolean
  localStudio: string
  localStatus: Filter['status']
  studio: string
  studioId?: number
  unwatched: boolean
}
const formats = ['OVA', 'ONA', 'MOVIE', 'TV', 'TV_SHORT', 'SPECIAL', 'MUSIC']
const statuses = ['RELEASING', 'FINISHED', 'NOT_YET_RELEASED', 'CANCELLED', 'HIATUS']
const formatNames = {
  de: ['OVA', 'ONA', 'Film', 'TV', 'Kurzserie', 'Special', 'Musik'],
  en: ['OVA', 'ONA', 'Movie', 'TV', 'TV short', 'Special', 'Music'],
}
const statusNames = {
  de: ['Laufend', 'Abgeschlossen', 'Angekündigt', 'Abgebrochen', 'Pausiert'],
  en: ['Airing', 'Finished', 'Upcoming', 'Cancelled', 'On hiatus'],
}
const ranges = { yearFrom: null, yearTo: null, ratingMin: null, ratingMax: null, votesMin: null }
const years = Array.from({ length: new Date().getFullYear() + 3 - 1900 }, (_, n) => String(new Date().getFullYear() + 2 - n))
function initial(search: string): Selection {
  const params = new URLSearchParams(search)
  const allowed = (key: string, list: string[]) => list.find(value => value === params.get(key)) ?? ''
  const local = params.get('scope') === 'local'
  const year = Number(allowed('year', years)) || null
  const localFilter = readFilter(params, [], true)
  const studio = local ? '' : (params.get('studio') ?? '').trim().slice(0, 160)
  const id = Number(params.get('studioId'))
  const any = ['true', '1'].includes(params.get('any') || '')
  const values = (key: string) => [...new Set(params.getAll(key).map(v => v.trim()).filter(v => v && v.length <= 80 && !v.includes(',')))]
  return {
    q: params.get('q')?.slice(0, 160) ?? '', scope: local ? 'local' : 'online', anyGenre: false,
    ...ranges, yearFrom: year, yearTo: year,
    tags: local ? [] : values('tag').slice(0, any ? 4 : 12),
    localTags: local ? localFilter.tags : [],
    likesOnly: false, localStudio: local ? localFilter.studio : '', localStatus: local ? localFilter.status : 'all',
    studio, studioId: studio && Number.isInteger(id) && id > 0 && id <= 2147483647 ? id : undefined,
    unwatched: params.get('unwatched') === '1', excludeGenres: [],
    genres: values('genre').slice(0, 8), format: allowed('format', formats), status: allowed('status', statuses),
    any, localAny: any, localSort: local ? localFilter.sort : 'recent',
    sort: allowed('sort', ['popular','score','newest','search','oldest','title','title_desc','episodes','trending']) as Selection['sort'],
  }
}
// Keep Back navigation useful without putting terms in URLs, localStorage or referrers.
const searches = new Map<string, Selection>()
window.addEventListener('flimmer:private-closed', () => searches.clear())
const cleanQuery = (text: string) => text.trim().replace(/\s+/g, ' ')

// Keep an incomplete studio name out of the title query. A direct link with a known ID
// goes straight to browse, while older saved titles can still resolve by exact name.
function useStudioSearch(selection: Selection, remote: boolean, privateMode: boolean, composing: boolean) {
  const name = selection.studio.trim()
  const [term, setTerm] = useState(name)
  useEffect(() => {
    if (composing || name === term) return
    const id = window.setTimeout(() => setTerm(name), name ? 400 : 0)
    return () => window.clearTimeout(id)
  }, [name, term, composing])
  const enabled = remote && !!name && !selection.studioId && !composing && name === term
  const query = useQuery({
    queryKey: ['hentai', 'studios', term], enabled,
    queryFn: ({ signal }) => hentaiApi.studios(term, signal),
    staleTime: 600000, gcTime: privateMode ? 0 : 600000, retry: false, refetchOnWindowFocus: false,
  })
  const options = enabled ? query.data ?? [] : []
  const exact = options.filter(s => s.name.toLowerCase() === name.toLowerCase())
  const id = selection.studioId ?? (exact.length === 1 ? exact[0]!.id : undefined)
  const pending = remote && !!name && !id
  return { options, id, pending, loading: pending && (!enabled || query.isFetching), error: enabled && query.isError, retry: query.refetch }
}

function StudioInput({ value, search, change, compose }: {
  value: string
  search: ReturnType<typeof useStudioSearch>
  change: (name: string, id?: number) => void
  compose: (active: boolean) => void
}) {
  const de = useI18n().lang === 'de'
  const field = useRef<HTMLInputElement>(null)
  const [open, setOpen] = useState(false)
  const [active, setActive] = useState(-1)
  const options = search.options
  const expanded = open && options.length > 0
  const prompt = de ? 'Studio suchen' : 'Search studios'
  function choose(studio: Studio) {
    change(studio.name, studio.id)
    setOpen(false)
    setActive(-1)
  }
  function clear() {
    change('')
    setActive(-1)
    field.current?.focus()
  }
  return <div className={'lf-search hs-studio' + (search.id ? ' is-on' : '')}>
    <Icon name={search.id ? 'check' : 'film'} size={17} />
    <input ref={field} role="combobox" aria-label={prompt} placeholder={prompt} aria-expanded={expanded} title={value || undefined}
      aria-autocomplete="list" aria-controls={expanded ? 'hs-studios' : undefined}
      aria-activedescendant={expanded && options[active] ? 'hs-studio-' + active : undefined}
      autoComplete="off" spellCheck={false} maxLength={160} value={value}
      onCompositionStart={() => compose(true)} onCompositionEnd={() => compose(false)}
      onChange={e => { change(e.currentTarget.value); setOpen(true); setActive(-1) }}
      onFocus={() => setOpen(true)} onClick={() => setOpen(true)}
      onBlur={() => { setOpen(false); setActive(-1); compose(false) }}
      onKeyDown={e => {
        if (e.nativeEvent.isComposing) return
        if (e.key === 'Escape' && value) {
          e.preventDefault()
          e.stopPropagation()
          if (expanded) { setOpen(false); setActive(-1) }
          else clear()
        } else if (options.length && (e.key === 'ArrowDown' || e.key === 'ArrowUp')) {
          e.preventDefault()
          const next = e.key === 'ArrowDown' ? (active + 1) % options.length : (active <= 0 ? options.length - 1 : active - 1)
          setOpen(true)
          setActive(next)
          requestAnimationFrame(() => document.getElementById('hs-studio-' + next)?.scrollIntoView({ block: 'nearest' }))
        } else if (expanded && e.key === 'Enter') {
          e.preventDefault()
          choose(options[active] ?? options.find(s => s.id === search.id) ?? options[0]!)
        }
      }} />
    {value && <button type="button" aria-label={de ? 'Studio entfernen' : 'Clear studio'} onClick={clear}><Icon name="close" size={16} /></button>}
    {expanded && <ul className="hs-studios" id="hs-studios" role="listbox" aria-label="Studios">
      {options.map((studio, i) => <li key={studio.id} id={'hs-studio-' + i} role="option"
        aria-selected={active === i || (active === -1 && studio.id === search.id)}
        onMouseDown={e => e.preventDefault()} onClick={() => choose(studio)}>{studio.name}</li>)}
    </ul>}
  </div>
}

function LocalHit({ row, episode }: { row: Row; episode: boolean }) {
  const { t } = useI18n()
  const item = row.items[0]!
  return (
    <article className="card">
      <Link className="card-link" to={episode ? play(item) : details(item)} state={{ fromCollection: 'hentais' }}>
        <div className="card-poster">
          <img loading="lazy" decoding="async" alt="" src={episode ? episodeArt(item) : coverOf(item)}
            onError={e => { if (e.currentTarget.getAttribute('src') !== image(item)) e.currentTarget.src = image(item) }} />
          <span className="card-shade" aria-hidden="true" />
          <SavedProgress entries={row.items} id={localAniId(item)} />
        </div>
        <h3 className="card-title">{item.title}</h3>
        <p className="card-meta">
          <span>{episode ? item.info['Release date']?.slice(0, 4) ?? item.info.Year : item.info.Year}</span>
          <span>{episode ? t('player.episodeN', { e: item.episode }) : t('hstat.epCount', { n: row.items.length })}</span>
          {item.info.Rating && <span className="now-rating"><Icon name="star" size={12} />{item.info.Rating}</span>}
        </p>
      </Link>
      <HubActions items={row.items} episode={episode} />
    </article>
  )
}

function localRows(items: Entry[]) {
  const entries = items.filter(item => collectionOf(item) === 'hentais').map(item => {
    // Imported titles can carry extra aliases, even when offline.
    const { anilist } = item as Entry & { anilist?: Partial<Pick<Media, 'title' | 'synonyms'>> }
    if (!anilist) return item
    const aliases = [...Object.values(anilist.title ?? {}), ...(anilist.synonyms ?? [])].filter(Boolean)
    return { ...item, description: [item.description, ...aliases].join(' ') }
  })
  return toRows([...groupTitles(entries).values()])
}

// Mount only between completed pages. Stop after two pages with no new visible
// titles (e.g. duplicates or blocked tags), and leave an explicit way past them.
function CatalogTail({ automatic, load }: { automatic: boolean; load: (options: { cancelRefetch: boolean }) => void }) {
  const { t } = useI18n()
  const end = useRef<HTMLDivElement>(null)
  const observe = automatic && typeof IntersectionObserver !== 'undefined'
  useEffect(() => {
    if (!observe) return
    let near = false
    let disposed = false
    let timer: number | undefined
    function schedule() {
      window.clearTimeout(timer)
      if (near && !disposed && !document.hidden) timer = window.setTimeout(() => load({ cancelRefetch: false }), 250)
    }
    const observer = new IntersectionObserver(entries => {
      near = entries.some(entry => entry.isIntersecting)
      schedule()
    }, { rootMargin: '900px 0px' })
    observer.observe(end.current!)
    document.addEventListener('visibilitychange', schedule)
    return () => {
      disposed = true
      observer.disconnect()
      document.removeEventListener('visibilitychange', schedule)
      window.clearTimeout(timer)
    }
  }, [observe, load])
  return <div ref={end} className="hs-tail">
    {!observe && <button type="button" className="btn btn-glass" onClick={() => load({ cancelRefetch: false })}>{t('grid.more')}</button>}
  </div>
}

function SearchPage({ items }: { items: Entry[] }) {
  const { lang, t } = useI18n()
  const de = lang === 'de'
  const localText = useFilterText()
  const { online, privateMode, saved, favorites } = useHentaiPrefs()
  const cache = useQueryClient()
  const { key, search } = useLocation()
  const [selection, setSelection] = useState(() => (!privateMode && searches.get(key)) || initial(search))
  const [dialog, setDialog] = useState(false)
  const [expanded, setExpanded] = useState(!!(selection.studio || selection.format || selection.status))
  const [composing, setComposing] = useState(false)
  const [studioComposing, setStudioComposing] = useState(false)
  const [term, setTerm] = useState(() => cleanQuery(selection.q))
  const field = useRef<HTMLInputElement>(null)
  useFocusReturn()
  const marks = useMarks()
  useEffect(() => {
    if (privateMode) { searches.clear(); return }
    searches.set(key, selection)
    if (searches.size > 10) searches.delete(searches.keys().next().value!)
  }, [selection, key, privateMode])
  const bar = useRef<HTMLDivElement>(null)
  const update = (patch: Partial<Selection>) => {
    // A changed selection should show its first row, even deep in the previous grid.
    const el = bar.current
    if (el?.previousElementSibling && window.scrollY > 0) {
      const top = parseFloat(getComputedStyle(el).top) || 0
      const delta = el.previousElementSibling.getBoundingClientRect().bottom - top
      if (delta < 0) window.scrollBy({ top: delta, behavior: 'instant' })
    }
    setSelection(prev => ({ ...prev, ...patch }))
  }
  const remote = online && (IS_ANDROID_APP || selection.scope !== 'local')
  const studio = useStudioSearch(selection, remote, privateMode, studioComposing)
  const rows = useMemo(() => localRows(items), [items])
  const localStudios = useMemo(() => [...new Set(rows.flatMap(row => row.studios))].sort((a, b) => a.localeCompare(b)), [rows])
  const blocked = useMemo(() => blockedTags('hentais'), [marks])
  const blockedKeys = useMemo(() => new Set(blocked.map(tagKey)), [blocked])
  const filter: Filter = { ...readFilter(new URLSearchParams(), blocked, true), q: selection.q,
    studio: selection.localStudio, status: selection.localStatus,
    tags: selection.localTags, any: selection.localAny, sort: selection.localSort }
  const pool = remote ? [] : selection.likesOnly ? episodeRows(rows).filter(row => likedAt(row.items[0]!)) : rows
  const local = applyFilter(pool, filter)
  const facets = useQuery({
    queryKey: ['hentai', 'filters'], enabled: remote,
    queryFn: ({ signal }) => hentaiApi.filters(signal), retry: false,
    staleTime: 30 * 60_000, refetchOnWindowFocus: false,
  })
  const query = cleanQuery(selection.q)
  const settled = !composing && query === term && term.length >= 2
  const source = facets.data
  const categories = useMemo(() => source?.genres.filter(g => g !== 'Hentai') ?? [], [source])
  const vocabulary = useMemo(() => new Map(source?.tags.map(tag => [tagKey(tag.name), tag.name])), [source])
  const canonical = (name: string) => vocabulary.get(tagKey(name)) ?? (tagKey(name) === 'pregnant' ? 'Pregnancy' : name)
  const tags = remote ? [...new Set(selection.tags.map(canonical))] : filter.tags
  const genres = useMemo(() => [...new Set(selection.genres.map(name => categories.find(g => tagKey(g) === tagKey(name)) || name))],
    [categories, selection.genres])
  const anyGenre = selection.anyGenre && genres.length > 1
  useEffect(() => {
    if (composing || query === term) return
    const id = window.setTimeout(() => setTerm(query), query ? 400 : 0)
    return () => window.clearTimeout(id)
  }, [query, composing, term])
  const sorting = !query && selection.sort === 'search' ? 'popular' : selection.sort || (query ? 'search' : 'popular')
  const request: BrowseOptions = {
    q: term, tags, genres: anyGenre ? [] : genres, sort: sorting, any: selection.any && tags.length > 1,
    exclude: [...new Set(blocked.map(canonical).filter(name => vocabulary.has(tagKey(name))))].slice(0, 32),
    excludeGenres: [...new Set([...selection.excludeGenres, ...categories.filter(g => blockedKeys.has(tagKey(g)))])].slice(0, 8),
    yearMin: selection.yearFrom ?? undefined, yearMax: selection.yearTo ?? undefined,
    ratingMin: selection.ratingMin ?? undefined, ratingMax: selection.ratingMax ?? undefined,
    votes: selection.votesMin ?? undefined, format: selection.format, status: selection.status, studioId: studio.id,
  }
  const tooShort = Array.from(query).length === 1
  const conflict = tags.concat(genres).some(name => blockedKeys.has(tagKey(name)))
  const ready = remote && !composing && !tooShort && !conflict && !studio.pending && query === term && !facets.isLoading
  const catalog = useInfiniteQuery({
    queryKey: ['hentai', 'browse', ready ? request : null],
    enabled: ready,
    initialPageParam: 1,
    queryFn: ({ pageParam, signal }) => hentaiApi.browse(request, pageParam, signal),
    getNextPageParam: (page, _, requested) => page.hasNextPage && page.page === requested && requested < 100 ? requested + 1 : undefined,
    // Returning to a long list must not replay every page against AniList.
    refetchOnMount: false,
    refetchOnReconnect: false,
    staleTime: Infinity,
    gcTime: privateMode ? 0 : 120000,
    retry: false,
    refetchOnWindowFocus: false,
  })
  const { results, emptyPages } = useMemo(() => {
    const results = new Map<number, Media>()
    let emptyPages = 0
    for (const page of catalog.data?.pages ?? []) {
      const before = results.size
      for (const media of page.items) {
        // AniList combines genres with AND. For OR, keep one sorted stream and filter each page.
        if (anyGenre && !media.genres?.some(g => genres.includes(g))) continue
        if (selection.unwatched && isOnlineDone(media.id)) continue
        if (media.genres?.some(g => selection.excludeGenres.includes(g))) continue
        if (!isBlocked(media, blocked)) results.set(media.id, media)
      }
      emptyPages = results.size === before ? emptyPages + 1 : 0
    }
    return { results, emptyPages }
  }, [catalog.data, selection.unwatched, selection.excludeGenres, blocked, anyGenre, genres])
  const localById = useMemo(() => {
    const series = new Map<number, Entry[]>()
    for (const row of rows) {
      const entries = row.items.filter(x => x.genres.every(g => !blockedKeys.has(tagKey(g))))
      const id = entries[0] && localAniId(entries[0])
      if (id) series.set(id, entries)
    }
    return series
  }, [rows, blockedKeys])
  // Online exclusions and the local block list can shrink the first page.
  // Fill the initial grid, including on short viewports where the sentinel is offscreen.
  useEffect(() => {
    if (ready && !dialog && results.size < 40 && (catalog.data?.pages.length ?? 0) < 3 &&
      emptyPages < 2 && catalog.hasNextPage && !catalog.isFetching && !catalog.isError) {
      void catalog.fetchNextPage({ cancelRefetch: false })
    }
  }, [ready, dialog, results.size, emptyPages, catalog.data?.pages.length, catalog.hasNextPage,
    catalog.isFetching, catalog.isError, catalog.fetchNextPage])
  const nextError = catalog.isFetchNextPageError
  const loadError = catalog.error?.message === '429'
    ? de ? 'Zu viele Anfragen. Warte kurz und versuche es erneut.' : 'Too many requests. Wait a moment and try again.'
    : de ? 'AniList ist gerade nicht erreichbar.' : 'AniList is unavailable.'
  const waiting = !tooShort && !conflict && (studio.pending ? studio.loading : !ready || catalog.isLoading)
  const answers = tags.length + blocked.length
  const hits = ready && catalog.data ? results.size + (catalog.hasNextPage ? '+' : '') : undefined
  const language = de ? 'de' : 'en'
  const likesLabel = de ? 'Gelikte Folgen' : 'Liked episodes'
  const unwatchedLabel = de ? 'Ungesehen' : 'Unwatched'
  const matchAny = remote ? selection.any : filter.any
  const active: { key: string; label: string; remove: Partial<Selection>; excluded?: boolean }[] = []
  if (remote) {
    if (selection.format) active.push({ key: 'format', label: formatNames[language][formats.indexOf(selection.format)]!, remove: { format: '' } })
    if (selection.yearFrom || selection.yearTo) active.push({ key: 'year', label: yearLabel(selection, t), remove: { yearFrom: null, yearTo: null } })
    if (selection.ratingMin || selection.ratingMax) active.push({ key: 'rating', label: '★ ' + ratingLabel(selection, t), remove: { ratingMin: null, ratingMax: null } })
    if (selection.votesMin) active.push({ key: 'votes', label: votesLabel(selection.votesMin, t), remove: { votesMin: null } })
    if (selection.status) active.push({ key: 'status', label: statusNames[language][statuses.indexOf(selection.status)]!, remove: { status: '' } })
    if (selection.unwatched) active.push({ key: 'unwatched', label: unwatchedLabel, remove: { unwatched: false } })
    for (const genre of genres) active.push({ key: 'genre-' + genre, label: genre, remove: { genres: genres.filter(g => g !== genre) } })
    for (const genre of selection.excludeGenres) active.push({
      key: 'exclude-' + genre, label: localText.without + ' ' + genre, excluded: true,
      remove: { excludeGenres: selection.excludeGenres.filter(g => g !== genre) },
    })
  } else {
    if (filter.studio) active.push({ key: 'studio', label: filter.studio, remove: { localStudio: '' } })
    if (filter.status !== 'all') active.push({ key: 'status', label: localText.status[filter.status], remove: { localStatus: 'all' } })
    if (selection.likesOnly) active.push({ key: 'likes', label: likesLabel, remove: { likesOnly: false } })
  }
  for (const tag of tags) {
    const next = tags.filter(t => t !== tag)
    active.push({ key: 'tag-' + tag, label: tag, remove: remote ? { tags: next } : { localTags: next } })
  }
  if (remote && selection.studio.trim()) active.push({
    key: 'studio', label: selection.studio.trim(), remove: { studio: '', studioId: undefined },
  })
  // Persistent blocks survive a filter reset.
  const filtered = active.length > 0
  const resetFilters = () => update(remote
    ? { ...ranges, tags: [], genres: [], excludeGenres: [], anyGenre: false,
        format: '', status: '', any: false, studio: '', studioId: undefined, unwatched: false }
    : { localTags: [], localAny: false, likesOnly: false, localStudio: '', localStatus: 'all' })
  const assist = remote && settled && !filtered && !conflict && !waiting
  const alternatives = useMemo(() => {
    if (!assist || privateMode || results.size > 10) return []
    const hidden = new Set(items.filter(item => item.genres.some(g => blockedKeys.has(tagKey(g)))).map(localAniId).filter((id): id is number => !!id))
    return knownMatches(cache, term, lang, [...saved, ...favorites], blocked, results, hidden)
  }, [assist, privateMode, cache, term, lang, saved, favorites, blocked, blockedKeys, results, items])
  const suggestions = useMemo(() => {
    if (!settled) return []
    const titles = remote ? [...results.values(), ...alternatives].map(m => mediaTitle(m, lang)) : []
    const localTitles = remote ? [] : local.hits.slice(0, 50).map(row => row.items[0]!.title)
    return titleSuggestions([...titles, ...localTitles], term)
  }, [settled, term, results, alternatives, lang, remote, local.hits])
  const showAlternatives = assist && !results.size && !!alternatives.length
  const prompt = de ? 'Titel, Studio oder Handlung' : 'Title, studio or story'
  const clear = de ? 'Suche leeren' : 'Clear search'
  const scope = remote ? selection.scope : 'local'
  if (IS_ANDROID_APP && !online) return (
    <section className="hs-search" aria-label={de ? 'Hentais durchsuchen' : 'Search Hentais'}>
      <p className="hs-message">{de ? 'Der Online-Katalog ist ausgeschaltet.' : 'The online catalogue is off.'} <Link to="/hentais/settings">{de ? 'Einstellungen' : 'Settings'}</Link></p>
    </section>
  )
  return (
    <section className="hs-search" aria-label={de ? 'Hentais durchsuchen' : 'Search Hentais'}>
      <header className="srch-head">
        <h1 className="sr-only">{query || filtered ? t('nav.search') : t('search.emptyTitle')}</h1>
        <div className="hs-field-row">
          <form className="srch-field lf-search" role="search" onSubmit={e => { e.preventDefault(); if (!composing) setTerm(query) }}>
            <Icon name="search" size={24} />
            <input data-search-field type="search" ref={field} value={selection.q} placeholder={prompt} aria-label={prompt} aria-describedby="hs-search-hint"
              autoComplete="off" spellCheck={false} maxLength={160} enterKeyHint="search"
              onChange={e => update({ q: e.currentTarget.value })}
              onCompositionStart={() => setComposing(true)} onCompositionEnd={() => setComposing(false)}
              onKeyDown={e => {
                if (!e.nativeEvent.isComposing && e.key === 'Escape' && selection.q) { e.preventDefault(); update({ q: '' }) }
              }} />
            {selection.q ? <button type="button" className="icon-btn" aria-label={clear} title={clear}
              onClick={() => { update({ q: '' }); field.current?.focus() }}><Icon name="close" size={18} /></button>
              : <kbd className="srch-kbd" aria-hidden="true">/</kbd>}
          </form>
          {online && !IS_ANDROID_APP && <Segmented<Selection['scope']> label={de ? 'Suchbereich' : 'Search scope'} value={scope}
            options={[{ id: 'online', label: 'AniList' }, { id: 'local', label: de ? 'Lokal' : 'Local' }]}
            onChange={scope => update({ scope })} />}
        </div>
      </header>
      {remote ? <div ref={bar} className="sb-bar hs-bar">
        <div className="sb-buttons" role="group" aria-label={t('stoebern.filters')}>
          <HentaiSearchFilters value={{ ...selection, genres }} change={update} sort={sorting}
            hasQuery={!!query} categories={categories} blocked={blockedKeys} hits={hits}
            tagCount={answers} openTags={() => setDialog(true)} />
          <button type="button" className={'sb-btn hs-more' + (selection.format || selection.status || selection.studio ? ' is-on' : '')}
            aria-expanded={expanded} aria-controls="hs-extra" onClick={() => setExpanded(!expanded)}>
            <span>{de ? 'Mehr' : 'More'}</span><Icon name="down" size={16} />
          </button>
        </div>
      </div> : <div className="hs-tools">
        <div className="hs-types">
          <Segmented<Filter['status']> label="Status" value={filter.status} onChange={localStatus => update({ localStatus })}
            options={STATUSES.map(id => ({ id, label: localText.status[id], count: local.status[id] }))} />
        </div>
        <button type="button" className={'lf-random lf-tagbtn' + (answers ? ' is-on' : '')} aria-haspopup="dialog" onClick={() => setDialog(true)}>
          <Icon name="layers" size={17} />Tags{answers > 0 && <span className="lf-badge">{answers}</span>}
        </button>
        <div className={'lf-pick hs-local-studio' + (filter.studio ? ' is-on' : '')}>
          <select aria-label="Studio" title={filter.studio || undefined} value={filter.studio} onChange={e => update({ localStudio: e.currentTarget.value })}>
            <option value="">{localText.studios}</option>
            {filter.studio && !localStudios.includes(filter.studio) && <option value={filter.studio}>{filter.studio} (0)</option>}
            {localStudios.map(name => <option key={name} value={name} disabled={!local.studios.has(name) && name !== filter.studio}>
              {name} ({local.studios.get(name) ?? 0})
            </option>)}
          </select>
          <Icon name="down" size={14} />
        </div>
      </div>}
      {remote && <div className="hs-extra" id="hs-extra" hidden={!expanded}>
        <div className="hs-types">
          <Segmented label="Format" value={selection.format} onChange={format => update({ format })}
            options={[{ id: '', label: t('search.all') }, ...formats.map((id, i) =>
              ({ id, label: formatNames[language][i]! }))]} />
        </div>
        <div className="hs-refine">
          <StudioInput value={selection.studio} search={studio} compose={setStudioComposing}
            change={(studio, studioId) => update({ studio, studioId })} />
          <div className={'lf-pick' + (selection.status ? ' is-on' : '')}>
            <select value={selection.status} aria-label="Status" onChange={e => update({ status: e.currentTarget.value })}>
              <option value="">Status</option>
              {statuses.map((value, i) => <option key={value} value={value}>{statusNames[language][i]}</option>)}
            </select>
            <Icon name="down" size={14} />
          </div>
        </div>
      </div>}
      {dialog && (remote
        ? <HentaiTagDialog current={{ tags, block: blocked, any: selection.any }}
            filters={source} error={facets.isError}
            onRetry={() => void facets.refetch()} onClose={() => setDialog(false)} onApply={draft => {
              setBlockedTags('hentais', draft.block)
              update({ tags: draft.tags, any: draft.any })
            }} />
        : <LocalTagDialog rows={pool} filter={filter} onClose={() => setDialog(false)} onApply={draft => {
            setBlockedTags('hentais', draft.block)
            update({ localTags: draft.tags, localAny: draft.any })
          }} />)}
      {(filtered || blocked.length > 0) && <div className="hs-applied">
        {remote && anyGenre && <span className="sb-oneof">{t('stoebern.oneOf')}</span>}
        {tags.length > 1 && <div className="lf-pick hs-match">
          <select aria-label={de ? 'Tags kombinieren' : 'Match tags'} value={matchAny ? 'any' : 'all'}
            onChange={e => update(remote ? { any: e.target.value === 'any' } : { localAny: e.target.value === 'any' })}>
            <option value="all">{de ? 'Alle Tags' : 'All tags'}</option>
            <option value="any" disabled={remote && tags.length > 4}>
              {de ? 'Mindestens ein Tag' : 'Any tag'}{remote && tags.length > 4 && ' (max. 4)'}
            </option>
          </select>
          <Icon name="down" size={14} />
        </div>}
        {!!(active.length + blocked.length) && <ul className="lf-active hs-tags" aria-label={localText.active}>
          {active.map(({ key, label, remove, excluded }) => <li key={key}>
            <button type="button" className={excluded ? 'is-block' : undefined}
              title={label} aria-label={localText.remove + ' · ' + label}
              onClick={e => { update(remove); if (!e.detail) field.current?.focus({ preventScroll: true }) }}>
              <span>{label}</span><Icon name="close" size={13} />
            </button>
          </li>)}
          {blocked.map(tag => <li key={'block-' + tag}><button type="button" className="is-block"
            title={(de ? 'Blockierung aufheben' : 'Unblock tag') + ' · ' + tag}
            aria-label={(de ? 'Blockierung aufheben' : 'Unblock tag') + ' · ' + tag}
            onClick={e => {
              setBlockedTags('hentais', blocked.filter(t => t !== tag))
              if (!e.detail) field.current?.focus({ preventScroll: true })
            }}>
            <Icon name="eyeOff" size={14} /><span>{tag}</span><Icon name="close" size={13} /></button></li>)}
        </ul>}
        {filtered && <button className="lf-reset" type="button" onClick={e => {
          resetFilters()
          if (!e.detail) field.current?.focus({ preventScroll: true })
        }}><Icon name="refresh" size={14} />{de ? 'Filter zurücksetzen' : 'Reset filters'}</button>}
      </div>}
      {!online && <p className="hs-message">{de ? 'Online-Suche ist ausgeschaltet.' : 'Online search is off.'} <Link to="/hentais/settings">{de ? 'Einstellungen' : 'Settings'}</Link></p>}
      <div className="hs-assist" id="hs-search-hint" aria-live="polite">
        {suggestions.length > 0 ? <>
          <span>{de ? 'Meintest du …' : 'Did you mean …'}</span>
          {suggestions.map(name => <button key={name} type="button" className="hs-suggestion" onClick={() => {
            setTerm(name)
            update({ q: name })
            field.current?.focus({ preventScroll: true })
          }}><Icon name="search" size={15} /><span>{name}</span></button>)}
        </> : !query ? <span>{de ? 'Schreib, woran du dich erinnerst. Zum Beispiel „Elfe in einer Arena“.' : 'Try a few details you remember, like “elf in an arena”.'}</span> : null}
      </div>
      <div className="hs-view">
        <h2 className="row-title">
          {showAlternatives ? (de ? 'Ähnliche Treffer' : 'Related matches') : remote ? de ? 'AniList-Katalog' : 'AniList catalogue'
            : selection.likesOnly || local.episodes ? de ? 'Lokale Folgen' : 'Local episodes' : de ? 'Auf diesem PC' : 'On this PC'}
          <span aria-live="polite">{showAlternatives ? alternatives.length : remote ? hits : local.hits.length}</span>
        </h2>
        {remote ? !IS_ANDROID_APP &&
          <button type="button" className="lf-random hs-unwatched" aria-pressed={selection.unwatched}
            onClick={() => update({ unwatched: !selection.unwatched })}>
            <Icon name={selection.unwatched ? 'check' : 'eyeOff'} size={17} />{unwatchedLabel}
          </button>
          :
          <button type="button" className="lf-random hs-unwatched" aria-pressed={selection.likesOnly}
            onClick={() => update({ likesOnly: !selection.likesOnly })}>
            <Icon name="heart" solid={selection.likesOnly} size={17} />{likesLabel}
          </button>
        }
        {!remote && <div className="lf-pick hs-sort">
          <Icon name="layers" size={17} />
          <select value={selection.localSort} aria-label={de ? 'Sortieren' : 'Sort'}
            onChange={e => update({ localSort: e.currentTarget.value as Sort })}>
            <option value="recent">{de ? 'Zuletzt gesehen' : 'Recently watched'}</option>
            <option value="name">{de ? 'Titel' : 'Title'}</option>
            <option value="newest">{de ? 'Neueste' : 'Newest'}</option>
            <option value="rating">{de ? 'Bewertung' : 'Rating'}</option>
          </select>
          <Icon name="down" size={14} />
        </div>}
      </div>
      {showAlternatives ? <section className="hs-section">
        <div className="bw-grid hs-grid">
          {alternatives.map(m => <CatalogCard key={m.id} media={m} local={localById.get(m.id)?.[0]} entries={localById.get(m.id)} />)}
        </div>
      </section> : remote ? <>
        <section className="hs-section" aria-busy={waiting || catalog.isFetchingNextPage}>
          <div role="status" className="hs-message">
            {conflict ? (de ? 'Dieser Filter enthält einen blockierten Tag.' : 'This filter includes a blocked tag.')
              : tooShort ? (de ? 'Mindestens zwei Zeichen eingeben.' : 'Enter at least two characters.')
              : studio.loading ? (de ? 'Studios werden gesucht …' : 'Searching studios…')
              : studio.error ? <>{de ? 'Studios konnten nicht geladen werden.' : 'Could not load studios.'}
                <button type="button" className="lf-reset" onClick={() => void studio.retry()}>{de ? 'Erneut versuchen' : 'Retry'}</button></>
              : studio.pending ? (studio.options.length
                ? de ? 'Wähle ein Studio aus den Vorschlägen.' : 'Choose a studio from the suggestions.'
                : de ? 'Kein passendes Studio gefunden.' : 'No matching studio found.')
              : waiting ? (de ? 'Suche läuft …' : 'Searching…')
              : catalog.isError && !nextError ? <>{loadError}
                <button type="button" className="lf-reset" onClick={() => void catalog.refetch()}>{de ? 'Erneut versuchen' : 'Retry'}</button>
                {!IS_ANDROID_APP && <button type="button" className="lf-reset" onClick={() => update({ scope: 'local' })}>{de ? 'Lokal suchen' : 'Search locally'}</button>}</>
              : !results.size && catalog.hasNextPage ? (de ? 'Bisher keine passenden Titel.' : 'No matching titles so far.')
              : !results.size ? (de ? 'Keine passenden Titel gefunden.' : 'No matching titles found.')
              : tags.length > 0 && !IS_ANDROID_APP ? (de ? 'AniList ordnet Tags ganzen Titeln zu. Unter „Lokal“ filterst du einzelne Folgen.' : 'AniList tags apply to titles. Use Local to filter individual episodes.')
              : null}
          </div>
          <div className="bw-grid hs-grid">{waiting ? <CardSkeletons count={8} /> : [...results.values()].map(media => {
            const entries = localById.get(media.id)
            return <CatalogCard key={media.id} media={media} local={entries?.[0]} entries={entries} />
          })}
            {ready && catalog.isFetchingNextPage && <CardSkeletons count={7} />}
          </div>
          {ready && nextError && <div className="hs-message" role="alert">{loadError}
            <button type="button" className="lf-reset" onClick={() => void catalog.fetchNextPage({ cancelRefetch: false })}>
              {de ? 'Erneut versuchen' : 'Retry'}
            </button>
          </div>}
          {ready && !dialog && catalog.hasNextPage && !catalog.isFetching && !catalog.isError &&
            <CatalogTail automatic={emptyPages < 2} load={catalog.fetchNextPage} />}
        </section>
      </> : <section className="hs-section">
        {local.hits.length > 0 ? <div className="bw-grid hs-grid">
          {local.hits.map(row => <LocalHit key={row.id} row={row} episode={selection.likesOnly || local.episodes} />)}
        </div> : <p className="hs-none">{de ? 'Keine lokalen Treffer.' : 'No local matches.'}</p>}
      </section>}
    </section>
  )
}

export default function HentaiSearch({ items }: { items: Entry[] }) {
  const location = useLocation()
  return <SearchPage key={location.key} items={items} />
}
