import { memo } from 'react'
import { Link } from 'react-router'
import { useI18n } from '../i18n'
import { playPath, titlePath, type HistoryEntry } from '../lib/api'
import { locale, typeLabel } from '../lib/format'
import { epCode, remaining } from '../lib/progress'
import Icon from './Icon'
import { WideImg } from './PosterCard'
import { ProgressBar } from './WatchCards'

/** A history row; `bundle`: episodes of one show marked by hand on one day, shown as one card. */
export type HistoryRow = HistoryEntry & { bundle?: { n: number; season: number | null } }

const formats = new Map<string, Intl.DateTimeFormat>()
/** Building an Intl.DateTimeFormat is far slower than using one: one per locale and kind instead of one per card. */
export function dateFormat(kind: 'day' | 'time' | 'weekday' | 'month' | 'monthYear'): Intl.DateTimeFormat {
  const loc = locale()
  const key = `${loc}|${kind}`
  let f = formats.get(key)
  if (!f) {
    const opts: Record<typeof kind, Intl.DateTimeFormatOptions> = {
      day: { day: 'numeric', month: 'short' },
      time: { hour: '2-digit', minute: '2-digit' },
      weekday: { weekday: 'long' },
      month: { month: 'long' },
      monthYear: { month: 'long', year: 'numeric' },
    }
    f = new Intl.DateTimeFormat(loc, opts[kind])
    formats.set(key, f)
  }
  return f
}

/** One watched movie or episode in the History timeline: large still, state badge, resume and remove. */
export const HistoryCard = memo(function HistoryCard({ h, dated, onRemove }: { h: HistoryRow; dated: boolean; onRemove: (h: HistoryRow) => void }) {
  const { t } = useI18n()
  const b = h.bundle
  const code = b ? '' : epCode(h.season, h.episode)
  const bundleText = b ? (b.season !== null ? t('hist.markedSeason', { s: b.season, n: b.n }) : t('hist.markedEps', { n: b.n })) : ''
  const tv = h.item.type === 'tv'
  const season = b ? b.season : h.season
  const to = tv && season !== null ? `${titlePath(h.item)}?staffel=${season}` : titlePath(h.item)
  const when = new Date(h.watched_at)
  const stamp = dateFormat(dated ? 'day' : 'time').format(when)
  const open = !h.finished && h.duration > 0
  const left = open ? remaining(h.position, h.duration) : null
  const art = (b ? h.item.backdrop : null) ?? h.still ?? h.item.backdrop
  const name = `${h.item.title}${code ? ` ${code}` : ''}${b ? `, ${bundleText}` : ''}`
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
                  {b && <span className="card-ep-name">{bundleText}</span>}
                  {code && <span className="card-ep">{code}</span>}
                  {!b && h.episode_name && <span className="card-ep-name">{h.episode_name}</span>}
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
        onClick={() => onRemove(h)}
      >
        <Icon name="close" size={15} stroke={2.2} />
      </button>
    </article>
  )
})
