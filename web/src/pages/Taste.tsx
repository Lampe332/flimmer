import { memo, useCallback, useEffect, useMemo, useRef, useState, type CSSProperties, type PointerEvent as ReactPointerEvent } from 'react'
import { keepPreviousData, useInfiniteQuery, useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useI18n, type Key } from '../i18n'
import { api, type Item, type MediaType } from '../lib/api'
import { useLikeMutation, useLikes } from '../lib/likes'
import { useDismissMutation, useDismissed } from '../lib/dismiss'
import { useTitle } from '../lib/title'
import { canTilt, tiltMove, tiltRelease } from '../lib/tilt'
import Icon from '../components/Icon'
import { ErrorState } from '../components/States'
import { useGrowing } from '../components/ListKit'
import '../taste.css'

const cover = (url: string) => url.replace('/t/p/w500/', '/t/p/w342/')
const thumb = (url: string) => url.replace('/t/p/w500/', '/t/p/w154/')
const key = (i: Item) => `${i.type}-${i.id}`

type Kind = 'all' | MediaType
type Years = [number, number]
type Chunk = { items: Item[]; page: number; more: boolean }

const KINDS: { kind: Kind; label: Key }[] = [
  { kind: 'all', label: 'taste.all' },
  { kind: 'movie', label: 'nav.movies' },
  { kind: 'tv', label: 'nav.tv' },
]
const DECADES: Years[] = [
  [2020, 2029],
  [2010, 2019],
  [2000, 2009],
  [1990, 1999],
  [1980, 1989],
  [1970, 1979],
  [1900, 1969],
]
/** The server serves pages 1–500 of a list; a search is cut earlier, it rarely has more that fits. */
const LAST_PAGE = 500
const LAST_SEARCH_PAGE = 20
const GHOSTS = Array.from({ length: 12 }, (_, n) => n)

function Heart({ on }: { on: boolean }) {
  return (
    <svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true">
      <path
        d="M12 20.3s-7.6-4.6-9.3-9.4C1.6 7.7 3.6 4.3 7 4.3c2 0 3.6 1.1 5 3 1.4-1.9 3-3 5-3 3.4 0 5.4 3.4 4.3 6.6-1.7 4.8-9.3 9.4-9.3 9.4z"
        fill={on ? 'currentColor' : 'none'}
        stroke="currentColor"
        strokeWidth="1.9"
        strokeLinejoin="round"
      />
    </svg>
  )
}

type Like = (item: Item, like: boolean) => void

/** One cover of the catalogue: a tap likes it, the next tap takes the like back. Nothing here marks it watched.
 *  Like state comes from the page (one lookup set, one mutation), not a query + mutation observer per cover. */
const Card = memo(function Card({ item, liked, onLike }: { item: Item; liked: boolean; onLike: Like }) {
  const { t } = useI18n()
  const label = item.year ? `${item.title} (${item.year})` : item.title
  return (
    <button
      type="button"
      className={`tp-card${liked ? ' is-on' : ''}${item.poster ? '' : ' is-bare'}`}
      aria-pressed={liked}
      aria-label={liked ? t('taste.unlike', { title: label }) : t('taste.like', { title: label })}
      data-key={key(item)}
      onClick={() => onLike(item, !liked)}
    >
      <span className="tp-poster">
        {item.poster && <img src={cover(item.poster)} alt="" loading="lazy" decoding="async" />}
      </span>
      <span className="tp-cap" aria-hidden="true">
        <b>{item.title}</b>
        {item.year && <i>{item.year}</i>}
      </span>
      <span className="tp-heart" aria-hidden="true">
        <Heart on={liked} />
      </span>
    </button>
  )
})

/** A title in "your picks": the X takes the like away again. */
const Mine = memo(function Mine({ item, onLike, xLabel }: { item: Item; onLike: Like; xLabel: Key }) {
  const { t } = useI18n()
  return (
    <li className="tp-mine-item">
      <span className="tp-mine-cover" title={item.title}>
        {item.poster ? <img src={thumb(item.poster)} alt="" decoding="async" /> : <span>{item.title.slice(0, 1)}</span>}
      </span>
      <span className="tp-mine-name">{item.title}</span>
      <button type="button" className="tp-mine-x" aria-label={t(xLabel, { title: item.title })} onClick={() => onLike(item, false)}>
        <Icon name="close" size={14} />
      </button>
    </li>
  )
})

// 1000 likes were 1000 list items (each with its own observers) in the switch's first commit: only the stretch
// of the row that is in view is rendered, spacers of the exact width keep the scrollbar and positions true
const MINE_WINDOW = 30
const MINE_EDGE = 8

