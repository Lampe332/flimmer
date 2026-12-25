import { useEffect, useMemo, useState, type ReactNode } from 'react'
import { useQuery } from '@tanstack/react-query'
import { Link } from 'react-router'
import Icon from '../components/Icon'
import { WhatToWatchButton, WhatToWatchStrip } from '../components/WhatToWatch'
import { useFocusReturn } from '../components/PosterCard'
import { ErrorState } from '../components/States'
import { TASTE_PATH, TasteBanner, useTasteLater } from '../components/Taste'
import { useI18n } from '../i18n'
import { api, type Item, type MediaType } from '../lib/api'
import { extra, type CalendarEntry, type FreeHit } from '../lib/extra'
import { remixForYou, useRecommendations } from '../lib/likes'
import { usePrefs, type HomeRow } from '../lib/prefs'
import { useContinue, useNewEpisodes } from '../lib/progress'
import { useSeen } from '../lib/seen'
import { ContinueRow, CoverRow, EpisodeRow, FreeRow, ListShelf, Shelf, SoonRow, SpotCard, SpotRail, uid } from './home-cards'
import GenreGrid from './home-genres'
import { PressArea } from './home-press'
import { PullToRefresh } from './ui'
import './start.css'

/**
 * Which personal rows had content on the last visit. Their room is held while they load only then: a row that will
 * come does not push the page down, and a row that stays empty does not leave a gap.
 */
const HAD = 'hstart.rows'
type Personal = 'continue' | 'newEpisodes' | 'soon' | 'forYou'
const readHad = (): Partial<Record<Personal, boolean>> => {
  try {
    return (JSON.parse(localStorage.getItem(HAD) ?? '{}') as Partial<Record<Personal, boolean>>) ?? {}
  } catch {
    return {}
  }
}

function useHad(now: Record<Personal, boolean | undefined>) {
  // first visit: these two almost always have something
  const [had] = useState(() => ({ continue: true, forYou: true, ...readHad() }))
  const text = JSON.stringify(now)
  useEffect(() => {
    try {
      localStorage.setItem(HAD, JSON.stringify({ ...readHad(), ...(JSON.parse(text) as object) }))
    } catch {
      // private mode: the rows appear when they are loaded
    }
  }, [text])
  return had as Partial<Record<Personal, boolean>>
}

const path = (type: MediaType) => (type === 'movie' ? '/filme' : '/serien')

function GenreShelf({ type, genre }: { type: MediaType; genre: number }) {
  const { t } = useI18n()
  const names = useQuery({ queryKey: ['genres', type], queryFn: () => api.genres(type), staleTime: Infinity })
  const name = names.data?.find((g) => g.id === genre)?.name
  const kind = t(type === 'movie' ? 'nav.movies' : 'nav.tv')
  return <ListShelf type={type} src={{ list: 'popular', genre }} title={name ? `${kind}: ${name}` : kind} more={`${path(type)}?genre=${genre}`} />
}

/** Films the public broadcasters show for free; only hits matched to a title. Without the server's part: no row. */
function FreeShelf() {
  const { t } = useI18n()
  const [ref, near] = useSeen<HTMLDivElement>('900px 0px')
  const q = useQuery({ queryKey: ['free-browse', 'film', 1], queryFn: () => extra.freeBrowse('film'), staleTime: 30 * 60_000, retry: false, enabled: near })
  const ids = new Set<number>()
  const hits = q.data?.results.filter((h): h is FreeHit & { item: Item } => {
    if (!h.item || ids.has(h.item.id)) return false
    ids.add(h.item.id)
    return true
  })
  if (q.isError || hits?.length === 0) return null
  return (
    <div ref={ref} className="pst-slot">
      <Shelf title={t('hstart.free')} more="/mediathek">
        <FreeRow hits={hits} />
      </Shelf>
    </div>
  )
}

const SOON_DAYS = 14

/** What comes out in the next two weeks of the titles the viewer follows, one entry per title. */
function useSoon() {
  // 'sv' writes the viewer's own date as YYYY-MM-DD
  const from = new Date().toLocaleDateString('sv')
  const q = useQuery({ queryKey: ['calendar', from, SOON_DAYS], queryFn: () => extra.calendar(from, SOON_DAYS), staleTime: 30 * 60_000, retry: false })
  const list = useMemo(() => {
    if (!q.data) return undefined
    const known = new Set<string>()
    const out: { entry: CalendarEntry; date: string }[] = []
    for (const day of q.data.days)
      for (const entry of day.entries) {
        if (known.has(uid(entry.item)) || !(entry.item.backdrop ?? entry.still)) continue
        known.add(uid(entry.item))
        out.push({ entry, date: day.date })
      }
    return out.slice(0, 20)
  }, [q.data])
  return { list, loading: q.isPending }
}

