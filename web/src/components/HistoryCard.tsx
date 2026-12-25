import { memo } from 'react'
import { Link } from 'react-router'
import { useI18n } from '../i18n'
import { playPath, titlePath, type HistoryEntry } from '../lib/api'
import { locale, typeLabel } from '../lib/format'
import { epCode, ratio, remaining } from '../lib/progress'
import Icon from './Icon'

/** A history row; `bundle`: episodes of one show marked by hand on one day, shown as one card. */
export type HistoryRow = HistoryEntry & { bundle?: { n: number; season: number | null } }

const formats = new Map<string, Intl.DateTimeFormat>()
/** Building an Intl.DateTimeFormat is far slower than using one: one per locale and kind instead of one per card. */
export function dateFormat(kind: 'time' | 'weekday' | 'date' | 'dateYear'): Intl.DateTimeFormat {
  const loc = locale()
  const key = `${loc}|${kind}`
  let f = formats.get(key)
  if (!f) {
    const opts: Record<typeof kind, Intl.DateTimeFormatOptions> = {
      time: { hour: '2-digit', minute: '2-digit' },
      weekday: { weekday: 'long' },
      date: { day: 'numeric', month: 'long' },
      dateYear: { day: 'numeric', month: 'long', year: 'numeric' },
    }
    f = new Intl.DateTimeFormat(loc, opts[kind])
    formats.set(key, f)
  }
  return f
}

/** One watched movie or episode of a day: picture, what and when, how far; resume and remove at the end of the row. */
export const HistoryCard = memo(function HistoryCard({ h, onRemove }: { h: HistoryRow; onRemove: (h: HistoryRow) => void }) {
  const { t } = useI18n()
  const b = h.bundle
  const code = b ? '' : epCode(h.season, h.episode)
  const bundleText = b ? (b.season !== null ? t('hist.markedSeason', { s: b.season, n: b.n }) : t('hist.markedEps', { n: b.n })) : ''
  const tv = h.item.type === 'tv'
  const season = b ? b.season : h.season
  const to = tv && season !== null ? `${titlePath(h.item)}?staffel=${season}` : titlePath(h.item)
  const open = !h.finished && h.duration > 0
  const left = open ? remaining(h.position, h.duration) : null
  const art = (b ? h.item.backdrop : null) ?? h.still ?? h.item.backdrop
  const name = `${h.item.title}${code ? ` ${code}` : ''}${b ? `, ${bundleText}` : ''}`
  const what = tv ? (b ? bundleText : [code, h.episode_name].filter(Boolean).join(', ')) : [typeLabel(h.item.type), h.item.year].filter(Boolean).join(', ')
  return (
    <li className="ml-h">
      <Link to={to} className="ml-row" aria-label={name}>
        <span className="ml-row-pic">
          {art ? <img src={art} alt="" loading="lazy" decoding="async" /> : <Icon name="film" size={20} />}
          {open && (
            <span className="card-progress">
              <span style={{ width: `${Math.round(ratio(h.position, h.duration) * 100)}%` }} />
            </span>
          )}
        </span>
        <span className="ml-row-text">
          <b>{h.item.title}</b>
          <small>{what}</small>
          <span className="ml-h-when">
            <time dateTime={h.watched_at}>{dateFormat('time').format(new Date(h.watched_at))}</time>
            <span className={h.finished ? 'is-done' : undefined}>
              {h.finished && <Icon name="check" size={14} stroke={2.4} />}
              {h.manual ? t('hist.marked') : h.finished ? t('ep.seen') : left}
            </span>
          </span>
        </span>
      </Link>
      <span className="ml-h-acts">
        {open && (
          <Link
            to={playPath(h.item.type, h.item.id, h.season ?? 1, h.episode ?? 1)}
            className="ml-icon"
            aria-label={`${name}, ${t('watch.resume')}`}
            title={t('watch.resume')}
          >
            <Icon name="play" size={18} />
          </Link>
        )}
        <button
          type="button"
          className="ml-icon is-remove"
          aria-label={t('hist.removeLabel', { title: name })}
          title={t('hist.removeTitle')}
          onClick={() => onRemove(h)}
        >
          <Icon name="close" size={17} />
        </button>
      </span>
    </li>
  )
})
