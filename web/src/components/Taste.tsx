import { useEffect, useId, useMemo, useRef, useState, type CSSProperties } from 'react'
import { keepPreviousData, useInfiniteQuery, useQuery } from '@tanstack/react-query'
import { useI18n, type Key } from '../i18n'
import { api, type Item, type MediaType } from '../lib/api'
import { useLikes, useToggleLike } from '../lib/likes'
import { COARSE_MQ } from '../lib/platform'
import { useHistory } from '../lib/progress'
import Icon from './Icon'
import { ErrorState } from './States'

const LATER = 'flimmer.taste.later'
const small = (url: string) => url.replace('/t/p/w500/', '/t/p/w342/')
const tiny = (url: string) => url.replace('/t/p/w500/', '/t/p/w92/')
const key = (i: Item) => `${i.type}-${i.id}`

/** "Not now" on the taste banner is remembered in this browser. */
export function useTasteLater() {
  const [later, setLater] = useState(() => {
    try {
      return localStorage.getItem(LATER) === '1'
    } catch {
      return false
    }
  })
  const set = (v: boolean) => {
    setLater(v)
    try {
      if (v) localStorage.setItem(LATER, '1')
      else localStorage.removeItem(LATER)
    } catch {
      // private window: the banner comes back on the next visit
    }
  }
  return [later, set] as const
}

type BannerProps = { posters: Item[]; onStart: () => void; onLater: () => void }

/** Shown until the first likes exist: a few liked titles are what fills the home page with personal shelves. */
export function TasteBanner({ posters, onStart, onLater }: BannerProps) {
  const { t } = useI18n()
  return (
    <section className="taste" aria-label={t('taste.title')}>
      <div className="taste-fan" aria-hidden="true">
        {posters.map((p) => (p.poster ? <img key={key(p)} src={small(p.poster)} alt="" decoding="async" /> : null))}
      </div>
      <div className="taste-text">
        <h2>{t('taste.title')}</h2>
        <p>{t('taste.text')}</p>
      </div>
      <div className="taste-actions">
        <button type="button" className="btn btn-primary" data-taste-open onClick={onStart}>
          {t('taste.start')}
        </button>
        <button type="button" className="btn btn-glass" onClick={onLater}>
          {t('taste.later')}
        </button>
      </div>
    </section>
  )
}

/** One cover: a tap likes the title; `n` staggers the way a freshly loaded page comes in. */
function Pick({ item, n }: { item: Item; n: number }) {
  const { liked, toggle } = useToggleLike(item)
  return (
    <button
      type="button"
      className={`taste-pick${liked ? ' is-on' : ''}${item.poster ? '' : ' is-bare'}`}
      style={{ '--i': n } as CSSProperties}
      aria-pressed={liked}
      aria-label={item.year ? `${item.title} (${item.year})` : item.title}
      title={item.title}
      onClick={toggle}
    >
      {item.poster && <img src={small(item.poster)} alt="" loading="lazy" decoding="async" />}
      <span className="taste-cap" aria-hidden="true">
        <b>{item.title}</b>
        {item.year && <i>{item.year}</i>}
      </span>
      <span className="taste-mark" aria-hidden="true">
        <Icon name="check" size={16} />
      </span>
    </button>
  )
}

/** A picked title in the tray at the bottom; a tap takes it out again. */
function Chip({ item }: { item: Item }) {
  const { toggle } = useToggleLike(item)
  return (
    <button type="button" className="taste-chip" aria-pressed="true" aria-label={item.title} title={item.title} onClick={toggle}>
      {item.poster ? <img src={tiny(item.poster)} alt="" decoding="async" /> : <span>{item.title.slice(0, 1)}</span>}
      <span className="taste-chip-x" aria-hidden="true">
        <Icon name="close" size={14} />
      </span>
    </button>
  )
}

type Kind = 'all' | MediaType
type Chunk = { items: Item[]; page: number; more: boolean }

const KINDS: { kind: Kind; label: Key }[] = [
  { kind: 'all', label: 'taste.all' },
  { kind: 'movie', label: 'nav.movies' },
  { kind: 'tv', label: 'nav.tv' },
]
/** The server serves pages 1–500 of a list; a search is cut earlier, it rarely has more that fits. */
const LAST_PAGE = 500
const LAST_SEARCH_PAGE = 20
const TRAY = 14
const GHOSTS = Array.from({ length: 21 }, (_, n) => n)

