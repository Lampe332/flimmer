import { memo } from 'react'
import { Link } from 'react-router'
import { useI18n } from '../i18n'
import { playPath, titlePath, type ContinueEntry, type HistoryEntry } from '../lib/api'
import { locale, typeLabel } from '../lib/format'
import { usePrefs } from '../lib/prefs'
import { epCode, ratio, remaining } from '../lib/progress'
import Icon from './Icon'
import { useCardHandlers, WideImg } from './PosterCard'
import { ProgressBar } from './WatchCards'

/**
 * A history row; `bundle`: episodes of one show from one day, shown as one card (`season`: null when they come from several).
 * `episodes` holds them newest first; `watched` says that at least one was really played, not only marked by hand.
 */
export type HistoryRow = HistoryEntry & { bundle?: { n: number; season: number | null; watched?: boolean; episodes?: HistoryEntry[] } }

export const isOpen = (h: HistoryEntry) => !h.finished && h.duration > 0

/** "S2E4–E6" for episodes in a row, else only the season. */
function bundleCode(season: number | null, episodes: HistoryEntry[]): string {
  if (season === null) return ''
  const eps = episodes.flatMap((e) => e.episode ?? []).sort((a, b) => a - b)
  const [from, to] = [eps[0], eps[eps.length - 1]]
  return from !== undefined && to !== undefined && to - from === eps.length - 1 ? `${epCode(season, from)}–E${to}` : `S${season}`
}

const formats = new Map<string, Intl.DateTimeFormat>()
/** Building an Intl.DateTimeFormat is far slower than using one: one per locale and kind instead of one per card. */
export function dateFormat(kind: 'day' | 'time' | 'weekday' | 'month' | 'monthYear' | 'date' | 'dateYear' | 'weekdayDate'): Intl.DateTimeFormat {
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
      date: { day: 'numeric', month: 'long' },
      weekdayDate: { weekday: 'long', day: 'numeric', month: 'long' },
      dateYear: { day: 'numeric', month: 'long', year: 'numeric' },
    }
    f = new Intl.DateTimeFormat(loc, opts[kind])
    formats.set(key, f)
  }
  return f
}

/** One watched movie or episode in the History timeline: large still, state badge, resume and remove. `links`: for videos without a title page. */
export const HistoryCard = memo(function HistoryCard({
  h,
  dated,
  links,
  onRemove,
  onOpen,
}: {
  h: HistoryRow
  dated: boolean
  links?: { title: string; play: string; state: unknown }
  onRemove: (h: HistoryRow) => void
  /** shows the episodes of a bundle */
  onOpen?: (h: HistoryRow) => void
}) {
  const { t } = useI18n()
  const b = h.bundle
  const played = !!b?.watched
  const code = b ? (played ? bundleCode(b.season, b.episodes ?? []) : '') : epCode(h.season, h.episode)
  const bundleText = played ? t('liste.episodes', { n: b?.n ?? 0 }) : b ? (b.season !== null ? t('hist.markedSeason', { s: b.season, n: b.n }) : t('hist.markedEps', { n: b.n })) : ''
  const tv = h.item.type === 'tv'
  const season = b ? b.season : h.season
  const to = links ? links.title : tv && season !== null ? `${titlePath(h.item)}?staffel=${season}` : titlePath(h.item)
  const when = new Date(h.watched_at)
  const stamp = dateFormat(dated ? 'day' : 'time').format(when)
  // a bundle is unfinished as long as one of its episodes is: that one can be resumed
  const at = b?.episodes?.find(isOpen) ?? h
  const open = isOpen(at)
  const left = open ? remaining(at.position, at.duration) : null
  const art = (b ? h.item.backdrop : null) ?? h.still ?? h.item.backdrop
  const name = `${h.item.title}${code ? ` ${code}` : ''}${b ? `, ${bundleText}` : ''}`
  return (
    <article className="card card-wide card-watch lx-hcard">
      <Link to={to} state={links?.state} className="card-link" aria-label={name}>
        <div className="card-poster">
          {art ? (
            <WideImg src={art} alt="" />
          ) : (
            <div className="card-noposter" aria-hidden="true">
              <Icon name="film" size={28} />
            </div>
          )}
          <span className={`lx-badge${open ? '' : ' is-done'}`}>
            {open ? <Icon name="clock" size={13} /> : <Icon name="check" size={13} stroke={2.4} />}
            {open ? left : h.manual && !played ? t('hist.marked') : t('ep.seen')}
          </span>
          <div className="card-wide-text">
            <h3 className="card-title">{h.item.title}</h3>
            <p className="card-meta">
              {tv ? (
                <>
                  {code && <span className="card-ep">{code}</span>}
                  {b && !(played && onOpen) && <span className="card-ep-name">{bundleText}</span>}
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
          {open && <ProgressBar position={at.position} duration={at.duration} />}
        </div>
      </Link>
      {open && (
        <Link
          to={links ? links.play : playPath(at.item.type, at.item.id, at.season ?? 1, at.episode ?? 1)}
          className="lx-resume"
          aria-label={`${name}, ${t('watch.resume')}`}
          title={t('common.play')}
        >
          <Icon name="play" size={18} />
        </Link>
      )}
      {b?.episodes && onOpen && (
        <button type="button" className="lx-eps-btn" aria-label={t('liste.histEpisodes', { title: h.item.title })} aria-haspopup="dialog" onClick={() => onOpen(h)}>
          {t('liste.episodes', { n: b.n })}
          <Icon name="down" size={14} stroke={2.2} />
        </button>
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

/**
 * "Continue watching" on the history page: a landscape card that plays straight away on
 * a click. Resting the mouse on it opens the same preview as every other cover; over the card's own buttons it stays shut.
 */
export const ResumeCard = memo(function ResumeCard({ entry, onRemove }: { entry: ContinueEntry; onRemove: () => void }) {
  const { t } = useI18n()
  const { item } = entry
  const code = epCode(entry.season, entry.episode)
  const left = entry.up_next ? null : remaining(entry.position, entry.duration)
  const label = [item.title, code, entry.up_next ? t('watch.nextEpisode') : t('watch.resume')].filter(Boolean).join(', ')
  const to = playPath(item.type, item.id, entry.season ?? 1, entry.episode ?? 1)
  // spoiler guard: the next episode's own still (shown only when the series has no backdrop) is not seen yet
  const spoil = usePrefs().spoiler && !!entry.up_next && !item.backdrop && !!entry.still
  const on = useCardHandlers(item)
  return (
    <article className="card card-wide card-watch card-resume" {...on}>
      <Link to={to} className="card-link" aria-label={label}>
        <div className={`card-poster${spoil ? ' is-spoiler' : ''}`}>
          {item.backdrop || entry.still ? (
            <WideImg src={item.backdrop ?? entry.still ?? ''} alt="" />
          ) : (
            <div className="card-noposter" aria-hidden="true">
              <Icon name="film" size={28} />
            </div>
          )}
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
