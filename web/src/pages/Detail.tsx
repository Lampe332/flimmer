import { lazy, Suspense, useLayoutEffect, useRef, useState } from 'react'
import { useQuery, useQueryClient, type QueryClient } from '@tanstack/react-query'
import { Link, useNavigate, useParams, useSearchParams } from 'react-router'
import EpisodeList, { MenuButton, useSeasonMark, type MenuEntry } from '../components/EpisodeList'
import { channelName } from '../components/free/channels'
import Icon from '../components/Icon'
import LikeButton from '../components/LikeButton'
import { DismissNote } from '../components/DismissChip'
import PersonPanel, { usePersonOpener } from '../components/PersonPanel'
import PosterCard from '../components/PosterCard'
import Row from '../components/Row'
import SaveButton from '../components/SaveButton'
import SeasonTabs from '../components/SeasonTabs'
import { StageImg, StageTitle } from '../components/Stage'
import { ErrorState } from '../components/States'
import { localeOf, useI18n, type Key } from '../i18n'
import { api, isMediaType, playPath, type Item, type MediaType } from '../lib/api'
import { useToggleDismiss } from '../lib/dismiss'
import { extra, type FreeHit, type Service } from '../lib/extra'
import { usePrefs } from '../lib/prefs'
import { torrentApi, torrentPlayPath } from '../lib/torrents'
import { formatRating, formatRuntime } from '../lib/format'
import { epCode, remaining, resumeTarget, useMarkTitle, useProgress } from '../lib/progress'
import { useIsPhone, useIsTablet, useTabletWide } from '../lib/platform'
import { useTitle } from '../lib/title'
import NotFound from './NotFound'

/** The season a series starts with: the first numbered one. Specials (season 0) only when nothing else exists. */
const firstNumbered = (seasons: { season_number: number }[]) =>
  (seasons.find((s) => s.season_number >= 1) ?? seasons[0])?.season_number

const TrailerModal = lazy(() => import('../components/TrailerModal'))
const DownloadDialog = lazy(() => import('../components/DownloadDialog'))
const AddToList = lazy(() => import('../components/AddToList'))

/** A title some list already loaded (home, browse, search, history): its picture and name fill the stage while the
    details are still on their way, so a slow first fetch never leaves a grey outline on an empty night. */
function findItem(v: unknown, type: string, id: number, depth: number): Item | null {
  if (!v || typeof v !== 'object' || depth > 5) return null
  if (Array.isArray(v)) {
    for (const x of v) {
      const hit = findItem(x, type, id, depth + 1)
      if (hit) return hit
    }
    return null
  }
  const o = v as Record<string, unknown>
  if (o.id === id && o.type === type && typeof o.title === 'string' && typeof o.backdrop === 'string' && o.backdrop) {
    return o as unknown as Item
  }
  for (const k in o) {
    const hit = typeof o[k] === 'object' ? findItem(o[k], type, id, depth + 1) : null
    if (hit) return hit
  }
  return null
}
const cachedItem = (qc: QueryClient, type: string, id: number) => {
  for (const q of qc.getQueryCache().getAll()) {
    if (q.queryKey[0] === 'title') continue
    const hit = findItem(q.state.data, type, id, 0)
    if (hit) return hit
  }
  return null
}

