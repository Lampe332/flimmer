import { useQuery } from '@tanstack/react-query'
import { useEffect, useRef, useState } from 'react'
import { Link } from 'react-router'
import { useI18n, type Key } from '../i18n'
import { api, type DiscoverSort, type Item, type ListKind, type MediaType } from '../lib/api'
import Billboard from './Billboard'
import Finale from './Finale'
import Icon from './Icon'
import LazySlot from './LazySlot'
import Mosaic from './Mosaic'
import PosterCard, { RankCard, RankSkeletons, TopCard, WideCard, WideSkeletons } from './PosterCard'
import Row from './Row'
import { CardSkeletons } from './States'

/**
 * The overview of Movies and TV shows when no filter is set: a run of different shelves like on Home (top ten,
 * landscape cards, a billboard, mosaics, ranked genre lists) so the page never repeats itself on the way down.
 */
type Look = 'top' | 'wide' | 'poster' | 'rank'
type Src = { list: ListKind; genre?: number; sort?: Exclude<DiscoverSort, 'popular'> }
type Part =
  | { kind: 'row'; src: Src; look: Look; title?: Key }
  | { kind: 'popular' }
  | { kind: 'mosaic'; src: Src; title?: Key; flip?: boolean }
  | { kind: 'bill'; src: Src; pick: number | 'best' }

const PLAN: Record<MediaType, Part[]> = {
  movie: [
    { kind: 'row', src: { list: 'trending' }, look: 'top', title: 'home.topMoviesToday' },
    { kind: 'popular' },
    { kind: 'row', src: { list: 'now_playing' }, look: 'wide', title: 'home.inCinemas' },
    { kind: 'bill', src: { list: 'now_playing' }, pick: 'best' },
    { kind: 'mosaic', src: { list: 'top_rated' }, title: 'home.topMovies' },
    { kind: 'row', src: { list: 'popular', genre: 28 }, look: 'wide' },
    { kind: 'row', src: { list: 'popular', genre: 16, sort: 'new' }, look: 'poster' },
    { kind: 'row', src: { list: 'popular', genre: 18, sort: 'top' }, look: 'rank' },
    { kind: 'bill', src: { list: 'top_rated' }, pick: 5 },
    { kind: 'row', src: { list: 'popular', genre: 35 }, look: 'poster' },
    { kind: 'mosaic', src: { list: 'popular', genre: 878, sort: 'top' }, flip: true },
    { kind: 'row', src: { list: 'popular', genre: 27, sort: 'new' }, look: 'wide' },
    { kind: 'row', src: { list: 'popular', genre: 10749 }, look: 'poster' },
  ],
  tv: [
    { kind: 'row', src: { list: 'trending' }, look: 'top', title: 'home.topTvToday' },
    { kind: 'popular' },
    { kind: 'row', src: { list: 'on_the_air' }, look: 'wide', title: 'home.onAir' },
    { kind: 'bill', src: { list: 'on_the_air' }, pick: 'best' },
    { kind: 'mosaic', src: { list: 'top_rated' }, title: 'home.topTv' },
    { kind: 'row', src: { list: 'popular', genre: 10759 }, look: 'wide' },
    { kind: 'row', src: { list: 'popular', genre: 16, sort: 'new' }, look: 'poster' },
    { kind: 'row', src: { list: 'popular', genre: 18, sort: 'top' }, look: 'rank' },
    { kind: 'bill', src: { list: 'top_rated' }, pick: 5 },
    { kind: 'row', src: { list: 'popular', genre: 35 }, look: 'poster' },
    { kind: 'mosaic', src: { list: 'popular', genre: 80, sort: 'top' }, flip: true },
    { kind: 'row', src: { list: 'popular', genre: 10765, sort: 'new' }, look: 'wide' },
    { kind: 'row', src: { list: 'popular', genre: 9648 }, look: 'poster' },
  ],
}

