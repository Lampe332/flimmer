import { memo } from 'react'
import { Link } from 'react-router'
import { useI18n } from '../i18n'
import { playPath, titlePath, type HistoryEntry } from '../lib/api'
import { locale, typeLabel } from '../lib/format'
import { epCode, remaining } from '../lib/progress'
import Icon from './Icon'
import { WideImg } from './PosterCard'
import { ProgressBar } from './WatchCards'

/** One watched movie or episode in the History timeline: large still, state badge, resume and remove. */
export const HistoryCard = memo(function HistoryCard({ h, dated, onRemove }: { h: HistoryEntry; dated: boolean; onRemove: () => void }) {
  const { t } = useI18n()
  const code = epCode(h.season, h.episode)
  const tv = h.item.type === 'tv'
  const to = tv && h.season !== null ? `${titlePath(h.item)}?staffel=${h.season}` : titlePath(h.item)
  const when = new Date(h.watched_at)
  const stamp = new Intl.DateTimeFormat(
    locale(),
    dated ? { day: 'numeric', month: 'short' } : { hour: '2-digit', minute: '2-digit' },
  ).format(when)
  const open = !h.finished && h.duration > 0
  const left = open ? remaining(h.position, h.duration) : null
  const art = h.still ?? h.item.backdrop
  const name = `${h.item.title}${code ? ` ${code}` : ''}`
  return (
    <article className="card card-wide card-watch lx-hcard">
      <Link to={to} className="card-link" aria-label={name}>
        <div className="card-poster">
          {art ? (
            <WideImg src={art} alt="" />
          ) : (
            <div className="card-noposter" aria-hidden="true">
              <Icon name="film" size={28} />
            </div>
          )}
          <span className={`lx-badge${h.finished ? ' is-done' : ''}`}>
            {h.finished ? <Icon name="check" size={13} stroke={2.4} /> : <Icon name="clock" size={13} />}
            {h.manual ? t('hist.marked') : h.finished ? t('ep.seen') : left}
          </span>
          <div className="card-wide-text">
            <h3 className="card-title">{h.item.title}</h3>
            <p className="card-meta">
              {tv ? (
                <>
                  {code && <span className="card-ep">{code}</span>}
                  {h.episode_name && <span className="card-ep-name">{h.episode_name}</span>}
                </>
              ) : (
                <span>
                  {typeLabel(h.item.type)}
                  {h.item.year ? ` · ${h.item.year}` : ''}
                </span>
              )}
              <time className="lx-stamp" dateTime={h.watched_at}>
                {stamp}
              </time>
            </p>
          </div>
          {open && <ProgressBar position={h.position} duration={h.duration} />}
        </div>
      </Link>
      {open && (
        <Link
          to={playPath(h.item.type, h.item.id, h.season ?? 1, h.episode ?? 1)}
          className="lx-resume"
          aria-label={`${name}, ${t('watch.resume')}`}
          title={t('common.play')}
        >
          <Icon name="play" size={18} />
        </Link>
      )}
      <button
        type="button"
        className="save-chip card-remove"
        aria-label={t('hist.removeLabel', { title: name })}
        title={t('hist.removeTitle')}
        onClick={onRemove}
      >
        <Icon name="close" size={15} stroke={2.2} />
      </button>
    </article>
  )
})