export default function Detail() {
  const { type, id: idRaw } = useParams()
  const id = Number(idRaw)
  const valid = isMediaType(type) && Number.isInteger(id) && id > 0
  const [params, setParams] = useSearchParams()
  const [trailer, setTrailer] = useState(false)
  const [download, setDownload] = useState(false)
  const { t, lang } = useI18n()
  const openPerson = usePersonOpener()
  const phone = useIsPhone()
  const tablet = useIsTablet()
  const wide = useTabletWide()
  const navigate = useNavigate()
  const qc = useQueryClient()
  const [lists, setLists] = useState(false)

  const q = useQuery({
    queryKey: ['title', type, id],
    queryFn: () => api.title(type as 'movie' | 'tv', id),
    enabled: valid,
    // offline the fetch fails at once and shows the error with retry, instead of a silently paused query
    networkMode: 'always',
  })

  const progress = useProgress(type as 'movie' | 'tv', id, valid)
  const markTitle = useMarkTitle(type as MediaType, id)
  const { dismissed, toggle: toggleDismiss } = useToggleDismiss(q.data)
  useTitle(q.data?.title)
  // A finished download of this title (or of the episode "continue" points at) plays from the disk, offline.
  const loaded = q.data
  const localEp = loaded?.type === 'tv' ? (resumeTarget(progress.data ?? [], loaded.seasons) ?? { s: firstNumbered(loaded.seasons) ?? 1, e: 1 }) : null
  const local = useQuery({
    queryKey: ['local-file', type, id, localEp?.s, localEp?.e],
    queryFn: () => torrentApi.local(type as MediaType, id, localEp?.s, localEp?.e),
    enabled: valid && !!loaded,
    retry: false,
  })
  const localFile = local.data?.completed ? local.data : undefined
  const playCls = 'btn btn-primary btn-lg dt-play'
  // One play button: with a finished download it plays the file on disk (same episode the button names).
  const playTo = (stream: string) => (localFile ? torrentPlayPath(localFile.torrent_id, localFile.file) : stream)

  if (!valid) return <NotFound />
  if (q.error) return <ErrorState error={q.error} onRetry={() => void q.refetch()} page />
  if (q.isPending) {
    const seen = cachedItem(qc, type, id)
    return <DetailSkeleton tv={type === 'tv'} label={t('common.loading')} seen={seen} />
  }

  const d = q.data
  const rating = formatRating(d.rating)
  const runtime = formatRuntime(d.runtime)
  const firstSeason = firstNumbered(d.seasons)
  const rows = progress.data ?? []
  const movieRow = d.type === 'movie' ? rows[0] : undefined
  const movieResume = movieRow && !movieRow.finished && movieRow.position >= 30 ? movieRow : undefined
  const tvResume = d.type === 'tv' ? resumeTarget(rows, d.seasons) : null
  const tvStarted = tvResume?.row && !tvResume.row.finished && tvResume.row.position >= 30 ? tvResume.row : undefined
  // No parameter means "nothing chosen": Number(null) is 0 and would pick the specials (season 0).
  const seasonRaw = params.get('staffel')?.trim() ?? ''
  const seasonParam = /^\d+$/.test(seasonRaw) ? Number(seasonRaw) : undefined
  const hasSeason = (n: number | undefined) => d.seasons.some((s) => s.season_number === n)
  // Without a chosen season, open the one "continue watching" continues in.
  const season = hasSeason(seasonParam) ? seasonParam : hasSeason(tvResume?.s) ? tvResume?.s : firstSeason
  // Marking moves "continue watching" on: keep the season in view, so the same button undoes the mark.
  const pinSeason = () => {
    if (season !== undefined && seasonParam !== season) setParams({ staffel: String(season) }, { replace: true })
  }
  const browse = d.type === 'movie' ? '/filme' : '/serien'
  const seasonInfo = d.seasons.find((s) => s.season_number === season)
  const showOriginal = !!d.original_title && d.original_title !== d.title
  const numbered = d.seasons.filter((s) => s.season_number >= 1)
  // Specials are not a season: count the numbered ones (all of them only when nothing else exists).
  const seasonCount = numbered.length || d.seasons.length
  // Watched as a whole: the movie finished, or every aired episode of the show (nothing left to resume).
  const anySeen = (progress.data ?? []).some((r) => r.finished)
  const titleSeen = d.type === 'movie' ? anySeen : anySeen && !resumeTarget(progress.data ?? [], d.seasons)
  const episodeTotal = numbered.reduce((n, s) => n + (s.episode_count || 0), 0)
  // About card: TMDB's facts in the app's language; whatever TMDB does not know stays out.
  const f = d.facts ?? {}
  const locale = localeOf(lang)
  const statusKey = f.status ? STATUS[f.status] : undefined
  const spoken = (f.spoken_languages ?? []).filter((l) => l !== f.original_language)
  const set = f.collection
  const setParts = set?.parts ?? []
  const people = (
    [
      [t('detail.crewDirector'), f.directors],
      [t('detail.crewWriter'), f.writers],
      [t('detail.crewCreator'), f.creators],
      [t('detail.crewNetwork'), f.networks],
      [t('detail.crewStudio'), f.studios],
    ] as [string, string[] | undefined][]
  ).filter((p): p is [string, string[]] => !!p[1]?.length)

  const titleEl = (
    <h1 className={`dt-title${d.logo_path ? ' has-logo' : ''}`}>
      <StageTitle item={d} />
    </h1>
  )
  const factsEl = (
    <ul className="tt-facts">
      {d.year && <li>{d.year}</li>}
      {runtime && <li>{d.type === 'tv' ? t('detail.perEpisode', { runtime }) : runtime}</li>}
      {d.type === 'tv' && seasonCount > 0 && <li>{t('detail.seasons', { n: seasonCount })}</li>}
      {d.certification && <li title={t('extra.ageLabel')}>{/^\d+$/.test(d.certification) ? t('extra.age', { n: d.certification }) : d.certification}</li>}
      {rating && (
        <li className="tt-rating">
          <Icon name="star" size={14} solid />
          {rating}
        </li>
      )}
      {d.genres.length > 0 && (
        <li className="tt-genres">
          {d.genres.slice(0, 3).map((g) => (
            <Link key={g.id} to={`${browse}?genre=${g.id}`}>
              {g.name}
            </Link>
          ))}
        </li>
      )}
    </ul>
  )
  const loadLabel = d.type === 'movie' ? t('tor.download') : seasonInfo && season !== undefined && season >= 1 ? t('dl.seasonLoad', { n: season }) : t('dl.loadNamed', { name: seasonInfo?.name ?? '' })
  const more: MenuEntry[] = [
    { key: 'list', icon: 'layers', label: t('titel.addToList'), run: () => setLists(true) },
  ]
  if (d.type === 'movie' || seasonCount > 0) {
    more.push({
      key: 'seen',
      icon: 'check',
      label: t(titleSeen ? 'mark.unwatched' : 'mark.watched'),
      busy: markTitle.isPending,
      run: () => {
        pinSeason()
        markTitle.mutate({ watched: !titleSeen, meta: { item: d } })
      },
    })
  }
  if (d.type === 'movie' && localFile) more.push({ key: 'load', icon: 'folder', label: t('detail.loaded'), run: () => void navigate('/downloads') })
  else if (d.type === 'movie' || (seasonInfo && seasonInfo.episode_count > 0)) more.push({ key: 'load', icon: 'download', label: loadLabel, run: () => setDownload(true) })
  more.push({ key: 'dismiss', icon: 'eyeOff', label: t(dismissed ? 'dismiss.undo' : 'dismiss.hide'), run: toggleDismiss })

  const watchEl = (
      <WatchOptions type={d.type} id={d.id} ep={d.type === 'tv' ? (tvResume ?? { s: firstSeason ?? 1, e: 1 }) : undefined} />
  )
  const epsEl = d.type === 'tv' && season !== undefined && (
      <section className="tt-eps" aria-labelledby="tt-eps-h">
        <div className="tt-eps-head">
          <h2 id="tt-eps-h" className="row-title">
            {t('detail.episodes')}
          </h2>
          <SeasonTabs
            seasons={d.seasons}
            value={season}
            menuFrom={7}
            onChange={(n) => setParams({ staffel: String(n) }, { replace: true })}
          />
          <SeasonMenu series={d} season={season} onMark={pinSeason} load={seasonInfo && seasonInfo.episode_count > 0 ? { label: loadLabel, run: () => setDownload(true) } : undefined} />
        </div>
        <EpisodeList tvId={d.id} season={season} series={d} next={tvResume ?? undefined} />
      </section>
    )
  const castEl = d.cast.length > 0 && (
      <Row title={t('detail.cast')}>
        {d.cast.map((c) => {
          const body = (
            <>
              <span className="person-img">
                {c.profile ? (
                  <img src={c.profile} alt="" loading="lazy" decoding="async" width={185} height={278} />
                ) : (
                  <span aria-hidden="true">{initials(c.name)}</span>
                )}
              </span>
              <span className="person-name">{c.name}</span>
              {c.character && <span className="person-role">{c.character}</span>}
            </>
          )
          return c.id ? (
            <button
              key={`${c.id}-${c.character}`}
              type="button"
              className="person person-btn"
              aria-label={t('person.open', { name: c.name })}
              onClick={(e) => openPerson(c.id!, e.currentTarget)}
            >
              {body}
            </button>
          ) : (
            <div key={`${c.name}-${c.character}`} className="person">
              {body}
            </div>
          )
        })}
      </Row>
    )
  // Everything else about the title: plain lines, two columns where there is room.
  const infoEl = (
    <section className="tt-info" aria-labelledby="tt-info-h">
      <h2 id="tt-info-h" className="row-title">
        {d.type === 'tv' ? t('detail.aboutShow') : t('detail.aboutMovie')}
      </h2>
      {d.tagline && <p className="tt-tagline">{d.tagline}</p>}
      {!d.overview && <p className="tt-tagline">{t('detail.noOverview')}</p>}
      <dl className="tt-sheet">
        {people.map(([label, names]) => (
          <Fact key={label} label={label} value={names.join(', ')} />
        ))}
        {showOriginal && <Fact label={t('detail.factOriginal')} value={d.original_title} />}
        {f.release_date ? (
          <Fact label={t(d.type === 'tv' ? 'detail.factFirstAired' : 'detail.factReleased')} value={longDate(f.release_date, locale)} />
        ) : (
          d.year && <Fact label={t('detail.factYear')} value={String(d.year)} />
        )}
        {d.type === 'tv' && f.last_air_date && f.last_air_date !== f.release_date && (
          <Fact label={t('detail.factLastAired')} value={longDate(f.last_air_date, locale)} />
        )}
        {d.type === 'tv' && episodeTotal > 0 && <Fact label={t('detail.factEpisodes')} value={String(episodeTotal)} />}
        {statusKey && <Fact label={t('detail.factStatus')} value={t(statusKey)} />}
        {d.genres.length > 3 && <Fact label={t('detail.genres')} value={d.genres.map((g) => g.name).join(', ')} />}
        {f.original_language && <Fact label={t('detail.factLanguage')} value={nameOf(f.original_language, 'language', locale)} />}
        {spoken.length > 0 && <Fact label={t('detail.factSpoken')} value={spoken.map((l) => nameOf(l, 'language', locale)).join(', ')} />}
        {!!f.countries?.length && <Fact label={t('detail.factCountry')} value={f.countries.map((c) => nameOf(c, 'region', locale)).join(', ')} />}
        {f.budget && <Fact label={t('detail.factBudget')} value={money(f.budget, locale)} />}
        {f.revenue && <Fact label={t('detail.factRevenue')} value={money(f.revenue, locale)} />}
      </dl>
    </section>
  )

  return (
    <article className="detail dt tt">
      <div className="dt-stage">
        <div className="dt-pic" aria-hidden="true">
          {d.backdrop && <StageImg key={d.backdrop} src={d.backdrop} className="dt-img" eager />}
          <div className="dt-shade" />
        </div>

        {/* The desktop window has no back button; phone and tablet have the system Back. */}
        {!phone && !tablet && (
          <Link
            to="/"
            className="icon-btn dt-back"
            aria-label={t('player.back')}
            title={t('player.back')}
            onClick={(ev) => {
              // Came here from inside Flimmer: back to exactly that page and its scroll position.
              if (((window.history.state as { idx?: number } | null)?.idx ?? 0) > 0) {
                ev.preventDefault()
                void navigate(-1)
              }
            }}
          >
            <Icon name="left" size={20} />
          </Link>
        )}

        <div className="dt-body">
          {/* phone: only title and facts sit low in the picture, the rest follows on the night ground */}
          <div className="dt-head">
            {titleEl}
            {factsEl}
          </div>
          {d.overview && <Overview text={d.overview} />}
          <div className="tt-actions">
            {tvResume ? (
              <Link to={playTo(playPath('tv', d.id, tvResume.s, tvResume.e))} className={playCls}>
                <Icon name="play" size={20} />
                {t('home.continue')} {epCode(tvResume.s, tvResume.e)}
                {tvStarted && <span className="btn-note">{remaining(tvStarted.position, tvStarted.duration)}</span>}
                {tvStarted && <PlayMeter at={tvStarted.position} of={tvStarted.duration} />}
              </Link>
            ) : movieResume ? (
              <Link to={playTo(playPath('movie', d.id))} className={playCls}>
                <Icon name="play" size={20} />
                {t('home.continue')}
                <span className="btn-note">{remaining(movieResume.position, movieResume.duration)}</span>
                <PlayMeter at={movieResume.position} of={movieResume.duration} />
              </Link>
            ) : (
              <Link to={playTo(playPath(d.type, d.id, firstSeason ?? 1, 1))} className={playCls}>
                <Icon name="play" size={20} />
                {d.type === 'tv' ? t('detail.playFirst') : t('common.play')}
              </Link>
            )}
            <SaveButton item={d} variant="button" />
            {d.trailer_youtube_key && (
              <button type="button" className="btn btn-glass btn-lg" onClick={() => setTrailer(true)}>
                <Icon name="film" size={18} />
                {t('detail.trailer')}
              </button>
            )}
            <LikeButton item={d} />
            <MenuButton className="btn-round" label={t('titel.more', { title: d.title })} items={more} />
          </div>
          <DismissNote item={d} />
          {localFile && (
            <p className="detail-local dt-local">
              <Icon name="check" size={14} stroke={2.4} />
              {t('detail.localHint')}
            </p>
          )}
          {local.data?.missing && (
            <p className="detail-local dt-local">
              <Icon name="warn" size={14} stroke={2.4} />
              {t('detail.fileMissing')}
            </p>
          )}
        </div>
      </div>

      {/* Tablet held wide: what you came for on the left, the company it keeps on the right. */}
      {wide ? (
        <div className="tt-two">
          <div className="tt-main">{epsEl || infoEl}</div>
          <div className="tt-side">
            {watchEl}
            {castEl}
            {epsEl && infoEl}
          </div>
        </div>
      ) : (
        <>
          {watchEl}
          {epsEl}
          {castEl}
        </>
      )}
      <PersonPanel />

      {set && setParts.length > 1 && (
        <Row title={`${t('detail.partOf')}: ${set.name}`}>
          {setParts.map((p) => (
            <SetPart key={p.id} part={p} here={p.id === d.id} />
          ))}
        </Row>
      )}

      {d.recommendations.length > 0 && (
        <Row title={t('titel.similar')} look="poster">
          {d.recommendations
            .filter((r) => r.poster && !(r.type === 'movie' && setParts.some((p) => p.id === r.id)))
            .map((r) => (
              <PosterCard key={`${r.type}-${r.id}`} item={r} />
            ))}
        </Row>
      )}

      {!wide && infoEl}

      {lists && (
        <Suspense fallback={null}>
          <AddToList item={d} onClose={() => setLists(false)} />
        </Suspense>
      )}

      {download && (
        <Suspense fallback={null}>
          <DownloadDialog d={d} season={season} onClose={() => setDownload(false)} />
        </Suspense>
      )}

      {trailer && d.trailer_youtube_key && (
        <Suspense fallback={null}>
          <TrailerModal youtubeKey={d.trailer_youtube_key} title={d.title} onClose={() => setTrailer(false)} />
        </Suspense>
      )}
    </article>
  )
}