const id = (i: Item) => `${i.type}-${i.id}`
const key = (type: MediaType, s: Src) => ['home-list', type, s.list, s.genre ?? null, ...(s.sort ? [s.sort] : [])]
const fetcher = (type: MediaType, s: Src) => () => api.list(type, s.list, 1, s.genre ?? null, s.sort)

/** True once the element is within a short distance of the window: a shelf asks for its list only then. */
function useNear<T extends Element>() {
  const ref = useRef<T>(null)
  const [near, setNear] = useState(false)
  useEffect(() => {
    const el = ref.current
    if (!el || near) return
    const io = new IntersectionObserver((e) => e.some((x) => x.isIntersecting) && setNear(true), {
      rootMargin: '320px 0px',
    })
    io.observe(el)
    return () => io.disconnect()
  }, [near])
  return [ref, near] as const
}

function cards(look: Look, items: Item[]) {
  if (look === 'top')
    return items
      .filter((i) => i.backdrop)
      .slice(0, 10)
      .map((item, n) => <TopCard key={id(item)} item={item} rank={n + 1} />)
  if (look === 'rank')
    return items
      .filter((i) => i.poster)
      .slice(0, 10)
      .map((item, n) => <RankCard key={id(item)} item={item} rank={n + 1} />)
  if (look === 'wide') return items.filter((i) => i.backdrop).map((item) => <WideCard key={id(item)} item={item} />)
  return items.filter((i) => i.poster).map((item) => <PosterCard key={id(item)} item={item} />)
}

function wait(look: Look) {
  if (look === 'poster') return <CardSkeletons count={8} />
  if (look === 'rank') return <RankSkeletons />
  return <WideSkeletons />
}

function More({ to }: { to: string }) {
  const { t } = useI18n()
  return (
    <Link to={to} className="row-more" aria-label={t('home.all')}>
      {t('home.all')}
      <Icon name="right" size={14} />
    </Link>
  )
}

/** The heading of a shelf: a fixed text, or the genre's name from the server in the app's language. */
function useHeading(type: MediaType, s: Src, title?: Key) {
  const { t } = useI18n()
  const genres = useQuery({ queryKey: ['genres', type], queryFn: () => api.genres(type), staleTime: Infinity })
  if (title) return t(title)
  const name = genres.data?.find((g) => g.id === s.genre)?.name
  if (!name) return null
  if (s.sort === 'new') return t('browse.newIn', { genre: name })
  if (s.sort === 'top') return t('browse.bestIn', { genre: name })
  return name
}

function moreLink(base: string, s: Src) {
  if (s.genre) return `${base}?genre=${s.genre}${s.sort ? `&sort=${s.sort}` : ''}`
  return `${base}?liste=${s.list === 'popular' ? 'popular' : s.list}`
}

/** `skip`: the title on the page's stage, so it does not turn up again further down. */
type Ctx = { type: MediaType; base: string; skip: string }

function ListRow({ type, base, skip, src, look, title }: Ctx & { src: Src; look: Look; title?: Key }) {
  const [ref, near] = useNear<HTMLDivElement>()
  const heading = useHeading(type, src, title)
  const q = useQuery({ queryKey: key(type, src), queryFn: fetcher(type, src), enabled: near, staleTime: 10 * 60_000 })
  if (q.isError || q.data?.results.length === 0) return null
  const items = q.data?.results.filter((i) => id(i) !== skip)
  return (
    <div ref={ref} className="shelf-slot">
      <Row title={heading ?? ' '} look={look} action={<More to={moreLink(base, src)} />}>
        {items ? cards(look, items) : wait(look)}
      </Row>
    </div>
  )
}

