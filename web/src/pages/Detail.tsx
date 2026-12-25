import { lazy, Suspense, useLayoutEffect, useRef, useState } from 'react'
import { useQuery, useQueryClient, type QueryClient } from '@tanstack/react-query'
import { Link, useNavigate, useParams, useSearchParams } from 'react-router'
import EpisodeList, { SeasonMark } from '../components/EpisodeList'
import Icon from '../components/Icon'
import LikeButton from '../components/LikeButton'
import { DismissButton, DismissNote } from '../components/DismissChip'
import PersonPanel, { usePersonOpener } from '../components/PersonPanel'
import PosterCard from '../components/PosterCard'
import Row from '../components/Row'
import SaveButton from '../components/SaveButton'
import SeasonTabs from '../components/SeasonTabs'
import { StageImg, StageTitle } from '../components/Stage'
import { ErrorState } from '../components/States'
import { localeOf, useI18n, type Key } from '../i18n'
import { api, isMediaType, playPath, type Item, type MediaType } from '../lib/api'
import { extra, type Service } from '../lib/extra'
import { usePrefs } from '../lib/prefs'
import { torrentApi, torrentPlayPath } from '../lib/torrents'
import { formatRating, formatRuntime, typeLabel } from '../lib/format'
import { epCode, remaining, resumeTarget, useMarkTitle, useProgress } from '../lib/progress'
import { useIsTablet } from '../lib/platform'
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
  const tablet = useIsTablet()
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
  const setParts = (set?.parts ?? []).filter((p) => p.poster).slice(0, 6)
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
  const taglineEl = d.tagline && <p className="dt-tagline">{d.tagline}</p>
  const factsEl = (
    <ul className="hero-facts dt-facts">
      <li className="dt-type">{typeLabel(d.type)}</li>
      {d.year && <li>{d.year}</li>}
      {runtime && <li>{d.type === 'tv' ? t('detail.perEpisode', { runtime }) : runtime}</li>}
      {d.type === 'tv' && seasonCount > 0 && <li>{t('detail.seasons', { n: seasonCount })}</li>}
      {d.certification && <li title={t('extra.ageLabel')}>{/^\d+$/.test(d.certification) ? t('extra.age', { n: d.certification }) : d.certification}</li>}
      {rating && (
        <li className="hero-rating">
          <Icon name="star" size={13} solid />
          {rating}
        </li>
      )}
    </ul>
  )

  return (
    <article className="detail dt">
      <div className="dt-stage">
        <div className="dt-pic" aria-hidden="true">
          {d.backdrop && <StageImg key={d.backdrop} src={d.backdrop} className="dt-img" eager />}
          <div className="dt-shade" />
        </div>

        {/* The desktop window has no back button; tablets have the system Back. */}
        {!tablet && (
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
          {titleEl}
          {taglineEl}
          {factsEl}
          {d.overview && <Overview text={d.overview} />}
          <div className="actions dt-actions">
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
            {d.trailer_youtube_key && (
              <button type="button" className="btn btn-glass btn-lg dt-act" onClick={() => setTrailer(true)}>
                <Icon name="film" size={18} />
                {t('detail.trailer')}
              </button>
            )}
            {d.type === 'movie' &&
              (localFile ? (
                <Link to="/downloads" className="btn btn-glass btn-lg dt-act">
                  <Icon name="check" size={18} />
                  {t('detail.loaded')}
                </Link>
              ) : (
                <button type="button" className="btn btn-glass btn-lg dt-act" onClick={() => setDownload(true)}>
                  <Icon name="download" size={18} />
                  {t('tor.download')}
                </button>
              ))}
            {(d.type === 'movie' || seasonCount > 0) && (
              <button
                type="button"
                className="btn btn-glass btn-lg dt-act"
                aria-pressed={titleSeen}
                title={t(titleSeen ? 'mark.unwatched' : 'mark.watched')}
                data-label={t(titleSeen ? 'mark.unwatched' : 'mark.watched')}
                aria-disabled={markTitle.isPending}
                aria-busy={markTitle.isPending}
                onClick={() => {
                  if (markTitle.isPending) return
                  pinSeason()
                  markTitle.mutate({ watched: !titleSeen, meta: { item: d } })
                }}
              >
                {markTitle.isPending ? <span className="bars" aria-hidden="true" /> : <Icon name="check" size={18} />}
                {t(titleSeen ? 'mark.unwatched' : 'mark.watched')}
              </button>
            )}
            <span className="dt-rounds">
              <SaveButton item={d} variant="round" />
              <button type="button" className="btn-round" aria-label={t('titel.addToList')} title={t('titel.addToList')} aria-haspopup="dialog" onClick={() => setLists(true)}>
                <Icon name="layers" size={19} />
              </button>
              <LikeButton item={d} />
              <DismissButton item={d} />
            </span>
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

      <WatchOptions type={d.type} id={d.id} />

      {d.type === 'tv' && season !== undefined && (
        <section className="dt-eps" aria-label={t('detail.episodes')}>
          <div className="dt-eps-head">
            <h2 className="row-title">{t('detail.episodes')}</h2>
            <SeasonTabs
              seasons={d.seasons}
              value={season}
              onChange={(n) => setParams({ staffel: String(n) }, { replace: true })}
            />
            <SeasonMark series={d} season={season} onMark={pinSeason} />
            {seasonInfo && seasonInfo.episode_count > 0 && (
              <button type="button" className="btn btn-glass dt-eps-load" onClick={() => setDownload(true)}>
                <Icon name="download" size={17} />
                {season >= 1 ? t('dl.seasonLoad', { n: season }) : t('dl.loadNamed', { name: seasonInfo.name })}
              </button>
            )}
          </div>
          <EpisodeList tvId={d.id} season={season} series={d} />
        </section>
      )}

      {/* Everything else about the title, after what you came for: poster, the plain facts, the genres. */}
      <section className={`dt-info${set ? ' has-set' : ''}`} aria-labelledby="dt-info-h">
        {d.poster && (
          <div className="dt-poster">
            <img src={d.poster} alt={t('detail.posterAlt', { title: d.title })} width={500} height={750} loading="lazy" decoding="async" />
          </div>
        )}
        <div className="dt-info-text">
          <h2 id="dt-info-h" className="row-title">
            {d.type === 'tv' ? t('detail.aboutShow') : t('detail.aboutMovie')}
          </h2>
          {!d.overview && <p className="detail-overview muted">{t('detail.noOverview')}</p>}
          <dl className="dt-sheet">
            {showOriginal && <Fact label={t('detail.factOriginal')} value={d.original_title} />}
            {f.release_date ? (
              <Fact label={t(d.type === 'tv' ? 'detail.factFirstAired' : 'detail.factReleased')} value={longDate(f.release_date, locale)} />
            ) : (
              d.year && <Fact label={t('detail.factYear')} value={String(d.year)} />
            )}
            {d.type === 'tv' && f.last_air_date && f.last_air_date !== f.release_date && (
              <Fact label={t('detail.factLastAired')} value={longDate(f.last_air_date, locale)} />
            )}
            {runtime && <Fact label={t('detail.factRuntime')} value={d.type === 'tv' ? t('detail.perEpisode', { runtime }) : runtime} />}
            {d.type === 'tv' && seasonCount > 0 && <Fact label={t('detail.factSeasons')} value={String(seasonCount)} />}
            {d.type === 'tv' && episodeTotal > 0 && <Fact label={t('detail.factEpisodes')} value={String(episodeTotal)} />}
            {rating && <Fact label={t('detail.factRating')} value={`★ ${rating}`} />}
            {statusKey && <Fact label={t('detail.factStatus')} value={t(statusKey)} />}
            {f.original_language && <Fact label={t('detail.factLanguage')} value={nameOf(f.original_language, 'language', locale)} />}
            {spoken.length > 0 && <Fact label={t('detail.factSpoken')} value={spoken.map((l) => nameOf(l, 'language', locale)).join(', ')} />}
            {!!f.countries?.length && <Fact label={t('detail.factCountry')} value={f.countries.map((c) => nameOf(c, 'region', locale)).join(', ')} />}
            {f.budget && <Fact label={t('detail.factBudget')} value={money(f.budget, locale)} />}
            {f.revenue && <Fact label={t('detail.factRevenue')} value={money(f.revenue, locale)} />}
          </dl>
          {people.length > 0 && (
            <dl className="dt-crew">
              {people.map(([label, names]) => (
                <div key={label} className="dt-crew-item">
                  <dt>{label}</dt>
                  <dd>{names.join(', ')}</dd>
                </div>
              ))}
            </dl>
          )}
          {d.genres.length > 0 && (
            <ul className="dt-genres" aria-label={t('detail.genres')}>
              {d.genres.map((g) => (
                <li key={g.id}>
                  <Link to={`${browse}?genre=${g.id}`} className="chip">
                    {g.name}
                  </Link>
                </li>
              ))}
            </ul>
          )}
        </div>
        {set && (
          <aside className="dt-set" aria-label={`${t('detail.partOf')}: ${set.name}`}>
            {(set.backdrop ?? set.poster) && <img className="dt-set-bg" src={set.backdrop ?? set.poster ?? ''} alt="" loading="lazy" decoding="async" />}
            <p className="dt-set-label">{t('detail.partOf')}</p>
            <p className="dt-set-name">{set.name}</p>
            {setParts.length > 1 && (
              <ol className="dt-set-parts">
                {setParts.map((p) => (
                  <li key={p.id}>
                    <Link
                      to={`/titel/movie/${p.id}`}
                      className={`dt-set-part${p.id === d.id ? ' is-here' : ''}`}
                      aria-current={p.id === d.id ? 'page' : undefined}
                      title={p.year ? `${p.title} (${p.year})` : p.title}
                    >
                      <img src={p.poster ?? ''} alt={p.title} width={92} height={138} loading="lazy" decoding="async" />
                    </Link>
                  </li>
                ))}
              </ol>
            )}
          </aside>
        )}
      </section>

      {d.cast.length > 0 && (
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
      )}
      <PersonPanel />

      {d.recommendations.length > 0 && (
        <Row title={t('detail.recommendations')} look="poster">
          {d.recommendations
            .filter((r) => r.poster)
            .map((r) => (
              <PosterCard key={`${r.type}-${r.id}`} item={r} />
            ))}
        </Row>
      )}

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

/** Where the title runs, right below the head: services by kind (the viewer's own first).
    Without an answer, or with an empty one, nothing shows. */
function WatchOptions({ type, id }: { type: MediaType; id: number }) {
  const { t, lang } = useI18n()
  const { services } = usePrefs()
  const where = useQuery({ queryKey: ['where', type, id], queryFn: () => extra.where(type, id), retry: false, staleTime: 60 * 60_000 })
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
  if (!groups.length) return null

  const mine = abo.filter(own).map((s) => s.name)
  const link = w?.link ?? null
  return (
    <div className="tt-watch">
      {w && (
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

/** While the title loads: the outline of the stage (title, facts, buttons) instead of an empty screen. */
function DetailSkeleton({ tv, label, seen }: { tv: boolean; label: string; seen: Item | null }) {
  return (
    <article className="detail dt dt-skel" role="status" aria-busy="true" aria-label={label}>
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
          <div className="actions dt-actions">
            <span className="skel dt-skel-btn" />
            <span className="skel dt-skel-btn is-short" />
          </div>
        </div>
      </div>
      {tv && (
        <div className="dt-eps" aria-hidden="true">
          <div className="dt-eps-head">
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