/** Rare things about the season: mark all of it, load it. */
function SeasonMenu({ series, season, onMark, load }: { series: Item; season: number; onMark: () => void; load?: { label: string; run: () => void } }) {
  const { t } = useI18n()
  const m = useSeasonMark(series, season)
  const items: MenuEntry[] = []
  if (m.can) {
    items.push({
      key: 'seen',
      icon: 'check',
      label: t(m.seen ? 'mark.seasonUndo' : 'mark.season'),
      busy: m.pending,
      run: () => {
        onMark()
        m.toggle()
      },
    })
  }
  if (load) items.push({ key: 'load', icon: 'download', label: load.label, run: load.run })
  return items.length ? <MenuButton className="tt-season-more" label={t('titel.seasonMore')} items={items} /> : null
}

/** One movie of the collection, oldest first; a check when it was watched. */
function SetPart({ part, here }: { part: Item; here: boolean }) {
  const { t } = useI18n()
  const seen = useProgress('movie', part.id).data?.some((r) => r.finished)
  return (
    <Link to={`/titel/movie/${part.id}`} className={`tt-part${here ? ' is-here' : ''}`} aria-current={here ? 'page' : undefined}>
      <span className="tt-part-img">
        {part.poster ? <img src={part.poster} alt="" width={342} height={513} loading="lazy" decoding="async" /> : <Icon name="film" size={26} />}
        {seen && (
          <span className="tt-part-seen">
            <Icon name="check" size={15} stroke={2.6} />
            <span className="sr-only">{t('ep.seen')}</span>
          </span>
        )}
      </span>
      <span className="tt-part-name">{part.title}</span>
      <span className="tt-part-year">{[part.year, here ? t('titel.thisOne') : null].filter(Boolean).join(' · ')}</span>
    </Link>
  )
}

