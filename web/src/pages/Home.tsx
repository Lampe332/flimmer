import { useEffect, useMemo, useState, type ReactNode } from 'react'
import { useQuery } from '@tanstack/react-query'
import { Link } from 'react-router'
import Billboard from '../components/Billboard'
import Finale from '../components/Finale'
import GenreTiles from '../components/GenreTiles'
import Mosaic from '../components/Mosaic'
import PhoneSpotlight from '../components/PhoneSpotlight'
import Hero, { HeroSkeleton } from '../components/Hero'
import LazySlot from '../components/LazySlot'
import Icon from '../components/Icon'
import PosterCard, { TopCard, useFocusReturn, WideCard, WideSkeletons } from '../components/PosterCard'
import Row from '../components/Row'
import { CardSkeletons, ErrorState } from '../components/States'
import { TASTE_PATH, TasteBanner, useTasteLater } from '../components/Taste'
import { ContinueCard, FreeCard, NewEpisodeCard, SoonCard, useContinueShelf } from '../components/WatchCards'
import { WhatToWatchButton, WhatToWatchStrip } from '../components/WhatToWatch'
import { useI18n } from '../i18n'
import { bindAmbient } from '../lib/ambient'
import { api, type Item, type MediaType } from '../lib/api'
import { extra, type CalendarEntry, type FreeHit } from '../lib/extra'
import { remixForYou, useRecommendations } from '../lib/likes'
import { useCoarse, useIsPhone } from '../lib/platform'
import { usePrefs, type HomeRow } from '../lib/prefs'
import { useContinue, useNewEpisodes } from '../lib/progress'
import { useSeen } from '../lib/seen'
import { cardTilt } from '../lib/tilt'
import { PressArea } from '../phone/home-press'

/** Shelf look: the day's top ten with their place, landscape backdrops or posters, mixed so the page has rhythm. */
type Look = 'top' | 'wide' | 'poster'
type ListKind = Parameters<typeof api.list>[1]

const id = (i: Item) => `${i.type}-${i.id}`

function cards(look: Look, items: Item[]) {
  if (look === 'top')
    return items
      .filter((i) => i.backdrop)
      .slice(0, 10)
      .map((item, n) => <TopCard key={id(item)} item={item} rank={n + 1} />)
  if (look === 'wide') return items.filter((i) => i.backdrop).map((item) => <WideCard key={id(item)} item={item} />)
  return items.filter((i) => i.poster).map((item) => <PosterCard key={id(item)} item={item} />)
}

function More({ to }: { to: string }) {
  const { t } = useI18n()
  return (
    <Link to={to} className="row-more">
      {t('home.all')}
      <Icon name="right" size={14} />
    </Link>
  )
}

type ShelfProps = { title: string; look: Look; items: Item[] | undefined; more?: string; action?: ReactNode; reco?: boolean; dismiss?: boolean }

function Shelf({ title, look, items, more, action, reco, dismiss }: ShelfProps) {
  const shown = items && cards(look, items)
  if (shown && shown.length === 0) return null
  return (
    <Row title={title} look={look} reco={reco} dismiss={dismiss} action={action ?? (more ? <More to={more} /> : undefined)}>
      {shown ?? (look === 'poster' ? <CardSkeletons count={8} /> : <WideSkeletons />)}
    </Row>
  )
}

type ListProps = { title: string; type: MediaType; list: ListKind; genre?: number; look: Look; more?: string }

/** A shelf with a list of its own: it is fetched when the shelf comes near the window. */
function ListShelf({ title, type, list, genre, look, more }: ListProps) {
  const [ref, seen] = useSeen<HTMLDivElement>()
  const q = useQuery({
    queryKey: ['home-list', type, list, genre ?? null],
    queryFn: () => api.list(type, list, 1, genre ?? null),
    enabled: seen,
    staleTime: 10 * 60_000,
  })
  if (q.isError || q.data?.results.length === 0) return null
  return (
    <div ref={ref} className="shelf-slot">
      <Shelf title={title} look={look} items={q.data?.results} more={more} />
    </div>
  )
}

const SOON_DAYS = 14