function MosaicSlot({ type, base, src, title, flip }: Ctx & { src: Src; title?: Key; flip?: boolean }) {
  const [ref, near] = useNear<HTMLDivElement>()
  const heading = useHeading(type, src, title)
  const q = useQuery({ queryKey: key(type, src), queryFn: fetcher(type, src), enabled: near, staleTime: 10 * 60_000 })
  if (q.isError) return null
  return (
    <div ref={ref} className={`shelf-slot bw-slot${q.data && heading ? '' : ' is-wait-mosaic'}`}>
      {q.data && heading && (
        <Mosaic title={heading} items={q.data.results} flip={flip} action={<More to={moreLink(base, src)} />} />
      )}
    </div>
  )
}

/** One title across the window. Its list is usually there already from the shelf above (same query). */
function BillSlot({ type, skip, src, pick }: Ctx & { src: Src; pick: number | 'best' }) {
  const [ref, near] = useNear<HTMLDivElement>()
  const q = useQuery({ queryKey: key(type, src), queryFn: fetcher(type, src), enabled: near, staleTime: 10 * 60_000 })
  if (q.isError) return null
  const wide = (q.data?.results ?? []).filter((i) => i.backdrop && i.overview && id(i) !== skip)
  // 'best': the best rated title of a list of new ones, the one most worth the whole window
  const best = pick === 'best' ? [...wide].sort((a, b) => (b.rating ?? 0) - (a.rating ?? 0))[0] : undefined
  const item = best ?? wide[pick === 'best' ? 0 : pick] ?? wide.at(-1)
  return (
    <div ref={ref} className={`shelf-slot bw-slot${item ? '' : ' is-wait-bill'}`}>
      {item && <Billboard item={item} />}
    </div>
  )
}

/** Shelves that start inside the first screen (stage, popular row) are built at once. */
const EAGER_SHELVES = 2

type Props = { type: MediaType; base: string; heading: string; popular: Item[] | undefined; spot: Item | null }

export default function BrowseShelves({ type, base, heading, popular, spot }: Props) {
  const { t } = useI18n()
  const trending = useQuery({
    queryKey: key(type, { list: 'trending' }),
    queryFn: fetcher(type, { list: 'trending' }),
    enabled: false,
    staleTime: 10 * 60_000,
  })
  const ctx = { type, base, skip: spot ? id(spot) : '' }
  const rest = (popular ?? []).filter((i) => i !== spot)
  // the finale wall: popular and trending titles dealt in turn, each once
  const wall: Item[] = []
  const seen = new Set<string>()
  const lists = [popular ?? [], trending.data?.results ?? []]
  for (let n = 0; n < 20; n++)
    for (const l of lists) {
      const it = l[n]
      if (!it?.poster || seen.has(id(it))) continue
      seen.add(id(it))
      wall.push(it)
    }
  return (
    <>
      {PLAN[type].map((p, n) => {
        if (p.kind === 'popular')
          return (
            <Row
              key={n}
              title={t(type === 'movie' ? 'home.popularMovies' : 'home.popularTv')}
              look="poster"
              action={<More to={`${base}?sort=popular`} />}
            >
              {popular ? cards('poster', rest) : <CardSkeletons count={8} />}
            </Row>
          )
        // shelves below the first screen build their cards only when they come near (cached lists rendered all at once)
        const shelf =
          p.kind === 'row' ? (
            <ListRow {...ctx} src={p.src} look={p.look} title={p.title} />
          ) : p.kind === 'mosaic' ? (
            <MosaicSlot {...ctx} src={p.src} title={p.title} flip={p.flip} />
          ) : (
            <BillSlot {...ctx} src={p.src} pick={p.pick} />
          )
        return (
          <LazySlot key={n} id={`${type}-${n}`} eager={n < EAGER_SHELVES}>
            {shelf}
          </LazySlot>
        )
      })}
      <LazySlot id={`${type}-finale`} eager={false}>
      <Finale items={wall}>
        <p className="home-end">
          <Link to={`${base}?sort=popular`} className="row-more">
            <Icon name="sliders" size={14} />
            {t('browse.browseAll', { heading })}
          </Link>
        </p>
      </Finale>
      </LazySlot>
    </>
  )
}