const FREE_SHORT = 3

/** Where the title runs, right below the head: services by kind (the viewer's own first), and what is free to watch here.
    Without an answer, or with an empty one, nothing shows. */
export function WatchOptions({ type, id, ep }: { type: MediaType; id: number; ep?: { s: number; e: number } }) {
  const { t, lang } = useI18n()
  const { services } = usePrefs()
  const [all, setAll] = useState(false)
  const where = useQuery({ queryKey: ['where', type, id], queryFn: () => extra.where(type, id), retry: false, staleTime: 60 * 60_000 })
  const free = useQuery({
    queryKey: ['free', type, id, ep?.s, ep?.e],
    queryFn: () => extra.free(type, id, ep?.s, ep?.e),
    retry: false,
    staleTime: 10 * 60_000,
  })
  const w = where.data
  const own = (s: Service) => services.includes(s.id)
  // One service can sit in two of TMDB's lists (free and with ads, rent and buy): once is enough.
  const group = (...lists: (Service[] | undefined)[]) => {
    const seen = new Map<number, Service>()
    for (const s of lists.flatMap((l) => l ?? [])) if (!seen.has(s.id)) seen.set(s.id, s)
    return [...seen.values()].sort((a, b) => Number(own(b)) - Number(own(a)))
  }
  const abo = group(w?.flatrate)
  const groups = (
    [
      ['titel.abo', abo],
      ['titel.gratis', group(w?.free, w?.ads)],
      ['titel.rent', group(w?.rent, w?.buy)],
    ] as const
  ).filter(([, l]) => l.length > 0)
  const hits = free.data?.results ?? []
  if (!groups.length && !hits.length) return null

  const mine = abo.filter(own).map((s) => s.name)
  const link = w?.link ?? null
  return (
    <div className={`tt-watch${groups.length && hits.length ? ' is-both' : ''}`}>
      {groups.length > 0 && w && (
        <section aria-labelledby="tt-where-h">
          <h2 id="tt-where-h">{t('titel.where')}</h2>
          {services.length > 0 && (
            <p className={`tt-watch-lead${mine.length ? ' is-own' : ''}`}>
              {mine.length ? t('titel.whereOwn', { names: new Intl.ListFormat(localeOf(lang), { type: 'conjunction' }).format(mine) }) : t('titel.whereNotOwn')}
            </p>
          )}
          <dl className="tt-services">
            {groups.map(([key, list]) => (
              <div key={key}>
                <dt>{t(key)}</dt>
                <dd>
                  {list.map((s) => (
                    <ServiceLogo key={s.id} s={s} own={own(s)} link={link} />
                  ))}
                </dd>
              </div>
            ))}
          </dl>
          <p className="tt-watch-src">
            {nameOf(w.region, 'region', localeOf(lang))} · {t('titel.source')}
          </p>
        </section>
      )}
      {hits.length > 0 && (
        <section aria-labelledby="tt-free-h">
          <h2 id="tt-free-h">
            {t('titel.free')}
            {ep && <span> {epCode(ep.s, ep.e)}</span>}
          </h2>
          <ul className="tt-free">
            {(all ? hits : hits.slice(0, FREE_SHORT)).map((h) => (
              <FreeRow key={h.id} h={h} />
            ))}
          </ul>
          {!all && hits.length > FREE_SHORT && (
            <button type="button" className="tt-quiet" onClick={() => setAll(true)}>
              {t('titel.all', { n: hits.length })}
            </button>
          )}
        </section>
      )}
    </div>
  )
}

