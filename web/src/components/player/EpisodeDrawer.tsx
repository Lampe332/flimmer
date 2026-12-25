/** Episodes of the running series, from the right edge of the picture. Works in fullscreen; a pick stays there. */
import { useQuery } from '@tanstack/react-query'
import { useEffect, useRef, useState } from 'react'
import { useI18n } from '../../i18n'
import { api, type Season } from '../../lib/api'
import { formatDate, isUpcoming } from '../../lib/format'
import { usePrefs } from '../../lib/prefs'
import { ratio, remaining, useProgress } from '../../lib/progress'
import Icon from '../Icon'
import SeasonTabs from '../SeasonTabs'
import { ErrorState } from '../States'

export type EpisodeChoice = { tvId: number; seasons: Season[]; s: number; e: number; onPick: (s: number, e: number) => void }

/** Brings the row to the middle of its list. scrollIntoView would move the page behind the drawer too. */
function center(row: Element | null | undefined) {
  const list = row?.closest('.vp-eps-list')
  if (!row || !list) return
  const a = row.getBoundingClientRect()
  const b = list.getBoundingClientRect()
  list.scrollTop += a.top - b.top - (b.height - a.height) / 2
}

export default function EpisodeDrawer({ tvId, seasons, s, e, onPick, onClose }: EpisodeChoice & { onClose: () => void }) {
  const { t } = useI18n()
  const { spoiler } = usePrefs()
  const [season, setSeason] = useState(s)
  const box = useRef<HTMLElement>(null)
  const q = useQuery({ queryKey: ['season', tvId, season], queryFn: () => api.season(tvId, season) })
  const progress = useProgress('tv', tvId)

  // focus goes in on open and back to where it was on close
  useEffect(() => {
    const from = document.activeElement as HTMLElement | null
    box.current?.focus({ preventScroll: true })
    return () => from?.isConnected ? from.focus({ preventScroll: true }) : undefined
  }, [])
  const loaded = q.data?.season_number
  useEffect(() => {
    const row = box.current?.querySelector<HTMLElement>('[aria-current="true"]')
    if (row) center(row)
    else box.current?.querySelector('.vp-eps-list')?.scrollTo(0, 0)
  }, [loaded])

  return (
    <>
      <div className="vp-eps-shade" onClick={onClose} />
      <aside ref={box} className="vp-eps" role="dialog" aria-label={t('player.episodes')} tabIndex={-1}>
        <header className="vp-eps-head">
          <h2>{t('player.episodes')}</h2>
          <button type="button" className="vp-btn" onClick={onClose} aria-label={t('player.episodesClose')}>
            <Icon name="close" size={24} />
          </button>
        </header>
        {seasons.length > 1 && <SeasonTabs seasons={seasons} value={season} onChange={setSeason} />}
        {q.error ? (
          <ErrorState error={q.error} onRetry={() => void q.refetch()} />
        ) : (
          <ol className="vp-eps-list" aria-busy={q.isPending}>
            {q.isPending &&
              Array.from({ length: 5 }, (_, i) => (
                <li key={`skel-${i}`} className="vp-eps-row" aria-hidden="true">
                  <span className="vp-eps-still skel" />
                  <span className="vp-eps-text">
                    <span className="skel skel-line" />
                    <span className="skel skel-line short" />
                  </span>
                </li>
              ))}
            {q.data?.episodes.length === 0 && <li className="vp-eps-none">{t('ep.none')}</li>}
            {q.data?.episodes.map((ep) => {
              const here = season === s && ep.episode_number === e
              const soon = isUpcoming(ep.air_date)
              const p = progress.data?.find((r) => r.season === season && r.episode === ep.episode_number)
              const seen = !!p?.finished
              const begun = !!p && !seen && p.position >= 30 && p.duration > 0
              const hide = spoiler && !seen && !begun && !here
              const meta = here
                ? t('player.playingNow')
                : soon
                  ? t('ep.airs', { date: formatDate(ep.air_date) ?? t('ep.unknownDate') })
                  : begun
                    ? remaining(p.position, p.duration)
                    : [seen ? t('ep.seen') : null, ep.runtime ? t('fmt.m', { m: ep.runtime }) : null].filter(Boolean).join(', ')
              return (
                <li key={ep.episode_number}>
                  <button
                    type="button"
                    className={`vp-eps-row${hide ? ' is-spoiler' : ''}`}
                    aria-current={here ? 'true' : undefined}
                    disabled={soon}
                    onClick={() => (here ? onClose() : onPick(season, ep.episode_number))}
                  >
                    <span className="vp-eps-still">
                      {ep.still ? <img src={ep.still} alt="" loading="lazy" decoding="async" width={300} height={169} /> : <Icon name="film" size={22} />}
                      {(begun || seen) && (
                        <span className="progress-bar" aria-hidden="true">
                          <span style={{ transform: `scaleX(${seen ? 1 : ratio(p!.position, p!.duration)})` }} />
                        </span>
                      )}
                    </span>
                    <span className="vp-eps-text">
                      <span className="vp-eps-name">
                        {ep.episode_number}. {ep.name}
                      </span>
                      {meta && <span className="vp-eps-meta">{meta}</span>}
                      {ep.overview && <span className="vp-eps-about">{ep.overview}</span>}
                    </span>
                  </button>
                </li>
              )
            })}
          </ol>
        )}
      </aside>
    </>
  )
}
