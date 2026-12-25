import { useQuery } from '@tanstack/react-query'
import { useEffect, useRef, useState } from 'react'
import { Link } from 'react-router'
import { useI18n, type Key } from '../i18n'
import { api, type Item, type ListKind, type MediaType } from '../lib/api'
import { extra, type DiscoverQuery } from '../lib/extra'
import Icon from './Icon'
import LazySlot from './LazySlot'
import PosterCard, { RankCard, RankSkeletons, TopCard, WideCard, WideSkeletons } from './PosterCard'
import Row from './Row'
import { CardSkeletons } from './States'

/** The overview of Filme and Serien while no filter is set: a few shelves, each with a question of its own. */
type Look = 'top' | 'wide' | 'poster' | 'rank'
type Src = { list: ListKind } | { find: DiscoverQuery } | { free: 'film' | 'serie' }
type Part = { id: string; src: Src; look: Look; title: Key; more?: string }

/** Well rated by few: enough votes for the rating to count, too few for a title everybody knows. */
const GEMS: DiscoverQuery = { sort: 'popular', ratingMin: 7.5, votesMin: 50, votesMax: 800 }

const PLAN: Record<MediaType, Part[]> = {
  movie: [
    { id: 'top10', src: { list: 'trending' }, look: 'top', title: 'home.topMoviesToday', more: '/filme?sort=trend' },
    { id: 'new', src: { list: 'now_playing' }, look: 'wide', title: 'home.inCinemas', more: '/filme?sort=new' },
    { id: 'best', src: { list: 'top_rated' }, look: 'rank', title: 'home.topMovies', more: '/filme?sort=top' },
    { id: 'gems', src: { find: GEMS }, look: 'poster', title: 'stoebern.gems' },
    { id: 'short', src: { find: { sort: 'popular', runtimeMax: 90 } }, look: 'wide', title: 'stoebern.short', more: '/filme?laenge=90' },
    { id: 'free', src: { free: 'film' }, look: 'poster', title: 'stoebern.free', more: '/mediathek' },
    { id: 'popular', src: { list: 'popular' }, look: 'poster', title: 'home.popularMovies', more: '/filme?sort=popular' },
  ],
  tv: [
    { id: 'top10', src: { list: 'trending' }, look: 'top', title: 'home.topTvToday', more: '/serien?sort=trend' },
    { id: 'new', src: { list: 'on_the_air' }, look: 'wide', title: 'home.onAir', more: '/serien?sort=new' },
    { id: 'best', src: { list: 'top_rated' }, look: 'rank', title: 'home.topTv', more: '/serien?sort=top' },
    { id: 'gems', src: { find: GEMS }, look: 'poster', title: 'stoebern.gems' },
    { id: 'free', src: { free: 'serie' }, look: 'wide', title: 'stoebern.free', more: '/mediathek' },
    { id: 'popular', src: { list: 'popular' }, look: 'poster', title: 'home.popularTv', more: '/serien?sort=popular' },
  ],
}

const id = (i: Item) => `${i.type}-${i.id}`
const key = (type: MediaType, s: Src) =>
  'list' in s ? ['home-list', type, s.list, null] : 'find' in s ? ['browse-find', type, s.find] : ['browse-free', s.free]
/** The lists share their cache with the start page and the search, so they are kept as the whole page there too. */
type Loaded = Item[] | { results: Item[] }
const itemsOf = (d: Loaded) => (Array.isArray(d) ? d : d.results)
async function load(type: MediaType, s: Src): Promise<Loaded> {
  if ('list' in s) return api.list(type, s.list, 1, null)
  if ('find' in s) return (await extra.discover(type, s.find)).results
  // only films and series matched to a known title: they open the same page as every other card
  const seen = new Set<string>()
  return (await extra.freeBrowse(s.free)).results.flatMap(({ item }) => {
    if (!item || item.type !== type || seen.has(id(item))) return []
    seen.add(id(item))
    return [item]
  })
}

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

/** A shelf the server cannot fill (route missing, too few titles) stays away without a word. */
function Shelf({ type, part, skip }: { type: MediaType; part: Part; skip: string }) {
  const { t } = useI18n()
  const [ref, near] = useNear<HTMLDivElement>()
  const q = useQuery({ queryKey: key(type, part.src), queryFn: () => load(type, part.src), select: itemsOf, enabled: near, staleTime: 10 * 60_000 })
  if (q.isError || (q.data && q.data.length < 4)) return null
  const items = q.data?.filter((i) => id(i) !== skip || part.look === 'top')
  return (
    <div ref={ref} className="shelf-slot">
      <Row title={t(part.title)} look={part.look} action={part.more && <More to={part.more} />}>
        {items ? cards(part.look, items) : wait(part.look)}
      </Row>
    </div>
  )
}

/** Shelves that start inside the first screen are built at once. */
const EAGER_SHELVES = 2

export default function BrowseShelves({ type, spot }: { type: MediaType; spot: Item | null }) {
  return PLAN[type].map((p, n) => (
    <LazySlot key={`${type}-${p.id}`} id={`${type}-${p.id}`} eager={n < EAGER_SHELVES}>
      <Shelf type={type} part={p} skip={spot ? id(spot) : ''} />
    </LazySlot>
  ))
}