/** The whole catalogue page by page: one type, both types dealt in turn, or the hits of a search. */
function useCatalog(kind: Kind, genre: number | null, q: string) {
  return useInfiniteQuery({
    queryKey: ['taste-catalog', kind, genre, q],
    initialPageParam: 1,
    staleTime: 10 * 60_000,
    placeholderData: keepPreviousData,
    queryFn: async ({ pageParam }): Promise<Chunk> => {
      if (q) {
        const r = await api.search(q, pageParam)
        const items = kind === 'all' ? r.results : r.results.filter((i) => i.type === kind)
        return { items, page: pageParam, more: pageParam < Math.min(r.total_pages, LAST_SEARCH_PAGE) }
      }
      const types: MediaType[] = kind === 'all' ? ['movie', 'tv'] : [kind]
      const pages = await Promise.all(types.map((type) => api.list(type, 'popular', pageParam, genre)))
      const items: Item[] = []
      const longest = Math.max(0, ...pages.map((p) => p.results.length))
      for (let n = 0; n < longest; n++)
        for (const p of pages) {
          const it = p.results[n]
          if (it) items.push(it)
        }
      return { items, page: pageParam, more: pages.every((p) => pageParam < Math.min(p.total_pages, LAST_PAGE)) }
    },
    getNextPageParam: (last) => (last.more ? last.page + 1 : undefined),
  })
}

