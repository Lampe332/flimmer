import { memo, useSyncExternalStore } from 'react'
import { Link } from 'react-router'
import { useI18n } from '../i18n'
import { playPath, titlePath, type ContinueEntry, type Item, type NewEpisode } from '../lib/api'
import type { CalendarEntry, FreeHit } from '../lib/extra'
import { formatDate, formatRuntime, locale } from '../lib/format'
import { useIsTablet } from '../lib/platform'
import { usePrefs } from '../lib/prefs'
import { ratio, remaining, useHideContinue } from '../lib/progress'
import { useOpenSheet } from '../phone/home-press'
import { channelName } from './free/channels'
import Icon from './Icon'
import { useCardHandlers, WideImg } from './PosterCard'
import SaveButton from './SaveButton'
import { showUndo } from './Toasts'

/** "heute", "morgen", then "Fr., 2. Jan."; `iso` is a calendar day in the viewer's own time. */
function dayLabel(iso: string): string {
  const day = new Date(`${iso}T00:00:00`)
  const days = Math.round((day.getTime() - new Date().setHours(0, 0, 0, 0)) / 86_400_000)
  if (days === 0 || days === 1) return new Intl.RelativeTimeFormat(locale(), { numeric: 'auto' }).format(days, 'day')
  return day.toLocaleDateString(locale(), { weekday: 'short', day: 'numeric', month: 'short' })
}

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

/** "S1 F3" / "S1 E3", as people say it. */
export function useEpLabel() {
  const { t } = useI18n()
  return (s: number | null, e: number | null) => (s === null || e === null ? null : t('start.ep', { s, e }))
}

/**
 * "Continue watching": landscape card that plays straight away on a click. It says everything itself, so no preview
 * opens over it; the two small buttons lead to the title page and take it off the list. A tablet has one button for the
 * sheet that holding the card opens too.
 */
export const ContinueCard = memo(function ContinueCard({ entry, onRemove }: { entry: ContinueEntry; onRemove: () => void }) {
  const { t } = useI18n()
  const tablet = useIsTablet()
  const openSheet = useOpenSheet()
  const { item } = entry
  const code = useEpLabel()(entry.season, entry.episode)
  const left = entry.up_next ? t('watch.nextTag') : remaining(entry.position, entry.duration)
  const label = [item.title, code, entry.up_next ? t('watch.nextEpisode') : t('watch.resume')].filter(Boolean).join(', ')
  const to = playPath(item.type, item.id, entry.season ?? 1, entry.episode ?? 1)
  // spoiler guard: the next episode's own still (shown only when the series has no backdrop) is not seen yet
  const spoil = usePrefs().spoiler && !!entry.up_next && !item.backdrop && !!entry.still
  const on = useCardHandlers(item)
  return (
    <article className="card card-wide card-watch card-resume" data-preview-hold="" {...on}>
      <Link to={to} className="card-link" data-entry={`${item.type}/${item.id}`} aria-label={label}>
        <div className={`card-poster${spoil ? ' is-spoiler' : ''}`}>
          <Art src={item.backdrop ?? entry.still} alt="" />
          <div className="card-wide-text">
            <span className="card-watch-play" aria-hidden="true">
              <Icon name="play" size={20} />
            </span>
            <div className="resume-text">
              <h3 className="card-title">{item.title}</h3>
              <p className="card-meta">
                {code && <span className="card-ep">{code}</span>}
                {left && <span className="card-left">{left}</span>}
              </p>
            </div>
            <span className="resume-bar" aria-hidden="true">
              <span style={{ transform: `scaleX(${entry.up_next ? 0 : ratio(entry.position, entry.duration)})` }} />
            </span>
          </div>
        </div>
      </Link>
      {tablet ? (
        <button type="button" className="save-chip card-more" aria-label={t('hstart.more', { title: item.title })} onClick={() => openSheet({ item, entry })}>
          <svg width="20" height="20" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
            <circle cx="12" cy="5" r="2" />
            <circle cx="12" cy="12" r="2" />
            <circle cx="12" cy="19" r="2" />
          </svg>
        </button>
      ) : (
        <>
          <Link to={titlePath(item)} className="save-chip card-info" aria-label={t('start.detailsOf', { title: item.title })} title={t('common.details')}>
            <Icon name="info" size={17} />
          </Link>
          <button
            type="button"
            className="save-chip card-remove"
            aria-label={t('watch.removeLabel', { title: item.title })}
            title={t('watch.removeTitle')}
            onClick={onRemove}
          >
            <Icon name="close" size={16} stroke={2.2} />
          </button>
        </>
      )}
    </article>
  )
})

