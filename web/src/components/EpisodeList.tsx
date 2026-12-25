import { useQuery } from '@tanstack/react-query'
import { Link, useNavigate } from 'react-router'
import { useI18n } from '../i18n'
import { api, playPath, type Item, type Season } from '../lib/api'
import { formatDate, isUpcoming } from '../lib/format'
import { usePrefs } from '../lib/prefs'
import { ratio, remaining, useMarkEpisode, useMarkTitle, useProgress } from '../lib/progress'
import { useTorrents } from '../lib/torrents'
import Icon from './Icon'
import { ErrorState } from './States'
import { hideAction, showAction } from './Toasts'

const REAL_KEPT = 'ep-real-kept'

/** Season head: the whole season (its aired episodes) watched / not watched. */
export function SeasonMark({ series, season, onMark }: { series: Item; season: number; onMark?: () => void }) {
  const q = useQuery({ queryKey: ['season', series.id, season], queryFn: () => api.season(series.id, season) })
  const progress = useProgress('tv', series.id)
  const mark = useMarkTitle('tv', series.id)
  const { t } = useI18n()
  const aired = (q.data?.episodes ?? []).filter((ep) => !isUpcoming(ep.air_date))
  if (season < 1 || aired.length === 0) return null
  const seen = aired.every((ep) =>
    progress.data?.some((r) => r.season === season && r.episode === ep.episode_number && r.finished),
  )
  return (
    <button
      type="button"
      className="btn btn-glass dt-eps-mark"
      aria-label={t(seen ? 'mark.seasonUndoLabel' : 'mark.seasonLabel', { n: season })}
      aria-pressed={seen}
      // aria-disabled, not disabled: a disabled button drops the keyboard focus to <body>.
      aria-disabled={mark.isPending}
      aria-busy={mark.isPending}
      onClick={() => {
        if (mark.isPending) return
        onMark?.()
        mark.mutate({ s: season, watched: !seen, meta: { item: series } })
      }}
    >
      {mark.isPending ? <span className="bars" aria-hidden="true" /> : <Icon name="check" size={17} stroke={2.2} />}
      {t(seen ? 'mark.seasonUndo' : 'mark.season')}
    </button>
  )
}

/** `series` enables the "watched" toggle (it is stored with the mark). */
type Props = { tvId: number; season: number; current?: number; compact?: boolean; series?: Item & { seasons?: Season[] } }