function MineList({ items, onLike, xLabel = 'taste.remove' }: { items: Item[]; onLike: Like; xLabel?: Key }) {
  const list = useRef<HTMLUListElement>(null)
  const [span, setSpan] = useState<[number, number]>([0, MINE_WINDOW])
  const long = items.length > MINE_WINDOW
  const from = long ? Math.min(span[0], Math.max(0, items.length - MINE_WINDOW)) : 0
  const to = long ? Math.min(items.length, Math.max(span[1], from + MINE_WINDOW)) : items.length
  const onScroll = () => {
    const el = list.current
    const one = el?.querySelector<HTMLElement>('.tp-mine-item')
    if (!el || !one) return
    const step = one.offsetWidth + parseFloat(getComputedStyle(el).columnGap || '0')
    const a = Math.max(0, Math.floor(el.scrollLeft / step) - MINE_EDGE)
    const b = Math.ceil((el.scrollLeft + el.clientWidth) / step) + MINE_EDGE
    const f = a - (a % MINE_EDGE)
    const e = b + MINE_EDGE - (b % MINE_EDGE)
    setSpan((s) => (s[0] === f && s[1] === e ? s : [f, e]))
  }
  return (
    <ul className={`tp-mine-list${long ? ' is-long' : ''}`} ref={list} onScroll={long ? onScroll : undefined}>
      {from > 0 && <li className="tp-mine-gap" aria-hidden="true" style={{ '--k': from } as CSSProperties} />}
      {items.slice(from, to).map((item) => (
        <Mine key={key(item)} item={item} onLike={onLike} xLabel={xLabel} />
      ))}
      {to < items.length && <li className="tp-mine-gap" aria-hidden="true" style={{ '--k': items.length - to } as CSSProperties} />}
    </ul>
  )
}

/** "Kein Interesse": the titles kept out of the recommendations; the X recommends one again. Only once there is one. */
function DismissedList() {
  const { t } = useI18n()
  const { data } = useDismissed()
  const { mutate } = useDismissMutation()
  const free = useCallback<Like>((item) => mutate({ item, dismiss: false }), [mutate])
  if (!data?.length) return null
  return (
    <section className="tp-mine tp-dismissed" aria-labelledby="tp-dismissed-title">
      <div className="tp-mine-head">
        <h2 id="tp-dismissed-title">{t('dismiss.list', { n: data.length })}</h2>
      </div>
      <MineList items={data} onLike={free} xLabel="dismiss.removeLabel" />
    </section>
  )
}

/** The whole catalogue page by page: one type, both types dealt in turn, or the hits of a search. */
function useCatalog(kind: Kind, genre: Partial<Record<MediaType, number>> | null, years: Years | null, q: string) {
  return useInfiniteQuery({
    queryKey: ['taste-catalog', kind, genre, years, q],
    initialPageParam: 1,
    staleTime: 10 * 60_000,
    placeholderData: keepPreviousData,
    queryFn: async ({ pageParam }): Promise<Chunk> => {
      if (q) {
        const r = await api.search(q, pageParam)
        const items = r.results.filter((i) => {
          if (kind !== 'all' && i.type !== kind) return false
          if (!years) return true
          const y = Number(i.year)
          return y >= years[0] && y <= years[1]
        })
        return { items, page: pageParam, more: pageParam < Math.min(r.total_pages, LAST_SEARCH_PAGE) }
      }
      const types = (kind === 'all' ? (['movie', 'tv'] as MediaType[]) : [kind]).filter((ty) => !genre || genre[ty] !== undefined)
      const pages = await Promise.all(
        types.map((ty) => api.list(ty, 'popular', pageParam, genre ? (genre[ty] ?? null) : null, undefined, years ?? undefined)),
      )
      const items: Item[] = []
      const longest = Math.max(0, ...pages.map((p) => p.results.length))
      for (let n = 0; n < longest; n++)
        for (const p of pages) {
          const it = p.results[n]
          if (it) items.push(it)
        }
      return { items, page: pageParam, more: pages.length > 0 && pages.every((p) => pageParam < Math.min(p.total_pages, LAST_PAGE)) }
    },
    getNextPageParam: (last) => (last.more ? last.page + 1 : undefined),
  })
}

