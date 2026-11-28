import { lazy, Suspense, useLayoutEffect, useRef, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { Link, useNavigate, useParams, useSearchParams } from 'react-router'
import EpisodeList from '../components/EpisodeList'
import Icon from '../components/Icon'
import PosterCard from '../components/PosterCard'
import Row from '../components/Row'
import SaveButton from '../components/SaveButton'
import SeasonTabs from '../components/SeasonTabs'
import { ErrorState } from '../components/States'
import { useI18n } from '../i18n'
import { api, isMediaType, playPath, type MediaType } from '../lib/api'
import { torrentApi, torrentPlayPath } from '../lib/torrents'
import { formatRating, formatRuntime, typeLabel } from '../lib/format'
import { epCode, remaining, resumeTarget, useProgress } from '../lib/progress'
import { useIsPhone, useIsTablet } from '../lib/platform'
import { useTitle } from '../lib/title'
import NotFound from './NotFound'

/** The season a series starts with: the first numbered one. Specials (season 0) only when nothing else exists. */
const firstNumbered = (seasons: { season_number: number }[]) =>
  (seasons.find((s) => s.season_number >= 1) ?? seasons[0])?.season_number

const TrailerModal = lazy(() => import('../components/TrailerModal'))
const DownloadDialog = lazy(() => import('../components/DownloadDialog'))

export default function Detail() {
  const { type, id: idRaw } = useParams()
  const id = Number(idRaw)
  const valid = isMediaType(type) && Number.isInteger(id) && id > 0
  const [params, setParams] = useSearchParams()
  const [trailer, setTrailer] = useState(false)
  const [download, setDownload] = useState(false)
  const { t } = useI18n()
  const phone = useIsPhone()
  const tablet = useIsTablet()
  const navigate = useNavigate()

  const q = useQuery({
    queryKey: ['title', type, id],
    queryFn: () => api.title(type as 'movie' | 'tv', id),
    enabled: valid,
  })

  const progress = useProgress(type as 'movie' | 'tv', id, valid)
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
  const playCls = 'btn btn-primary btn-lg'
  // One play button: with a finished download it plays the file on disk (same episode the button names).
  const playTo = (stream: string) => (localFile ? torrentPlayPath(localFile.torrent_id, localFile.file) : stream)

  if (!valid) return <NotFound />
  if (q.error) return <ErrorState error={q.error} onRetry={() => void q.refetch()} />
  if (q.isPending) return <DetailSkeleton tv={type === 'tv'} label={t('common.loading')} />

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
  const browse = d.type === 'movie' ? '/filme' : '/serien'
  const seasonCount = d.seasons.length
  const seasonInfo = d.seasons.find((s) => s.season_number === season)

  return (
    <article className="detail">
      <div className="detail-backdrop" aria-hidden="true">
        {d.backdrop && <img src={d.backdrop} alt="" fetchPriority="high" width={1280} height={720} />}
        <div className="detail-shade" />
      </div>

      <div className="detail-head">
        <div className="detail-poster">
          {d.poster ? (
            <img src={d.poster} alt={t('detail.posterAlt', { title: d.title })} width={500} height={750} />
          ) : (
            <div className="card-noposter">
              <Icon name="film" size={40} />
            </div>
          )}
        </div>
        <div className="detail-info">
          {/* The desktop window has no back button; phone and tablet have the system Back. */}
          {!phone && !tablet && (
            <Link
              to="/"
              className="back-link"
              aria-label={t('player.back')}
              title={t('player.back')}
              style={{ marginBottom: 14 }}
              onClick={(ev) => {
                // Came here from inside Flimmer: back to exactly that page and its scroll position.
                if (((window.history.state as { idx?: number } | null)?.idx ?? 0) > 0) {
                  ev.preventDefault()
                  void navigate(-1)
                }
              }}
            >
              <Icon name="left" size={18} />
            </Link>
          )}
          <ul className="meta">
            <li className="meta-tag">{typeLabel(d.type)}</li>
            {d.year && <li>{d.year}</li>}
            {runtime && <li>{d.type === 'tv' ? t('detail.perEpisode', { runtime }) : runtime}</li>}
            {d.type === 'tv' && seasonCount > 0 && <li>{t('detail.seasons', { n: seasonCount })}</li>}
            {rating && (
              <li className="meta-rating">
                <Icon name="star" size={14} />
                {rating}
              </li>
            )}
          </ul>
          <h1 className="detail-title">{d.title}</h1>
          {d.original_title && d.original_title !== d.title && <p className="detail-original">{d.original_title}</p>}
          {d.tagline && <p className="detail-tagline">{d.tagline}</p>}
          <div className="actions">
            {tvResume ? (
              <Link to={playTo(playPath('tv', d.id, tvResume.s, tvResume.e))} className={playCls}>
                <Icon name="play" size={18} />
                {t('home.continue')} {epCode(tvResume.s, tvResume.e)}
                {tvStarted && <span className="btn-note">{remaining(tvStarted.position, tvStarted.duration)}</span>}
              </Link>
            ) : movieResume ? (
              <Link to={playTo(playPath('movie', d.id))} className={playCls}>
                <Icon name="play" size={18} />
                {t('home.continue')}
                <span className="btn-note">{remaining(movieResume.position, movieResume.duration)}</span>
              </Link>
            ) : (
              <Link to={playTo(playPath(d.type, d.id, firstSeason ?? 1, 1))} className={playCls}>
                <Icon name="play" size={18} />
                {d.type === 'tv' ? t('detail.playFirst') : t('common.play')}
              </Link>
            )}
            {localFile && (
              <p className="detail-local">
                <Icon name="check" size={14} stroke={2.4} />
                {t('detail.localHint')}
              </p>
            )}
            {d.trailer_youtube_key && (
              <button type="button" className="btn btn-glass btn-lg" onClick={() => setTrailer(true)}>
                <Icon name="film" size={18} />
                {t('detail.trailer')}
              </button>
            )}
            <SaveButton item={d} />
            {d.type === 'movie' &&
              (localFile ? (
                <Link to="/downloads" className="btn btn-glass btn-lg">
                  <Icon name="check" size={18} />
                  {t('detail.loaded')}
                </Link>
              ) : (
                <button type="button" className="btn btn-glass btn-lg" onClick={() => setDownload(true)}>
                  <Icon name="download" size={18} />
                  {phone ? t('detail.loadShort') : t('tor.download')}
                </button>
              ))}
          </div>
          {d.overview ? (
            <Overview text={d.overview} />
          ) : (
            <p className="detail-overview muted">{t('detail.noOverview')}</p>
          )}
          {d.genres.length > 0 && (
            <ul className="detail-genres" aria-label={t('detail.genres')}>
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
      </div>

      {d.type === 'tv' && season !== undefined && (
        <section className="detail-section" aria-label={t('detail.episodes')}>
          <div className="section-head ep-head">
            <h2 className="row-title">{t('detail.episodes')}</h2>
            <SeasonTabs
              seasons={d.seasons}
              value={season}
              onChange={(n) => setParams({ staffel: String(n) }, { replace: true })}
            />
            {seasonInfo && seasonInfo.episode_count > 0 && (
              <button type="button" className="btn btn-glass ep-load" onClick={() => setDownload(true)}>
                <Icon name="download" size={17} />
                {season >= 1 ? t('dl.seasonLoad', { n: season }) : t('dl.loadNamed', { name: seasonInfo.name })}
              </button>
            )}
          </div>
          <EpisodeList tvId={d.id} season={season} series={d} />
        </section>
      )}

      {d.cast.length > 0 && (
        <Row title={t('detail.cast')}>
          {d.cast.map((c) => (
            <figure key={`${c.name}-${c.character}`} className="person">
              <div className="person-img">
                {c.profile ? (
                  <img src={c.profile} alt="" loading="lazy" decoding="async" width={185} height={278} />
                ) : (
                  <span aria-hidden="true">{initials(c.name)}</span>
                )}
              </div>
              <figcaption>
                <span className="person-name">{c.name}</span>
                {c.character && <span className="person-role">{c.character}</span>}
              </figcaption>
            </figure>
          ))}
        </Row>
      )}

      {d.recommendations.length > 0 && (
        <Row title={t('detail.recommendations')}>
          {d.recommendations.map((r) => (
            <PosterCard key={`${r.type}-${r.id}`} item={r} />
          ))}
        </Row>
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

/** While the title loads: the outline of the page (poster, title, buttons, lines) instead of an empty screen. */
function DetailSkeleton({ tv, label }: { tv: boolean; label: string }) {
  return (
    <article className="detail detail-skel" role="status" aria-busy="true" aria-label={label}>
      <div className="detail-backdrop" aria-hidden="true">
        <div className="detail-shade" />
      </div>
      <div className="detail-head" aria-hidden="true">
        <div className="detail-poster skel" />
        <div className="detail-info">
          <div className="skel skel-line dskel-meta" />
          <div className="skel dskel-title" />
          <div className="actions">
            <span className="skel dskel-btn" />
            <span className="skel dskel-btn" />
            <span className="skel dskel-btn is-short" />
          </div>
          <div className="skel skel-line" />
          <div className="skel skel-line" />
          <div className="skel skel-line short" />
        </div>
      </div>
      {tv && (
        <section className="detail-section" aria-hidden="true">
          <div className="skel dskel-h" />
          {[0, 1, 2].map((i) => (
            <div key={i} className="dskel-ep">
              <span className="skel dskel-still" />
              <span className="dskel-eptext">
                <span className="skel skel-line" />
                <span className="skel skel-line short" />
              </span>
            </div>
          ))}
        </section>
      )}
    </article>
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
      <p ref={ref} className={`detail-overview${open ? '' : ' is-clamped'}`}>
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
