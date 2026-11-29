import { memo } from 'react'
import { Link } from 'react-router'
import { useI18n } from '../i18n'
import { playPath, type ContinueEntry, type NewEpisode } from '../lib/api'
import { formatDate } from '../lib/format'
import { usePrefs } from '../lib/prefs'
import { epCode, ratio, remaining } from '../lib/progress'
import Icon from './Icon'
import { useCardHandlers, WideImg } from './PosterCard'

/** Thin lamp-coloured line along the bottom edge of an image. */
export function ProgressBar({ position, duration }: { position: number; duration: number }) {
  return (
    <span className="progress-bar" aria-hidden="true">
      <span style={{ transform: `scaleX(${ratio(position, duration)})` }} />
    </span>
  )
}

function Art({ src, alt }: { src: string | null; alt: string }) {
  return src ? (
    <WideImg src={src} alt={alt} />
  ) : (
    <div className="card-noposter" aria-hidden="true">
      <Icon name="film" size={28} />
    </div>
  )
}

/**
 * "Continue watching": landscape card that plays straight away on a click. Resting the mouse on it opens the same
 * preview as every other cover (its picture leads to the title page, its play button resumes); over the card's own
 * buttons the preview stays shut.
 */
export const ContinueCard = memo(function ContinueCard({ entry, onRemove }: { entry: ContinueEntry; onRemove: () => void }) {
  const { t } = useI18n()
  const { item } = entry
  const code = epCode(entry.season, entry.episode)
  const left = entry.up_next ? null : remaining(entry.position, entry.duration)
  const label = [item.title, code, entry.up_next ? t('watch.nextEpisode') : t('watch.resume')].filter(Boolean).join(', ')
  const to = playPath(item.type, item.id, entry.season ?? 1, entry.episode ?? 1)
  // spoiler guard: the next episode's own still (shown only when the series has no backdrop) is not seen yet
  const spoil = usePrefs().spoiler && !!entry.up_next && !item.backdrop && !!entry.still
  const on = useCardHandlers(item, {
    to,
    label: entry.up_next ? t('watch.nextTag') : t('card.resume'),
    ratio: entry.up_next ? null : ratio(entry.position, entry.duration),
    note: [code, entry.episode_name, left].filter((n): n is string => !!n),
  })
  return (
    <article className="card card-wide card-watch card-resume" {...on}>
      <Link to={to} className="card-link" aria-label={label}>
        <div className={`card-poster${spoil ? ' is-spoiler' : ''}`}>
          <Art src={item.backdrop ?? entry.still} alt="" />
          <div className="card-wide-text">
            {/* the play button carries the progress as a ring */}
            <span className="card-watch-play" aria-hidden="true" data-preview-hold="">
              <svg className="resume-ring" viewBox="0 0 60 60">
                <circle cx="30" cy="30" r="27.5" />
                {!entry.up_next && (
                  <circle cx="30" cy="30" r="27.5" pathLength={100} strokeDasharray={`${Math.round(ratio(entry.position, entry.duration) * 100)} 100`} />
                )}
              </svg>
              <Icon name="play" size={20} />
            </span>
            <div className="resume-text">
              <h3 className="card-title">{item.title}</h3>
              <p className="card-meta">
                {code && <span className="card-ep">{code}</span>}
                {entry.episode_name && <span className="card-ep-name">{entry.episode_name}</span>}
                {entry.up_next ? <span className="card-tag">{t('watch.nextTag')}</span> : left && <span className="card-left">{left}</span>}
              </p>
            </div>
          </div>
        </div>
      </Link>
      <button
        type="button"
        className="save-chip card-remove"
        data-preview-hold=""
        aria-label={t('watch.removeLabel', { title: item.title })}
        title={t('watch.removeTitle')}
        onClick={onRemove}
      >
        <Icon name="close" size={15} stroke={2.2} />
      </button>
    </article>
  )
})

/** "New episodes of your shows": the first unseen new episode of a series. */
export const NewEpisodeCard = memo(function NewEpisodeCard({ ep }: { ep: NewEpisode }) {
  const { t } = useI18n()
  const code = epCode(ep.season, ep.episode)
  const date = formatDate(ep.air_date)
  const spoil = usePrefs().spoiler && !ep.item.backdrop && !!ep.still
  return (
    <article className="card card-wide card-watch">
      <Link
        to={playPath('tv', ep.item.id, ep.season, ep.episode)}
        className="card-link"
        aria-label={t('watch.playEpisode', { title: ep.item.title, code: code ?? '' })}
      >
        <div className={`card-poster${spoil ? ' is-spoiler' : ''}`}>
          <Art src={ep.item.backdrop ?? ep.still} alt="" />
          <span className="card-watch-play" aria-hidden="true">
            <Icon name="play" size={20} />
          </span>
          <span className="card-new">{t('watch.newCount', { n: ep.count })}</span>
          <div className="card-wide-text">
            <h3 className="card-title">{ep.item.title}</h3>
            <p className="card-meta">
              <span className="card-ep">{code}</span>
              {ep.name && <span className="card-ep-name">{ep.name}</span>}
              {date && <span className="card-left">{date}</span>}
            </p>
          </div>
        </div>
      </Link>
    </article>
  )
})
