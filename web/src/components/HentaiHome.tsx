import { CatalogArt, ContinueArt } from './HentaiHomeArt'
import { useHomePages } from './HentaiHomePages'
import { HubActions } from './HubActions'
import { hubLink } from '../lib/hentaiApi'
import { isStopped, isOnlineDone } from '../lib/hubMarks'
import { useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { Link, useNavigate } from 'react-router'
import { useI18n } from '../i18n'
import { formatClock, formatRating } from '../lib/format'
import { hentaiApi, catalogImage, isBlocked, localAniId, mediaCover, mediaTags, mediaTitle, tagKey, type Media } from '../lib/hentaiApi'
import { useHentaiPrefs } from '../lib/hentaiPrefs'
import { collectionOf, coverOf, details, groupTitles, play, tagsOf, type Entry } from '../lib/localLibrary'
import { blockedTags, isFav, lastWatched, position, resume, savedAt, share, useMarks } from '../lib/localMarks'
import { bindAmbient } from '../lib/ambient'
import { cardTilt } from '../lib/tilt'
import { useSeen } from '../lib/seen'
import { useFocusReturn } from './PosterCard'
import Spotlight, { SpotlightSkeleton, type Slide } from './HentaiSpotlight'
import { CardSkeletons } from './States'
import { GenreTile, genreTint } from './GenreTiles'
import Icon from './Icon'
import Row from './Row'
import '../hentai-home.css'

export { CatalogArt }

export function SavedProgress({ entries = [], id }: { entries?: Entry[]; id?: number }) {
  const { saved } = useHentaiPrefs()
  useMarks()
  if (!(entries.length && savedAt(entries)) && !saved.some(m => m.id === id)) return null
  const value = entries.length ? share(entries) : 0
  return value > 0 && value < 1
    ? <span className="card-progress"><span style={{ width: value * 100 + '%' }} /></span>
    : null
}

export function HentaiCard({ media, local, entries = local && [local], rank }: {
  media: Media; local?: Entry; entries?: Entry[]; rank?: number
}) {
  const { lang, t } = useI18n()
  const { online } = useHentaiPrefs()
  const year = media.startDate?.year || media.seasonYear
  return (
    <article className={rank ? 'card hc-card hc-ranked' : 'card hc-card'}>
      <Link className="card-link" to={hubLink(media.id)}>
        <div className="card-poster">
          <CatalogArt src={local ? coverOf(local) : online ? mediaCover(media) : undefined} />
          {rank && <span className="hc-rank">{rank}</span>}
          <SavedProgress entries={entries} id={media.id} />
          {local && <span className="hc-local"><Icon name="folder" size={13} />{lang === 'de' ? 'Lokal' : 'Local'}</span>}
        </div>
        <h3 className="card-title">{mediaTitle(media, lang)}</h3>
        <p className="card-meta">
          {year && <span>{year}</span>}
          {!!media.episodes && <span>{t('hstat.epCount', { n: media.episodes })}</span>}
          {!!media.averageScore && <span className="now-rating"><Icon name="star" size={13} />{formatRating(media.averageScore / 10)}</span>}
        </p>
      </Link>
      <HubActions media={media} items={entries} />
    </article>
  )
}

function LocalCard({ entries }: { entries: Entry[] }) {
  const onlineId = useHentaiPrefs().online && localAniId(entries[0]!)
  const { t } = useI18n()
  const first = entries[0]!
  return (
    <article className="card hc-card">
      <Link className="card-link" to={onlineId ? '/hentais/online/' + onlineId : details(first)}>
        <div className="card-poster">
          <CatalogArt src={coverOf(first)} />
          <SavedProgress entries={entries} id={localAniId(first)} />
        </div>
        <h3 className="card-title">{first.title}</h3>
        <p className="card-meta"><span>{first.info.Year}</span><span>{t('hstat.epCount', { n: entries.length })}</span></p>
      </Link>
      <HubActions items={entries} />
    </article>
  )
}

function ContinueCard({ entries }: { entries: Entry[] }) {
  const item = resume(entries)!
  const { t } = useI18n()
  const at = position(item.id)
  return (
    <article className="card card-wide hc-card hc-continue">
      <Link className="card-link" to={play(item)}>
        <div className="card-poster">
          <ContinueArt item={item} />
          <div className="card-wide-text">
            <h3 className="card-title">{item.title}</h3>
            <p className="card-meta"><span>{t('player.episodeN', { e: item.episode })}</span><span>{formatClock(at)} / {formatClock(item.duration)}</span></p>
          </div>
          <span className="card-progress"><span style={{ width: Math.min(100, at / item.duration * 100) + '%' }} /></span>
        </div>
      </Link>
      <HubActions items={entries} continuing />
    </article>
  )
}

function More({ to, label }: { to: string; label: string }) {
  return <Link className="row-more" to={to}>{label}<Icon name="right" size={15} /></Link>
}

export const browseLink = (key: 'genre' | 'tag' | 'year' | 'status' | 'format' | 'sort', value: string) =>
  '/hentais/search?' + new URLSearchParams({ [key]: value })

export function TagLinks({ media, limit }: { media: Media; limit?: number }) {
  const { t } = useI18n()
  const genres = new Set(media.genres)
  const all = mediaTags(media).sort((a, b) => Number(genres.has(b)) - Number(genres.has(a)))
  if (!all.length) return null
  return <ul className="hc-tags" aria-label={t('detail.genres')}>
    {all.slice(0, limit).map(tag => <li key={tag}>
      <Link to={browseLink(genres.has(tag) ? 'genre' : 'tag', tag)}>{tag}</Link>
    </li>)}
  </ul>
}

const palette = [14, 28, 35, 16, 80, 53, 10749, 12, 878, 18]
function Topics({ media, allow }: { media: Media[]; allow: (m: Media) => boolean }) {
  const { lang, t } = useI18n()
  const topics = new Map<string, { genre: boolean; pictures: string[] }>()
  for (const m of media) {
    const src = catalogImage(m.bannerImage) ?? mediaCover(m)
    if (!src) continue
    for (const tag of mediaTags(m)) {
      const row = topics.get(tag) ?? { genre: m.genres.includes(tag), pictures: [] }
      row.pictures.push(src)
      topics.set(tag, row)
    }
  }
  const popular = [...topics].sort((a, b) => Number(b[1].genre) - Number(a[1].genre) || b[1].pictures.length - a[1].pictures.length)
  // Append new topics without changing what the user has already scrolled through.
  const taken = new Set(topics.keys())
  const { entries, tail } = useHomePages({
    sort: 'popular',
    select: page => page.filter(m => {
      if (!allow(m) || !(catalogImage(m.bannerImage) ?? mediaCover(m))) return false
      const tags = mediaTags(m).filter(tag => !taken.has(tag))
      tags.forEach(tag => taken.add(tag))
      return tags.length > 0
    }),
  })
  for (const m of entries) {
    const src = catalogImage(m.bannerImage) ?? mediaCover(m)!
    for (const tag of mediaTags(m)) {
      if (topics.has(tag)) continue
      const row = { genre: m.genres.includes(tag), pictures: [src] }
      topics.set(tag, row)
      popular.push([tag, row])
    }
  }
  if (!popular.length) return null
  const used = new Set<string>()
  return <Row title={lang === 'de' ? 'Genres und Tags entdecken' : 'Explore genres and tags'} look="tiles"
    action={<More to="/hentais/search" label={t('home.all')} />}>
    {popular.map(([tag, data], i) => {
      const picture = data.pictures.find(src => !used.has(src)) ?? data.pictures[i % data.pictures.length]!
      used.add(picture)
      return <GenreTile key={tag} name={tag} tint={genreTint(palette[i % palette.length]!)}
        to={browseLink(data.genre ? 'genre' : 'tag', tag)} quad={[picture]} />
    })}
    {tail}
  </Row>
}

function Rated({ blocked, known }: { blocked: string[]; known: Set<number | undefined> }) {
  const [ref, seen] = useSeen<HTMLDivElement>()
  const { hideWatched } = useHentaiPrefs()
  const { lang, t } = useI18n()
  const { entries, tail, loading, failed } = useHomePages({
    sort: 'score', enabled: seen,
    select: page => page.filter(m => !known.has(m.id) && !isBlocked(m, blocked) && (!hideWatched || !isOnlineDone(m.id)) && !!m.averageScore),
  })
  if (seen && !loading && !failed && !entries.length && !tail) return null
  return <div ref={ref} className="shelf-slot">
    <Row title={lang === 'de' ? 'Am besten bewertet' : 'Top rated'} action={<More to={browseLink('sort', 'score')} label={t('home.all')} />}>
      {!seen || loading ? <CardSkeletons /> : entries.map(media => <HentaiCard key={media.id} media={media} />)}
      {seen && !loading && tail}
    </Row>
  </div>
}

// A stable shuffle per visit. Updating a bookmark must not move the card under the pointer.
function shuffled<T>(source: T[], seed: number) {
  const result = source.slice()
  for (let n = result.length; n > 1; n--) {
    seed = (Math.imul(1664525, seed) + 1013904223) >>> 0
    const j = Math.floor(seed / 4294967296 * n)
    const last = result[n - 1]!
    result[n - 1] = result[j]!
    result[j] = last
  }
  return result
}

function RandomRow({ local, known, fallback, blocked }: {
  local: Entry[][]; known: Set<number | undefined>; fallback: Media[]; blocked: string[]
}) {
  const [ref, seen] = useSeen<HTMLDivElement>()
  const { online, hideWatched } = useHentaiPrefs()
  const de = useI18n().lang === 'de'
  const [seed, setSeed] = useState(() => Math.floor(Math.random() * 4294967296))
  function randomBatch(page: Media[]) {
    const pool = page.filter(m => !known.has(m.id) && !isBlocked(m, blocked))
    const candidates = pool.filter(m => !isOnlineDone(m.id))
    return shuffled(hideWatched || candidates.length ? candidates : pool, seed)
  }
  const feed = useHomePages({ sort: 'popular', start: 2 + seed % 60, enabled: online && seen, select: randomBatch })
  const picks = online ? feed.entries.length ? feed.entries : randomBatch(fallback) : []
  const loading = online && (!seen || feed.loading)
  if (!loading && !picks.length && !local.length) return null
  return <div className="shelf-slot hc-random" ref={ref} aria-busy={loading}>
    <Row title={de ? 'Zufallsauswahl' : 'Random picks'} action={
      <button type="button" className="row-more" disabled={loading} onClick={e => {
        e.currentTarget.closest('.row')?.querySelector('.row-track')?.scrollTo({ left: 0 })
        setSeed(value => (value + 1 + Math.floor(Math.random() * 59)) >>> 0)
      }}><Icon name="refresh" size={16} />{de ? 'Neu mischen' : 'Shuffle'}</button>}>
      {loading ? <CardSkeletons /> : picks.length ? picks.map(m => <HentaiCard key={m.id} media={m} />)
        : shuffled(local, seed).map(g => <LocalCard key={g[0]!.id} entries={g} />)}
      {online && !loading && feed.tail}
    </Row>
  </div>
}

export default function HentaiHome({ items }: { items: Entry[] }) {
  useFocusReturn()
  const { lang, t } = useI18n()
  const de = lang === 'de'
  const { online, favorites, saved, randomRow, hideWatched } = useHentaiPrefs()
  const navigate = useNavigate()
  useMarks()
  const blocked = blockedTags('hentais')
  const block = new Set(blocked.map(tagKey))
  const catalog = useQuery({
    queryKey: ['hentai', 'home'], queryFn: ({ signal }) => hentaiApi.home(signal),
    enabled: online, retry: false, staleTime: 10 * 60_000, refetchOnWindowFocus: false,
  })
  const allowed = (media: Media) => !isBlocked(media, blocked)
  const known = new Set(items.map(localAniId))
  const groups = [...groupTitles(items.filter(item => collectionOf(item) === 'hentais' &&
    !item.genres.some(tag => block.has(tagKey(tag))))).values()]
  const local = groups.sort((a, b) => lastWatched(b) - lastWatched(a))
  const watching = local.filter(g => !isStopped(g) && resume(g))
  const liked = groups.filter(isFav)
  const savedHere = groups.filter(g => savedAt(g) > 0).sort((a, b) => savedAt(b) - savedAt(a))
  const likedOnline = favorites.filter(allowed)
  const savedOnline = saved.filter(allowed)
  const series = new Map(local.map(g => [localAniId(g[0]!), g]))
  const library = new Map(local.map(g => [localAniId(g[0]!), resume(g) ?? g[0]!]))
  const data = online ? catalog.data : undefined
  const visible = (m: Media) => allowed(m) && (!known.has(m.id) || library.has(m.id))
  const recommend = (m: Media) => visible(m) && (!hideWatched || !isOnlineDone(m.id))
  const popular = (data?.popular ?? []).filter(recommend)
  const recent = (data?.recent ?? []).filter(recommend)
  const all = [...new Map([...popular, ...recent].map(m => [m.id, m])).values()]
  const topics = new Set([...liked.flatMap(tagsOf), ...likedOnline.flatMap(mediaTags)].map(tagKey))
  const recommendations = (page: Media[]) => page.filter(m => recommend(m) && !known.has(m.id) && !likedOnline.some(l => l.id === m.id))
    .map(media => ({ media, matches: mediaTags(media).filter(tag => topics.has(tagKey(tag))).length }))
    .filter(pair => pair.matches > 0).sort((a, b) => b.matches - a.matches).map(pair => pair.media)
  // The browse endpoint also includes announcements. Preserve the narrower Home contract.
  const released = (m: Media) => recommend(m) && (m.status === 'RELEASING' || m.status === 'FINISHED')
  const latest = useHomePages({ sort: 'newest', initial: recent, select: page => page.filter(m =>
    released(m) && (m.startDate?.year ?? 0) >= 1950) })
  const ranked = useHomePages({ sort: 'popular', initial: popular, select: page => page.filter(released) })
  const picks = useHomePages({ sort: 'popular', initial: recommendations(all), select: page => recommendations(page.filter(released)) })
  const pool = [...all.filter(m => catalogImage(m.bannerImage)), ...all.filter(m => !catalogImage(m.bannerImage))].slice(0, 6)
  const onlineCard = (m: Media) => <HentaiCard key={m.id} media={m} local={library.get(m.id)} entries={series.get(m.id)} />
  const localCard = (entries: Entry[]) => <LocalCard key={entries[0]!.id} entries={entries} />
  const likedOther = likedOnline.filter(m => visible(m) && !liked.some(g => localAniId(g[0]!) === m.id))
  const savedOther = savedOnline.filter(m => visible(m) && !savedHere.some(g => localAniId(g[0]!) === m.id))
  const loading = online && catalog.isLoading && !all.length
  const slides: Slide[] = pool.length ? pool.map(item => ({ item, entry: library.get(item.id) }))
    : local.slice(0, 6).map(g => ({ entry: resume(g) ?? g[0] }))
  const more = (to: string) => <More to={to} label={t('home.all')} />
  const random = () => {
    const pick = all[Math.floor(Math.random() * all.length)]
    if (pick) void navigate('/hentais/online/' + pick.id)
  }

  return (
    <div className="home hc-home">
      <div className="home-ambient" aria-hidden="true" ref={bindAmbient}><i /><i /></div>
      {loading ? <SpotlightSkeleton /> : !!slides.length && <Spotlight key={all.length ? 'online' : 'local'} slides={slides} />}
      <div className="shelves" ref={cardTilt}>
        {online && !loading && !all.length && <div className="hc-note" role="status">
          {catalog.isError ? de ? 'AniList ist gerade nicht erreichbar.' : 'AniList is currently unavailable.'
            : de ? 'Keine passenden Titel im Katalog.' : 'No matching titles in the catalogue.'}
          {hideWatched && !catalog.isError && <More to="/hentais/search" label={de ? 'Alle Titel durchsuchen' : 'Browse all titles'} />}
          <button className="btn btn-glass btn-s" disabled={catalog.isFetching} onClick={() => void catalog.refetch()}><Icon name="refresh" size={16} />{de ? 'Neu laden' : 'Reload'}</button>
        </div>}
        {!online && <p className="hc-note">{de ? 'Der Online-Katalog ist ausgeschaltet.' : 'The online catalogue is off.'}
          <More to="/hentais/settings" label={de ? 'Einstellungen' : 'Settings'} /></p>}
        {!!watching.length && <Row title={de ? 'Weiterschauen' : 'Continue watching'} look="wide">
          {watching.map(entries => <ContinueCard key={entries[0]!.id} entries={entries} />)}
        </Row>}
        {(loading || !!recent.length) && <Row title={de ? 'Neu erschienen' : 'New releases'} action={more(browseLink('sort', 'newest'))}>
          {loading ? <CardSkeletons /> : latest.entries.map(onlineCard)}
          {!loading && latest.tail}
        </Row>}
        {!!popular.length && <Row title={de ? 'Beliebt auf AniList' : 'Popular on AniList'} action={more(browseLink('sort', 'popular'))}>
          {ranked.entries.map((m, i) => <HentaiCard key={m.id} media={m} rank={i + 1} local={library.get(m.id)} entries={series.get(m.id)} />)}
          {ranked.tail}
        </Row>}
        {!!all.length && <Topics media={all} allow={released} />}
        {!!all.length && !!topics.size && !!picks.entries.length && <Row title={de ? 'Passend zu deinen Favoriten' : 'Based on your favourites'}>
          {picks.entries.map(onlineCard)}{picks.tail}
        </Row>}
        {online && !!data && <Rated blocked={blocked} known={known} />}
        {!!(liked.length + likedOther.length) && <Row title={de ? 'Favoriten' : 'Favourites'} action={more('/hentais/favorites')}>
          {likedOther.map(onlineCard)}{liked.map(localCard)}
        </Row>}
        {!!(savedHere.length + savedOther.length) && <Row title={de ? 'Merkliste' : 'Watchlist'} action={more('/hentais/watchlist')}>
          {savedOther.map(onlineCard)}{savedHere.map(localCard)}
        </Row>}
        {!!local.length && <Row title={de ? 'Auf diesem PC' : 'On this PC'} action={more('/hentais/local')}>
          {local.map(localCard)}
        </Row>}
        {randomRow && !loading && <RandomRow local={local} known={known} fallback={all} blocked={blocked} />}
        {!!all.length && <p className="home-end"><button className="btn btn-glass" onClick={random}>
          <Icon name="refresh" size={16} />{de ? 'Zufälliger Online-Titel' : 'Random online title'}
        </button></p>}
      </div>
    </div>
  )
}
