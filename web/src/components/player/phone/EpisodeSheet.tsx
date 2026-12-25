/** The episodes inside the player: pick a season, tap an episode, the player stays where it is. */
import { useEffect, useRef, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { useI18n } from '../../../i18n'
import { api } from '../../../lib/api'
import { formatDate, isUpcoming } from '../../../lib/format'
import { usePrefs } from '../../../lib/prefs'
import { ratio, useProgress } from '../../../lib/progress'
import Icon from '../../Icon'
import SeasonTabs from '../../SeasonTabs'
import Sheet from '../../Sheet'
import { ErrorState } from '../../States'
import type { Deck } from './deck'

type Props = { show: NonNullable<Deck['show']>; open: boolean; onClose: () => void; inline: boolean; frame: string }

export default function EpisodeSheet({ show, open, onClose, inline, frame }: Props) {
  const { t } = useI18n()
  const { spoiler } = usePrefs()
  const [season, setSeason] = useState(show.s)
  const q = useQuery({ queryKey: ['season', show.id, season], queryFn: () => api.season(show.id, season), enabled: open })
  const progress = useProgress('tv', show.id)
  const list = useRef<HTMLOListElement>(null)

  useEffect(() => {
    if (open) setSeason(show.s)
  }, [open, show.s])
  // the running episode stands in view, also in a long season
  useEffect(() => {
    if (open && q.data) list.current?.querySelector('[aria-current]')?.scrollIntoView({ block: 'center' })
  }, [open, q.data])

  return (
    <Sheet open={open} onClose={onClose} title={t('player.episodes')} inline={inline} className={`${frame} tp-eps`}>
      {show.seasons.length > 1 && <SeasonTabs seasons={show.seasons} value={season} onChange={setSeason} />}
      {q.error ? (
        <ErrorState error={q.error} onRetry={() => void q.refetch()} />
      ) : (
        <ol className="tp-ep-list" ref={list} aria-busy={q.isPending || undefined}>
          {q.isPending &&
            [0, 1, 2, 3].map((i) => (
              <li key={`skel-${i}`} className="tp-ep" aria-hidden="true">
                <span className="tp-ep-still skel" />
                <span className="skel skel-line" />
              </li>
            ))}
          {q.data?.episodes.map((ep) => {
            const n = ep.episode_number
            const now = season === show.s && n === show.e
            const later = isUpcoming(ep.air_date)
            const p = progress.data?.find((r) => r.season === season && r.episode === n)
            const seen = !!p?.finished
            const begun = !!p && !seen && p.position >= 30 && p.duration > 0
            const note = now ? t('hplayer.playing') : later ? formatDate(ep.air_date) : seen ? t('hplayer.seen') : ep.runtime ? t('hplayer.minutes', { n: ep.runtime }) : ''
            return (
              <li key={n}>
                <button
                  type="button"
                  className={`tp-ep${now ? ' is-now' : ''}${spoiler && !seen && !begun && !now ? ' is-spoiler' : ''}`}
                  aria-current={now ? 'true' : undefined}
                  disabled={later}
                  onClick={() => {
                    onClose()
                    if (!now) show.go({ s: season, e: n })
                  }}
                >
                  <span className="tp-ep-still">
                    {ep.still ? <img src={ep.still} alt="" loading="lazy" decoding="async" /> : <Icon name="film" size={22} />}
                    {(begun || seen) && (
                      <span className="tp-ep-done" aria-hidden="true">
                        <span style={{ transform: `scaleX(${seen ? 1 : ratio(p.position, p.duration)})` }} />
                      </span>
                    )}
                  </span>
                  <span className="tp-ep-text">
                    <span className="tp-ep-name">{`${n}. ${ep.name}`}</span>
                    {note && <span className="tp-ep-note">{note}</span>}
                  </span>
                  {now && <Icon name="play" size={18} />}
                </button>
              </li>
            )
          })}
        </ol>
      )}
    </Sheet>
  )
}