/** Cards taken off "continue watching" that can still be brought back; the server hears of it when the time is up. */
const UNDO_MS = 5200
const leaving = new Map<string, () => void>()
let gone: ReadonlySet<string> = new Set()
const goneSubs = new Set<() => void>()
const setGone = (key: string, on: boolean) => {
  const next = new Set(gone)
  if (on) next.add(key)
  else next.delete(key)
  gone = next
  goneSubs.forEach((f) => f())
}
const onGone = (f: () => void) => {
  goneSubs.add(f)
  return () => goneSubs.delete(f)
}
if (typeof window !== 'undefined') window.addEventListener('pagehide', () => leaving.forEach((send) => send()))

/** The continue list without the cards just removed, and a remove with "undo". */
export function useContinueShelf(entries: ContinueEntry[] | undefined) {
  const { t } = useI18n()
  const hide = useHideContinue()
  const out = useSyncExternalStore(onGone, () => gone)
  const key = (i: Item) => `${i.type}-${i.id}`
  const remove = (item: Item) => {
    const k = key(item)
    if (leaving.has(k)) return
    const send = () => {
      window.clearTimeout(timer)
      leaving.delete(k)
      void hide
        .mutateAsync({ type: item.type, id: item.id })
        .catch(() => undefined)
        .finally(() => setGone(k, false))
    }
    const timer = window.setTimeout(send, UNDO_MS)
    leaving.set(k, send)
    setGone(k, true)
    showUndo(t('start.removed', { title: item.title }), () => {
      if (!leaving.delete(k)) return
      window.clearTimeout(timer)
      setGone(k, false)
    })
  }
  return { shown: entries?.filter((e) => !out.has(key(e.item))), remove }
}

/** One title that comes out in the next two weeks, with its day. */
export const SoonCard = memo(function SoonCard({ entry, date }: { entry: CalendarEntry; date: string }) {
  const { t } = useI18n()
  const code = useEpLabel()(entry.season, entry.episode)
  const on = useCardHandlers(entry.item)
  return (
    <article className="card card-wide card-watch card-dated" {...on}>
      <Link to={titlePath(entry.item)} className="card-link">
        <div className="card-poster">
          <Art src={entry.item.backdrop ?? entry.still} alt="" />
          <span className="card-date">{dayLabel(date)}</span>
          <div className="card-wide-text">
            <h3 className="card-title">{entry.item.title}</h3>
            <p className="card-meta">
              <span>{code ?? t('start.movieOut')}</span>
              {entry.episode_name && <span className="card-ep-name">{entry.episode_name}</span>}
            </p>
          </div>
        </div>
      </Link>
      <SaveButton item={entry.item} variant="chip" />
    </article>
  )
})

/** A film the public broadcasters or the Internet Archive show for free: a click plays it. */
export const FreeCard = memo(function FreeCard({ hit, item }: { hit: FreeHit; item: Item }) {
  const { t } = useI18n()
  const on = useCardHandlers(item)
  return (
    <article className="card card-wide card-watch card-dated" data-preview-hold="" {...on}>
      <Link to={`/play/frei/${encodeURIComponent(hit.id)}`} state={{ hit: { ...hit, item } }} className="card-link" aria-label={t('card.play', { title: item.title })}>
        <div className="card-poster">
          <Art src={item.backdrop} alt="" />
          <span className="card-watch-play" aria-hidden="true">
            <Icon name="play" size={20} />
          </span>
          <span className="card-date">{channelName(hit.channel)}</span>
          <div className="card-wide-text">
            <h3 className="card-title">{item.title}</h3>
            <p className="card-meta">
              {item.year && <span>{item.year}</span>}
              {hit.minutes > 0 && <span>{formatRuntime(hit.minutes)}</span>}
              {hit.age && <span>{t('frei.age', { age: hit.age })}</span>}
            </p>
          </div>
        </div>
      </Link>
      <Link to={titlePath(item)} className="save-chip card-info is-first" aria-label={t('start.detailsOf', { title: item.title })} title={t('common.details')}>
        <Icon name="info" size={17} />
      </Link>
    </article>
  )
})

/** "New episodes of your shows": the first unseen new episode of a series. */
export const NewEpisodeCard = memo(function NewEpisodeCard({ ep }: { ep: NewEpisode }) {
  const { t } = useI18n()
  const code = useEpLabel()(ep.season, ep.episode)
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