function ServiceLogo({ s, own, link }: { s: Service; own: boolean; link: string | null }) {
  const { t } = useI18n()
  const cls = `tt-svc${own ? ' is-own' : ''}`
  const name = own ? `${s.name}, ${t('titel.own')}` : s.name
  const body = (
    <>
      {s.logo ? <img src={s.logo} alt="" width={48} height={48} loading="lazy" decoding="async" /> : <span className="tt-svc-abc" aria-hidden="true">{initials(s.name)}</span>}
      <span className="tt-svc-name" aria-hidden="true">
        {s.name}
      </span>
    </>
  )
  return link ? (
    <a className={cls} href={link} target="_blank" rel="noreferrer noopener" aria-label={`${name} (${t('titel.opens')})`}>
      {body}
    </a>
  ) : (
    <span className={cls} role="img" aria-label={name}>
      {body}
    </span>
  )
}

const NOTE = { ad: 'titel.noteAd', ov: 'titel.noteOv', sign: 'titel.noteSign' } as const

function FreeRow({ h }: { h: FreeHit }) {
  const { t, lang } = useI18n()
  const facts = [
    formatRuntime(h.minutes),
    h.height ? `${h.height}p` : null,
    h.age ? t('frei.age', { age: h.age }) : null,
    h.language ? nameOf(h.language, 'language', localeOf(lang)) : null,
    h.subtitles ? t('titel.subs') : null,
    h.note ? t(NOTE[h.note]) : null,
  ].filter(Boolean)
  return (
    <li>
      <Link to={`/play/frei/${encodeURIComponent(h.id)}`} state={{ hit: h }} className="tt-free-row">
        <Icon name="play" size={18} />
        <span className="tt-free-who">{channelName(h.channel)}</span>
        <span className="tt-free-facts">{facts.join(' · ')}</span>
      </Link>
    </li>
  )
}