export default function EpisodeList({ tvId, season, current, compact, series }: Props) {
  const q = useQuery({
    queryKey: ['season', tvId, season],
    queryFn: () => api.season(tvId, season),
    // Season switch: keep the old list in place until the new one is there, so the page below does not jump.
    placeholderData: (prev, prevQuery) => (prevQuery?.queryKey[1] === tvId ? prev : undefined),
  })
  const progress = useProgress('tv', tvId)
  const mark = useMarkEpisode(tvId)
  const navigate = useNavigate()
  const torrents = useTorrents()
  const { spoiler } = usePrefs()
  const { t } = useI18n()
  const stale = q.isPlaceholderData
  // While the previous season is shown, marks and links belong to that season.
  const shown = stale ? (q.data?.season_number ?? season) : season

  if (q.error) return <ErrorState error={q.error} onRetry={() => void q.refetch()} />

  if (q.isPending) {
    return (
      <ol className={`episodes${compact ? ' is-compact' : ''}`} aria-busy="true">
        {/* as many placeholders as the season has episodes, so nothing below jumps when they arrive */}
        {Array.from({ length: Math.min(40, series?.seasons?.find((s) => s.season_number === season)?.episode_count || (compact ? 4 : 6)) }, (_, i) => (
          // own keys: React must not reuse a placeholder as an episode, or every row would move by one
          <li key={`skel-${i}`} className="episode-item" aria-hidden="true">
            <div className="episode episode-skel">
              <div className="episode-still skel" />
              <div className="episode-text">
                <div className="skel skel-line short" />
                <div className="skel skel-line" />
              </div>
            </div>
          </li>
        ))}
      </ol>
    )
  }

  if (q.data.episodes.length === 0) {
    return <p className="page-note episodes-empty">{t('ep.none')}</p>
  }

  // Episodes of this season whose file is completely on the disk.
  const onDevice = new Set<number>()
  for (const x of torrents.data?.torrents ?? []) {
    if (x.media?.type !== 'tv' || x.media.id !== tvId) continue
    for (const f of x.files ?? []) {
      if (f.video && f.season === shown && f.episode != null && f.size > 0 && f.downloaded >= f.size) onDevice.add(f.episode)
    }
    if (x.state === 'completed' && x.media.season === shown && x.media.episode != null) onDevice.add(x.media.episode)
  }

  return (
    <ol
      className={`episodes${compact ? ' is-compact' : ''}`}
      aria-busy={stale || undefined}
      // The previous season stays dimmed and inert while the chosen one loads.
      style={stale ? { opacity: 0.55, pointerEvents: 'none', transition: 'opacity 0.16s ease' } : undefined}
    >
      {q.data.episodes.map((ep) => {
        const upcoming = isUpcoming(ep.air_date)
        const date = formatDate(ep.air_date)
        const active = current === ep.episode_number
        const p = progress.data?.find((r) => r.season === shown && r.episode === ep.episode_number)
        const seen = !!p?.finished
        const started = !!p && !seen && p.position >= 30 && p.duration > 0
        const canMark = !!series && !upcoming
        // spoiler guard: an episode not finished, not begun and not the one playing keeps its still and summary blurred
        const spoil = spoiler && !seen && !started && !active
        const cls = `episode${active ? ' is-current' : ''}${upcoming ? ' is-upcoming' : ''}${seen ? ' is-seen' : ''}${canMark ? ' has-mark' : ''}${spoil ? ' is-spoiler' : ''}`
        const body = (
          <>
            <div className="episode-still">
              {ep.still ? (
                <img src={ep.still} alt="" loading="lazy" decoding="async" width={300} height={169} />
              ) : (
                <Icon name="film" size={22} />
              )}
              {!upcoming && (
                <span className="episode-play" aria-hidden="true">
                  <Icon name="play" size={18} />
                </span>
              )}
              {started && (
                <span className="progress-bar" aria-hidden="true">
                  <span style={{ transform: `scaleX(${ratio(p.position, p.duration)})` }} />
                </span>
              )}
            </div>
            <div className="episode-text">
              <h3 className="episode-name">
                <span className="episode-no">{ep.episode_number}</span>
                {ep.name}
              </h3>
              <p className="episode-meta">
                {[upcoming ? t('ep.airs', { date: date ?? t('ep.unknownDate') }) : date, ep.runtime ? t('fmt.m', { m: ep.runtime }) : null]
                  .filter(Boolean)
                  .join(', ')}
                {!upcoming && onDevice.has(ep.episode_number) && (
                  <span className="episode-state is-local">
                    <Icon name="download" size={13} stroke={2.2} />
                    {t('ep.onDevice')}
                  </span>
                )}
                {seen && (
                  <span className="episode-state is-seen">
                    <Icon name="check" size={13} stroke={2.4} />
                    {t('ep.seen')}
                  </span>
                )}
                {started && <span className="episode-state">{remaining(p.position, p.duration)}</span>}
              </p>
              {!compact && ep.overview && <p className="episode-overview">{ep.overview}</p>}
            </div>
          </>
        )
        return (
          <li key={ep.episode_number} className="episode-item">
            {upcoming ? (
              // Not out yet: nothing to play, so no link and no "watched" toggle.
              <div className={cls}>{body}</div>
            ) : (
              <Link
                to={playPath('tv', tvId, shown, ep.episode_number)}
                className={cls}
                aria-current={active ? 'true' : undefined}
                replace={compact}
              >
                {body}
              </Link>
            )}
            {canMark && series && (
              <button
                type="button"
                className={`episode-mark${seen ? ' is-seen' : ''}`}
                aria-pressed={seen}
                aria-label={t(seen ? 'ep.markUnseenLabel' : 'ep.markSeenLabel', { n: ep.episode_number })}
                title={seen ? t('ep.unseen') : t('ep.markSeen')}
                onClick={() => {
                  const s = shown
                  const e = ep.episode_number
                  mark.mutate(
                    { s, e, watched: !seen, meta: { item: series, episode_name: ep.name, still: ep.still } },
                    {
                      // Unmarking keeps a real viewing on purpose (server); say so instead of a check that just stays.
                      onSuccess: () => {
                        if (!seen) return
                        void progress.refetch().then((r) => {
                          if (!r.data?.some((x) => x.season === s && x.episode === e && x.finished)) return
                          showAction(REAL_KEPT, t('ep.realKept'), t('ep.toHistory'), () => void navigate('/verlauf'))
                          window.setTimeout(() => hideAction(REAL_KEPT), 6000)
                        })
                      },
                    },
                  )
                }}
              >
                <Icon name="check" size={17} stroke={2.2} />
              </button>
            )}
          </li>
        )
      })}
    </ol>
  )
}