/** Both lists below are asked for once the first screen stands, so their shelves have their size before anyone gets there. */
const EXTRA = { staleTime: 30 * 60_000, retry: false } as const

/** What comes out in the next two weeks of the titles the viewer follows, one entry per title. */
function useSoon(enabled: boolean): { entry: CalendarEntry; date: string }[] {
  // 'sv' writes the viewer's own date as YYYY-MM-DD
  const from = new Date().toLocaleDateString('sv')
  const q = useQuery({ queryKey: ['calendar', from, SOON_DAYS], queryFn: () => extra.calendar(from, SOON_DAYS), enabled, ...EXTRA })
  return useMemo(() => {
    const known = new Set<string>()
    const list: { entry: CalendarEntry; date: string }[] = []
    for (const day of q.data?.days ?? [])
      for (const entry of day.entries) {
        if (known.has(id(entry.item)) || !(entry.item.backdrop ?? entry.still)) continue
        known.add(id(entry.item))
        list.push({ entry, date: day.date })
      }
    return list.slice(0, 20)
  }, [q.data])
}

/** Films the public broadcasters show for free, only those the server knows as a title. */
function useFreeFilms(enabled: boolean): { hit: FreeHit; item: Item }[] {
  const q = useQuery({ queryKey: ['free-browse', 'film', 'home'], queryFn: () => extra.freeBrowse('film'), enabled, ...EXTRA })
  return useMemo(() => {
    const known = new Set<string>()
    const list: { hit: FreeHit; item: Item }[] = []
    for (const hit of q.data?.results ?? []) {
      const item = hit.item
      if (!item?.backdrop || known.has(id(item))) continue
      known.add(id(item))
      list.push({ hit, item })
    }
    return list.slice(0, 20)
  }, [q.data])
}

/** How many titles the last visit had to continue: that shelf holds its room before the list is there. */
const HAD = 'flimmer.home.continue'
const had = (): number | null => {
  try {
    const v = localStorage.getItem(HAD)
    return v === null ? null : Number(v) || 0
  } catch {
    return null
  }
}

/** Rows that start inside the first screen are built at once; the others are built when they come near. */
const EAGER_ROWS = 2

/** One genre as a shelf; the heading is the genre's name from the server, in the app's language. */
function GenreShelf({ type, genre, look }: { type: MediaType; genre: number; look: Look }) {
  const { t } = useI18n()
  const genres = useQuery({ queryKey: ['genres', type], queryFn: () => api.genres(type), staleTime: Infinity })
  const name = genres.data?.find((g) => g.id === genre)?.name
  // while the genre names load, the shelf already holds its room, so nothing below it jumps
  if (!genres.data) return (
    <div className="shelf-slot">
      <Shelf title={' '} look={look} items={undefined} />
    </div>
  )
  if (!name) return null
  const page = type === 'movie' ? '/filme' : '/serien'
  return (
    <ListShelf
      title={`${t(type === 'movie' ? 'nav.movies' : 'nav.tv')}: ${name}`}
      type={type}
      list="popular"
      genre={genre}
      look={look}
      more={`${page}?genre=${genre}`}
    />
  )
}

/** Titles for the taste picker: the home lists dealt in turn, each title once. */
function pool(lists: Item[][]): Item[] {
  const out: Item[] = []
  const seen = new Set<string>()
  const longest = Math.max(0, ...lists.map((l) => l.length))
  for (let n = 0; n < longest; n++)
    for (const l of lists) {
      const it = l[n]
      if (!it?.poster || seen.has(id(it))) continue
      seen.add(id(it))
      out.push(it)
    }
  return out.slice(0, 36)
}

/** On a tablet holding a cover opens the same sheet as on the phone. */
export default function Home() {
  const phone = useIsPhone()
  const touch = useCoarse()
  const { data } = useContinue()
  if (phone || !touch) return <HomePage />
  return (
    <PressArea entries={data} className="press-area">
      <HomePage />
    </PressArea>
  )
}