function Panel({ onClose, heading }: { onClose: () => void; heading: string }) {
  const { t } = useI18n()
  const likes = useLikes()
  const history = useHistory()
  const [text, setText] = useState('')
  const [q, setQ] = useState('')
  const [kind, setKind] = useState<Kind>('all')
  const [genre, setGenre] = useState<number | null>(null)
  const body = useRef<HTMLDivElement>(null)
  const more = useRef<HTMLDivElement>(null)
  const near = useRef(false)
  const pull = useRef(() => {})

  useEffect(() => {
    const id = window.setTimeout(() => setQ(text.trim()), 250)
    return () => window.clearTimeout(id)
  }, [text])

  const genres = useQuery({
    queryKey: ['genres', kind],
    queryFn: () => api.genres(kind as MediaType),
    enabled: kind !== 'all',
    staleTime: Infinity,
  })
  const cat = useCatalog(kind, q ? null : genre, q)

  // Titles from the history come first (each once, newest first): they are the quickest to judge.
  const watched = useMemo(() => {
    const seen = new Set<string>()
    const out: Item[] = []
    for (const h of history.data ?? []) {
      if (seen.has(key(h.item))) continue
      seen.add(key(h.item))
      out.push(h.item)
    }
    return out
  }, [history.data])
  const top = q || genre !== null ? [] : watched.filter((i) => kind === 'all' || i.type === kind).slice(0, 28)

  const items = useMemo(() => {
    const seen = new Set(top.map(key))
    const out: Item[] = []
    for (const page of cat.data?.pages ?? [])
      for (const it of page.items) {
        if (seen.has(key(it))) continue
        seen.add(key(it))
        out.push(it)
      }
    return out
    // `top` is derived from the same inputs as the list below
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [cat.data, watched, kind, genre, q])

  // More pages while the end of the list is near; also when a page brought nothing new into view.
  useEffect(() => {
    pull.current = () => {
      if (near.current && cat.hasNextPage && !cat.isFetching) void cat.fetchNextPage()
    }
    pull.current()
  })
  useEffect(() => {
    const el = more.current
    if (!el) return
    const io = new IntersectionObserver(
      (entries) => {
        near.current = entries.some((e) => e.isIntersecting)
        pull.current()
      },
      { root: body.current, rootMargin: '0px 0px 800px 0px' },
    )
    io.observe(el)
    return () => io.disconnect()
  }, [])

  useEffect(() => {
    if (body.current) body.current.scrollTop = 0
  }, [kind, genre, q])

  const picked = likes.data ?? []
  const n = picked.length
  const step = kind === 'all' ? 40 : 20

  return (
    <div className="taste-panel">
      <header className="taste-head">
        <div className="taste-intro">
          <h2 id={heading} tabIndex={-1}>
            {t('taste.pickTitle')}
          </h2>
          <p>{t('taste.pickText')}</p>
        </div>
        <div className="taste-tools">
          <label className="taste-search">
            <Icon name="search" size={18} />
            <input
              type="search"
              value={text}
              onChange={(e) => setText(e.target.value)}
              placeholder={t('search.placeholder')}
              aria-label={t('search.placeholder')}
              autoComplete="off"
              spellCheck={false}
              enterKeyHint="search"
            />
          </label>
          <div className="taste-seg" role="group" aria-label={t('taste.catalog')}>
            {KINDS.map((k) => (
              <button
                key={k.kind}
                type="button"
                aria-pressed={kind === k.kind}
                onClick={() => {
                  setKind(k.kind)
                  setGenre(null)
                }}
              >
                {t(k.label)}
              </button>
            ))}
          </div>
        </div>
        {kind !== 'all' && !q && genres.data && genres.data.length > 0 && (
          <div className="taste-genres" role="group" aria-label={t('taste.allGenres')}>
            <button type="button" className="taste-genre" aria-pressed={genre === null} onClick={() => setGenre(null)}>
              {t('taste.allGenres')}
            </button>
            {genres.data.map((g) => (
              <button key={g.id} type="button" className="taste-genre" aria-pressed={genre === g.id} onClick={() => setGenre(g.id)}>
                {g.name}
              </button>
            ))}
          </div>
        )}
      </header>

      <div className="taste-body" ref={body}>
        {top.length > 0 && (
          <section className="taste-sec" data-sec="watched">
            <h3>
              <Icon name="clock" size={16} />
              {t('taste.watched')}
            </h3>
            <div className="taste-grid">
              {top.map((item, i) => (
                <Pick key={key(item)} item={item} n={Math.min(i, 20)} />
              ))}
            </div>
          </section>
        )}
        <section className={`taste-sec${cat.isPlaceholderData ? ' is-stale' : ''}`} data-sec="catalog">
          <h3>{q ? t('taste.results', { q }) : t('taste.catalog')}</h3>
          {cat.isError && items.length === 0 ? (
            <ErrorState error={cat.error} onRetry={() => void cat.refetch()} />
          ) : cat.isPending ? (
            <div className="taste-grid" aria-hidden="true">
              {GHOSTS.map((g) => (
                <span key={g} className="taste-pick is-ghost" />
              ))}
            </div>
          ) : items.length === 0 && !cat.hasNextPage ? (
            <p className="taste-empty">
              <strong>{t('search.noneTitle')}</strong>
              {q && <span>{t('search.noneText', { q })}</span>}
            </p>
          ) : (
            <div className="taste-grid">
              {items.map((item, i) => (
                <Pick key={key(item)} item={item} n={Math.min(i % step, 20)} />
              ))}
              {cat.isFetchingNextPage && GHOSTS.slice(0, 7).map((g) => <span key={g} className="taste-pick is-ghost" aria-hidden="true" />)}
            </div>
          )}
          <div ref={more} className="taste-more" aria-hidden="true" />
        </section>
      </div>

      <footer className="taste-foot">
        {n > 0 && (
          <div className="taste-tray" role="group" aria-label={t('taste.picked')}>
            {picked.slice(0, TRAY).map((item) => (
              <Chip key={key(item)} item={item} />
            ))}
            {n > TRAY && <span className="taste-rest">+{n - TRAY}</span>}
          </div>
        )}
        <span className={`taste-count${n > 0 ? ' is-on' : ''}`} aria-live="polite">
          {n > 0 ? t('taste.count', { n }) : t('taste.none')}
        </span>
        <button type="button" className="btn btn-primary" onClick={onClose}>
          {t('taste.done')}
        </button>
      </footer>
    </div>
  )
}

type PickerProps = { open: boolean; onClose: () => void }

/**
 * The picker: the whole catalogue as a wall of covers, watched titles first, with a search. A tap likes a title
 * (the same likes as on the title page).
 */
export function TastePicker({ open, onClose }: PickerProps) {
  const ref = useRef<HTMLDialogElement>(null)
  const heading = useId()

  useEffect(() => {
    const d = ref.current
    if (!d) return
    if (open && !d.open) {
      d.showModal()
      // a mouse user types right away; on touch the heading takes the focus so the keyboard stays down
      const touch = window.matchMedia(COARSE_MQ).matches
      d.querySelector<HTMLElement>(touch ? '.taste-intro h2' : '.taste-search input')?.focus()
    }
    if (!open && d.open) d.close()
  }, [open])

  return (
    <dialog
      ref={ref}
      className="taste-dialog"
      aria-labelledby={heading}
      onClose={onClose}
      onClick={(e) => {
        // the dialog itself is only hit outside its panel, on the shade
        if (e.target === e.currentTarget) onClose()
      }}
    >
      {open && <Panel onClose={onClose} heading={heading} />}
    </dialog>
  )
}