/** Genre chips: one type's genres, or for both types every name once with the id each type uses for it. */
function useGenreChips(kind: Kind) {
  const movie = useQuery({ queryKey: ['genres', 'movie'], queryFn: () => api.genres('movie'), staleTime: Infinity })
  const tv = useQuery({ queryKey: ['genres', 'tv'], queryFn: () => api.genres('tv'), staleTime: Infinity })
  return useMemo(() => {
    const out = new Map<string, Partial<Record<MediaType, number>>>()
    const add = (ty: MediaType, list?: { id: number; name: string }[]) => {
      for (const g of list ?? []) out.set(g.name, { ...out.get(g.name), [ty]: g.id })
    }
    if (kind !== 'tv') add('movie', movie.data)
    if (kind !== 'movie') add('tv', tv.data)
    return [...out.entries()].map(([name, ids]) => ({ name, ids })).sort((a, b) => a.name.localeCompare(b.name))
  }, [kind, movie.data, tv.data])
}

/** Removes every like at once (after asking). */
function useClearLikes() {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: (items: Item[]) => Promise.all(items.map((i) => api.likeRemove(i.type, i.id))),
    onMutate: async () => {
      await qc.cancelQueries({ queryKey: ['likes'] })
      const prev = qc.getQueryData<Item[]>(['likes'])
      qc.setQueryData<Item[]>(['likes'], [])
      return { prev }
    },
    onError: (_e, _v, ctx) => {
      if (ctx?.prev) qc.setQueryData(['likes'], ctx.prev)
    },
    onSettled: () => {
      void qc.invalidateQueries({ queryKey: ['likes'] })
      void qc.invalidateQueries({ queryKey: ['recommendations'] })
    },
  })
}

/** Cards lean towards the mouse like everywhere else; the whole card is the button, so it leans fully. */
function useLean() {
  const cur = useRef<HTMLElement | null>(null)
  const off = () => {
    if (cur.current) tiltRelease(cur.current)
    cur.current = null
  }
  const move = (e: ReactPointerEvent<HTMLElement>) => {
    if (e.pointerType !== 'mouse' || !canTilt()) return off()
    const card = (e.target as Element).closest<HTMLElement>('.tp-card')
    if (card !== cur.current) off()
    cur.current = card
    if (card) tiltMove(card, e.clientX, e.clientY, { max: 8, grow: 0.04, img: card.querySelector<HTMLElement>('img') })
  }
  return { onPointerMove: move, onPointerLeave: off }
}