/** While the title loads: the outline of the stage (title, facts, buttons) instead of an empty screen. */
function DetailSkeleton({ tv, label, seen }: { tv: boolean; label: string; seen: Item | null }) {
  return (
    <article className="detail dt tt dt-skel" role="status" aria-busy="true" aria-label={label}>
      <div className="dt-stage" aria-hidden="true">
        <div className="dt-pic">
          {seen?.backdrop && <StageImg src={seen.backdrop} className="dt-img" eager />}
          <div className="dt-shade" />
        </div>
        <div className="dt-body">
          {seen ? (
            <p className={`dt-title${seen.logo_path ? ' has-logo' : ''}`}>
              <StageTitle item={seen} />
            </p>
          ) : (
            <div className="skel dt-skel-title" />
          )}
          <div className="skel skel-line dt-skel-facts" />
          <div className="skel dt-skel-story" />
          <div className="tt-actions">
            <span className="skel dt-skel-btn" />
            <span className="skel dt-skel-btn is-short" />
          </div>
        </div>
      </div>
      {tv && (
        <div className="tt-eps" aria-hidden="true">
          <div className="tt-eps-head">
            <div className="skel dt-skel-tabs" />
          </div>
        </div>
      )}
    </article>
  )
}

/** How far "continue" already got, as a thin lamp line along the play button's foot. */
function PlayMeter({ at, of }: { at: number; of: number }) {
  if (!(of > 0)) return null
  const k = Math.min(1, Math.max(0.02, at / of))
  return (
    <span className="dt-play-meter" aria-hidden="true">
      <span style={{ transform: `scaleX(${k})` }} />
    </span>
  )
}