export default function PhoneHome() {
  const { t } = useI18n()
  const home = useQuery({ queryKey: ['home'], queryFn: api.home })
  const cont = useContinue()
  const fresh = useNewEpisodes()
  const reco = useRecommendations()
  const soon = useSoon()
  const { homeRows, homeHidden } = usePrefs()
  const [later, setLater] = useTasteLater()
  useFocusReturn()

  const forYou = reco.data?.rows.find((r) => r.kind === 'for_you')?.items
  const liked = reco.data?.rows.find((r) => r.kind === 'liked_unwatched')?.items
  const because = reco.data?.rows.flatMap((r) => (r.kind === 'because' && r.items.length > 0 ? [r] : [])).slice(0, 2) ?? []
  const had = useHad({
    continue: cont.data && cont.data.length > 0,
    newEpisodes: fresh.data && fresh.data.length > 0,
    soon: soon.list && soon.list.length > 0,
    forYou: reco.data && !!forYou?.length,
  })

  const data = home.data
  if (home.isError && !data)
    return (
      <div className="pst-page">
        <ErrorState error={home.error} onRetry={() => void home.refetch()} />
      </div>
    )

  const today = data?.trending.filter((i) => i.backdrop).slice(0, 8)
  const picks = data?.popular_movies.filter((i) => i.backdrop && i.overview) ?? []
  const spotA = picks.find((i) => !today?.some((x) => x.id === i.id))
  const spotB = data?.top_rated_tv.find((i) => i.backdrop && i.overview)

  /** A personal row: its cards, its frames while a row that was there last time loads, or nothing. */
  const personal = (id: Personal, loading: boolean, filled: boolean, row: () => ReactNode) => (filled || (loading && had[id]) ? row() : null)

  const rows: Record<HomeRow, () => ReactNode> = {
    continue: () =>
      personal('continue', cont.isPending, !!cont.data?.length, () => (
        <Shelf title={t('home.continue')}>
          <ContinueRow entries={cont.data} />
        </Shelf>
      )),
    newEpisodes: () =>
      personal('newEpisodes', fresh.isPending, !!fresh.data?.length, () => (
        <Shelf title={t('hstart.newEpisodes')} more="/kalender">
          <EpisodeRow episodes={fresh.data} />
        </Shelf>
      )),
    forYou: () =>
      personal('forYou', reco.isPending, !!forYou?.length, () => (
        <Shelf
          title={t('home.forYou')}
          action={
            <>
              <WhatToWatchButton />
              <button type="button" className={`pst-icon pst-remix${reco.remixing ? ' is-busy' : ''}`} onClick={remixForYou} aria-label={t('home.remix')} aria-busy={reco.remixing}>
                <Icon name="refresh" size={20} />
              </button>
            </>
          }
        >
          <CoverRow items={forYou} />
        </Shelf>
      )),
    free: () => <FreeShelf />,
    soon: () =>
      personal('soon', soon.loading, !!soon.list?.length, () => (
        <Shelf title={t('start.soon')} more="/kalender">
          <SoonRow list={soon.list} />
        </Shelf>
      )),
    whatNow: () => <WhatToWatchStrip />,
    likedUnwatched: () =>
      liked && liked.length > 0 && (
        <Shelf title={t('home.likedUnwatched')}>
          <CoverRow items={liked} />
        </Shelf>
      ),
    topMoviesToday: () => <ListShelf type="movie" src={{ list: 'trending' }} title={t('home.topMoviesToday')} top />,
    topTvToday: () => <ListShelf type="tv" src={{ list: 'trending' }} title={t('home.topTvToday')} top />,
    popularMovies: () => <ListShelf type="movie" src={{ list: 'popular' }} title={t('home.popularMovies')} more="/filme?sort=popular" />,
    inCinemas: () => <ListShelf type="movie" src={{ list: 'now_playing' }} title={t('home.inCinemas')} more="/filme?sort=new" />,
    spotA: () => spotA && <SpotCard item={spotA} blurb />,
    popularTv: () => <ListShelf type="tv" src={{ list: 'popular' }} title={t('home.popularTv')} more="/serien?sort=popular" />,
    genres: () => (
      <Shelf title={t('home.genres')} more="/filme">
        <GenreGrid type="movie" count={6} />
      </Shelf>
    ),
    because: () =>
      because.map((r) => (
        <Shelf key={`${r.seed.type}-${r.seed.id}`} title={t(r.seed.liked ? 'home.because' : 'home.becauseWatched', { title: r.seed.title })}>
          <CoverRow items={r.items} />
        </Shelf>
      )),
    sciFi: () => <GenreShelf type="movie" genre={878} />,
    topMovies: () => <ListShelf type="movie" src={{ list: 'top_rated' }} title={t('home.topMovies')} more="/filme?sort=top" />,
    spotB: () => spotB && <SpotCard item={spotB} blurb />,
    onAir: () => <ListShelf type="tv" src={{ list: 'on_the_air' }} title={t('home.onAir')} more="/serien?sort=new" />,
    animation: () => <GenreShelf type="movie" genre={16} />,
    topTv: () => <ListShelf type="tv" src={{ list: 'top_rated' }} title={t('home.topTv')} more="/serien?sort=top" />,
    crime: () => <GenreShelf type="tv" genre={80} />,
    comedy: () => <GenreShelf type="movie" genre={35} />,
  }

  return (
    <PullToRefresh keys={[['home'], ['continue'], ['new-episodes'], ['home-list']]}>
    <PressArea className="pst-page" entries={cont.data}>
      <section className="pst-shelf" aria-labelledby="pst-today">
        <h1 id="pst-today" className="pst-title">
          {t('home.spotTitle')}
        </h1>
        <SpotRail items={today} />
      </section>
      {reco.data?.needs_onboarding && !later && picks.length > 0 && <TasteBanner posters={picks.slice(0, 4)} onLater={() => setLater(true)} />}
      {homeRows
        .filter((id) => !homeHidden.includes(id))
        .map((id) => (
          <div key={id} className="pst-group">
            {rows[id]()}
          </div>
        ))}
      <Link to={TASTE_PATH} className="pst-taste">
        <Icon name="sliders" size={18} />
        {t('taste.adjust')}
      </Link>
    </PressArea>
    </PullToRefresh>
  )
}