export default function Taste() {
  const { t } = useI18n()
  useTitle(t('taste.adjust'))
  const likes = useLikes()
  const clear = useClearLikes()
  const [asking, setAsking] = useState(false)
  const [text, setText] = useState('')
  const [q, setQ] = useState('')
  const [kind, setKind] = useState<Kind>('all')
  const [genre, setGenre] = useState<string | null>(null)
  const [years, setYears] = useState<Years | null>(null)
  const tools = useRef<HTMLDivElement>(null)
  const more = useRef<HTMLDivElement>(null)
  const near = useRef(false)
  const pull = useRef(() => {})
  const lean = useLean()

  useEffect(() => {
    const id = window.setTimeout(() => setQ(text.trim()), 250)
    return () => window.clearTimeout(id)
  }, [text])

  const chips = useGenreChips(kind)
  const ids = q ? null : (chips.find((c) => c.name === genre)?.ids ?? null)
  const cat = useCatalog(kind, ids, years, q)

  const items = useMemo(() => {
    const seen = new Set<string>()
    const out: Item[] = []
    for (const page of cat.data?.pages ?? [])
      for (const it of page.items) {
        if (seen.has(key(it))) continue
        seen.add(key(it))
        out.push(it)
      }
    return out
  }, [cat.data])
  // 80+ covers in one commit were a 190 ms task at 4x CPU: the first ones at once, the rest frame by frame;
  // the grid starts below the picks and filters, so one step of 12 covers already fills what the first frame shows
  const rows = useGrowing(items.length, `${kind}:${genre}:${years?.[0]}:${q}`, 12)
  const grown = rows >= items.length

  // More pages while the end of the grid is near; also when a page brought nothing new into view.
  useEffect(() => {
    pull.current = () => {
      if (near.current && grown && cat.hasNextPage && !cat.isFetching) void cat.fetchNextPage()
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
      { rootMargin: '0px 0px 1400px 0px' },
    )
    io.observe(el)
    return () => io.disconnect()
  }, [])

  // a new filter starts at the top of the grid, not somewhere deep in the old list
  const first = useRef(true)
  useEffect(() => {
    if (first.current) {
      first.current = false
      return
    }
    const el = tools.current
    if (el && el.getBoundingClientRect().top < 0) el.scrollIntoView({ block: 'start' })
  }, [kind, genre, years, q])

  const picked = likes.data ?? []
  const n = picked.length
  const likedKeys = useMemo(() => new Set((likes.data ?? []).map(key)), [likes.data])
  const like = useLikeMutation()
  const onLike = useRef<Like>(() => {})
  onLike.current = (item, on) => like.mutate({ item, like: on })
  const stableLike = useCallback<Like>((item, on) => onLike.current(item, on), [])

  return (
    <div className="tp">
      <header className="tp-head">
        <h1>{t('taste.pickTitle')}</h1>
        <p>{t('taste.pickText')}</p>
        <p className="tp-note">
          <Heart on />
          {t('taste.note')}
        </p>
      </header>

      <section className="tp-mine" aria-labelledby="tp-mine-title">
        <div className="tp-mine-head">
          <h2 id="tp-mine-title">{t('taste.yours', { n })}</h2>
          {n > 0 &&
            (asking ? (
              <span className="tp-ask" role="group" aria-label={t('taste.clearAsk', { n })}>
                <span>{t('taste.clearAsk', { n })}</span>
                <button
                  type="button"
                  className="btn btn-primary btn-s"
                  onClick={() => {
                    clear.mutate(picked)
                    setAsking(false)
                  }}
                >
                  {t('taste.clearYes')}
                </button>
                <button type="button" className="btn btn-glass btn-s" onClick={() => setAsking(false)}>
                  {t('common.cancel')}
                </button>
              </span>
            ) : (
              <button type="button" className="btn btn-glass btn-s" onClick={() => setAsking(true)}>
                <Icon name="trash" size={14} />
                {t('taste.clear')}
              </button>
            ))}
        </div>
        {n > 0 ? (
          <MineList items={picked} onLike={stableLike} />
        ) : (
          <p className="tp-mine-empty">{likes.isPending ? ' ' : t('taste.emptyPicks')}</p>
        )}
      </section>

      <DismissedList />

      <div className="tp-tools" ref={tools}>
        <div className="tp-tools-row">
          <label className="tp-search">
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
          <div className="tp-seg" role="group" aria-label={t('taste.catalog')}>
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
        <div className="tp-chips" role="group" aria-label={t('taste.decade')}>
          <button type="button" className="tp-chip" aria-pressed={years === null} onClick={() => setYears(null)}>
            {t('taste.allYears')}
          </button>
          {DECADES.map((d) => (
            <button key={d[0]} type="button" className="tp-chip" aria-pressed={years?.[0] === d[0]} onClick={() => setYears(d)}>
              {d[0] === 1900 ? t('taste.older') : t('taste.decadeN', { n: String(d[0]) })}
            </button>
          ))}
        </div>
        {!q && chips.length > 0 && (
          <div className="tp-chips" role="group" aria-label={t('taste.allGenres')}>
            <button type="button" className="tp-chip" aria-pressed={genre === null} onClick={() => setGenre(null)}>
              {t('taste.allGenres')}
            </button>
            {chips.map((g) => (
              <button key={g.name} type="button" className="tp-chip" aria-pressed={genre === g.name} onClick={() => setGenre(g.name)}>
                {g.name}
              </button>
            ))}
          </div>
        )}
      </div>

      <section className={`tp-cat${cat.isPlaceholderData ? ' is-stale' : ''}`} aria-label={q ? t('taste.results', { q }) : t('taste.catalog')}>
        {q && <h2 className="tp-cat-title">{t('taste.results', { q })}</h2>}
        {cat.isError && items.length === 0 ? (
          <ErrorState error={cat.error} onRetry={() => void cat.refetch()} />
        ) : cat.isPending ? (
          <div className="tp-grid" aria-hidden="true">
            {GHOSTS.map((g) => (
              <span key={g} className="tp-card is-ghost" />
            ))}
          </div>
        ) : items.length === 0 && !cat.hasNextPage ? (
          <p className="tp-empty">
            <strong>{t('search.noneTitle')}</strong>
            {q && <span>{t('search.noneText', { q })}</span>}
          </p>
        ) : (
          <div className="tp-grid" {...lean}>
            {items.slice(0, rows).map((item) => (
              <Card key={key(item)} item={item} liked={likedKeys.has(key(item))} onLike={stableLike} />
            ))}
            {cat.isFetchingNextPage && GHOSTS.slice(0, 6).map((g) => <span key={g} className="tp-card is-ghost" aria-hidden="true" />)}
          </div>
        )}
        <div ref={more} className="tp-more" aria-hidden="true" />
      </section>
    </div>
  )
}