/** TMDB's status words; "Released" says nothing the date does not. */
const STATUS: Record<string, Key> = {
  'Returning Series': 'detail.stReturning',
  Ended: 'detail.stEnded',
  Canceled: 'detail.stCanceled',
  'In Production': 'detail.stProduction',
  Planned: 'detail.stPlanned',
  'Post Production': 'detail.stPost',
  Rumored: 'detail.stRumored',
  Pilot: 'detail.stPilot',
}

function nameOf(code: string, type: 'language' | 'region', locale: string): string {
  try {
    return new Intl.DisplayNames([locale], { type }).of(code) ?? code
  } catch {
    return code
  }
}

function longDate(iso: string, locale: string): string {
  const at = new Date(`${iso}T00:00:00`)
  return Number.isNaN(at.getTime()) ? iso : at.toLocaleDateString(locale, { dateStyle: 'long' })
}

function money(usd: number, locale: string): string {
  return new Intl.NumberFormat(locale, { style: 'currency', currency: 'USD', notation: 'compact', maximumFractionDigits: 1 }).format(usd)
}

function Fact({ label, value }: { label: string; value: string }) {
  return (
    <div className="dt-fact">
      <dt>{label}</dt>
      <dd>{value}</dd>
    </div>
  )
}

/** The description. Phones clamp it to four lines (CSS); "more" only shows when something is cut off. */
function Overview({ text }: { text: string }) {
  const { t } = useI18n()
  const ref = useRef<HTMLParagraphElement>(null)
  const [open, setOpen] = useState(false)
  const [long, setLong] = useState(false)
  useLayoutEffect(() => {
    const el = ref.current
    if (!el || open) return
    const check = () => setLong(el.scrollHeight > el.clientHeight + 1)
    check()
    const ro = new ResizeObserver(check)
    ro.observe(el)
    return () => ro.disconnect()
  }, [text, open])
  return (
    <>
      <p ref={ref} className={`detail-overview dt-overview${open ? '' : ' is-clamped'}`}>
        {text}
      </p>
      {long && (
        <button type="button" className="detail-more" aria-expanded={open} onClick={() => setOpen((o) => !o)}>
          {open ? t('detail.less') : t('detail.more')}
        </button>
      )}
    </>
  )
}

function initials(name: string): string {
  return name
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((p) => p[0]?.toUpperCase() ?? '')
    .join('')
}