function HomePage() {
  useFocusReturn()
  const { t } = useI18n()
  const phone = useIsPhone()
  const prefs = usePrefs()
  const { data, error, refetch } = useQuery({ queryKey: ['home'], queryFn: api.home })
  const watching = useContinue()
  const fresh = useNewEpisodes()
  const { shown: going, remove } = useContinueShelf(watching.data)
  const [before] = useState(had)
  const reco = useRecommendations()
  const [later, setLater] = useTasteLater()
  const [waited, setWaited] = useState(false)
  useEffect(() => {
    const t = window.setTimeout(() => setWaited(true), 1500)
    return () => window.clearTimeout(t)
  }, [])
  const soon = useSoon(waited)
  const free = useFreeFilms(waited)
  const count = watching.data?.length
  useEffect(() => {
    if (count === undefined) return
    try {
      localStorage.setItem(HAD, String(count))
    } catch {
      // private window: the shelf comes without its placeholder
    }
  }, [count])

  if (error) return <ErrorState error={error} onRetry={() => void refetch()} />

  const staged = data?.trending.filter((i) => i.backdrop) ?? []
  const picks = data ? pool([data.popular_movies, data.popular_tv, data.top_rated_movies, data.top_rated_tv]) : []
  const forYou = reco.data?.rows.find((r) => r.kind === 'for_you')
  const likedUnwatched = reco.data?.rows.find((r) => r.kind === 'liked_unwatched')
  const because = reco.data?.rows.filter((r) => r.kind === 'because').slice(0, 2) ?? []
  const spotA = staged[6] ?? data?.popular_movies.find((i) => i.backdrop)
  const spotB = data?.top_rated_tv.find((i) => i.backdrop && i.overview) ?? staged[7]
  // The taste banner stands above the shelves, so they wait until it is known whether it shows (at most 1.5 s):
  // shelves drawn before it would be pushed down. "Continue watching" is above it and waits for nothing.
  const hold = (reco.isPending && !waited) || (!data && !!reco.data?.needs_onboarding && !later)
  // the viewer's own order and the rows switched off (Settings, General); the default is the order below
  const order = prefs.homeRows
  const hidden = new Set(prefs.homeHidden)
  const visible = order.filter((r) => !hidden.has(r))
  const lead = visible[0] === 'continue'
  // a first visit cannot know whether that shelf comes: nothing is drawn below the hero until it does
  const blank = lead && before === null && watching.isPending && !waited
  const rows: Record<HomeRow, ReactNode> = {
    continue: going ? (
      going.length > 0 && (
        <div className="shelf-slot resume">
          <Row title={t('home.continue')}>
            {going.map((c) => (
              <ContinueCard key={id(c.item)} entry={c} onRemove={() => remove(c.item)} />
            ))}
          </Row>
        </div>
      )
    ) : watching.isPending && !!before ? (
      <div className="shelf-slot resume">
        <Row title={t('home.continue')}>
          {Array.from({ length: Math.min(before, 4) }, (_, n) => (
            <div key={n} className="card card-wide card-resume" aria-hidden="true">
              <div className="card-poster skel" />
            </div>
          ))}
        </Row>
      </div>
    ) : null,
    newEpisodes: fresh.data && fresh.data.length > 0 && (
      <Row title={t('home.newEpisodes')}>
        {fresh.data.map((n) => (
          <NewEpisodeCard key={n.item.id} ep={n} />
        ))}
      </Row>
    ),
    forYou: forYou && forYou.items.length > 0 && (
      <Shelf
        title={t('home.forYou')}
        reco
        dismiss
        look="poster"
        items={forYou.items}
        action={
          <>
            <button
              type="button"
              className={`row-remix${reco.remixing ? ' is-busy' : ''}`}
              onClick={remixForYou}
              aria-label={t('home.remix')}
              aria-busy={reco.remixing}
              title={t('home.remix')}
            >
              <Icon name="refresh" size={16} stroke={2} />
            </button>
            <Link to={TASTE_PATH} className="row-more" data-taste-open>
              {t('taste.adjust')}
              <Icon name="sliders" size={14} />
            </Link>
            <WhatToWatchButton />
          </>
        }
      />
    ),
    likedUnwatched: likedUnwatched && likedUnwatched.items.length > 0 && (
      <Shelf title={t('home.likedUnwatched')} reco look="poster" items={likedUnwatched.items} />
    ),
    soon: soon.length > 0 && (
      <Row title={t('start.soon')} look="wide" action={<More to="/kalender" />}>
        {soon.map((x) => (
          <SoonCard key={id(x.entry.item)} {...x} />
        ))}
      </Row>
    ),
    topMoviesToday: <ListShelf title={t('home.topMoviesToday')} type="movie" list="trending" look="top" />,
    topTvToday: <ListShelf title={t('home.topTvToday')} type="tv" list="trending" look="top" />,
    popularMovies: <Shelf title={t('home.popularMovies')} look="poster" items={data?.popular_movies} more="/filme" />,
    inCinemas: <ListShelf title={t('home.inCinemas')} type="movie" list="now_playing" look="poster" more="/filme?liste=now_playing" />,
    spotA: spotA && <Billboard item={spotA} />,
    popularTv: <Shelf title={t('home.popularTv')} look="poster" items={data?.popular_tv} more="/serien" />,
    free: free.length > 0 && (
      <Row title={t('start.free')} look="wide" action={<More to="/mediathek" />}>
        {free.map((x) => (
          <FreeCard key={x.hit.id} {...x} />
        ))}
      </Row>
    ),
    whatNow: <WhatToWatchStrip />,
    genres: <GenreTiles type="movie" />,
    because: because.map((r) =>
      r.kind === 'because' ? (
        <Shelf key={`${r.seed.type}-${r.seed.id}`} title={t(r.seed.liked ? 'home.because' : 'home.becauseWatched', { title: r.seed.title })} look="wide" items={r.items} dismiss />
      ) : null,
    ),
    sciFi: <GenreShelf type="movie" genre={878} look="wide" />,
    topMovies: <Mosaic title={t('home.topMovies')} items={data?.top_rated_movies} action={<More to="/filme?liste=top_rated" />} />,
    spotB: spotB && <Billboard item={spotB} />,
    onAir: <ListShelf title={t('home.onAir')} type="tv" list="on_the_air" look="poster" more="/serien?liste=on_the_air" />,
    animation: <GenreShelf type="movie" genre={16} look="poster" />,
    topTv: <Shelf title={t('home.topTv')} look="poster" items={data?.top_rated_tv} more="/serien?liste=top_rated" />,
    crime: <GenreShelf type="tv" genre={80} look="wide" />,
    comedy: <GenreShelf type="movie" genre={35} look="wide" />,
  }

  return (
    <div className="home">
      {/* mood light: takes the colour of the hero title or of the card under the mouse (lib/ambient) */}
      <div className="home-ambient" aria-hidden="true" ref={bindAmbient}>
        <i />
        <i />
      </div>
      {/* phones open on a page head and a rail of today's titles instead of the hero (components/PhoneSpotlight) */}
      {phone ? <PhoneSpotlight items={data?.trending} /> : data ? <Hero items={data.trending} /> : <HeroSkeleton />}
      <div className="shelves" ref={cardTilt}>
        {lead && (
          <LazySlot id="continue" eager>
            {rows.continue}
          </LazySlot>
        )}
        {blank ? null : hold ? (
          <div className="shelf-slot" aria-hidden="true">
            <Shelf title={' '} look="poster" items={undefined} />
          </div>
        ) : (
        <>
        {reco.data?.needs_onboarding && !later && picks.length > 0 && (
          <TasteBanner posters={picks.slice(0, 4)} onLater={() => setLater(true)} />
        )}
        {visible
          .slice(lead ? 1 : 0)
          .map((r, n) => (
            <LazySlot key={r} id={r} eager={n < EAGER_ROWS}>
              {rows[r]}
            </LazySlot>
          ))}
        <Finale items={picks}>
          <p className="home-end">
            <Link to={TASTE_PATH} className="row-more" data-taste-open>
              <Icon name="sliders" size={14} />
              {t('taste.adjust')}
            </Link>
          </p>
        </Finale>
        </>
        )}
      </div>
    </div>
  )
}
