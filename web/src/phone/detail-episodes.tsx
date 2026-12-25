import { useEffect, useRef, useState, type MouseEvent, type PointerEvent } from 'react'
import { useQuery } from '@tanstack/react-query'
import { Link, useNavigate } from 'react-router'
import Icon from '../components/Icon'
import Sheet from '../components/Sheet'
import { ErrorState } from '../components/States'
import { hideAction, showAction, showUndo } from '../components/Toasts'
import { useI18n } from '../i18n'
import { api, playPath, type Details, type Progress, type Season } from '../lib/api'
import { formatDate, formatRuntime, isUpcoming } from '../lib/format'
import { usePrefs } from '../lib/prefs'
import { epCode, ratio, remaining, useMarkEpisode, useMarkTitle, useProgress, type Ep } from '../lib/progress'
import { useTorrents } from '../lib/torrents'
import { afterSheet, Dots } from './detail-more'
import { ListRow } from './ui'

const REAL_KEPT = 'ep-real-kept'
const HOLD_MS = 450
/** Rows shown before "all episodes": the current one, one before it, a few after. */
const WINDOW = 6

/** Swallows the one click a held finger leaves behind: it would start the episode, or hit the new sheet's shade and close it. */
function swallowClick() {
  const eat = (e: Event) => {
    e.preventDefault()
    e.stopPropagation()
  }
  const release = () => {
    window.removeEventListener('pointerup', release, true)
    window.removeEventListener('pointercancel', release, true)
    window.setTimeout(() => window.removeEventListener('click', eat, true), 80)
  }
  window.addEventListener('click', eat, true)
  window.addEventListener('pointerup', release, true)
  window.addEventListener('pointercancel', release, true)
}

/** Holding a row opens its sheet. */
function useHold(onHold: () => void) {
  const timer = useRef(0)
  const at = useRef({ x: 0, y: 0 })
  const stop = () => window.clearTimeout(timer.current)
  useEffect(() => stop, [])
  return {
    onPointerDown: (e: PointerEvent) => {
      if (e.pointerType === 'mouse' || !e.isPrimary) return
      at.current = { x: e.clientX, y: e.clientY }
      stop()
      timer.current = window.setTimeout(() => {
        swallowClick()
        navigator.vibrate?.(12)
        onHold()
      }, HOLD_MS)
    },
    onPointerMove: (e: PointerEvent) => {
      if (Math.hypot(e.clientX - at.current.x, e.clientY - at.current.y) > 10) stop()
    },
    onPointerUp: stop,
    onPointerCancel: stop,
    onContextMenu: (e: MouseEvent) => e.preventDefault(),
  }
}

type Episode = Awaited<ReturnType<typeof api.season>>['episodes'][number]
const isDone = (rows: Progress[], s: number, e: number) => rows.some((r) => r.season === s && r.episode === e && r.finished)
const doneIn = (rows: Progress[], s: Season) => Math.min(s.episode_count, rows.filter((r) => r.season === s.season_number && r.finished).length)

type Props = {
  d: Details
  season: number
  /** Where "Weiterschauen" goes on: the list opens there. */
  target: Ep
  onSeason: (n: number) => void
  onDownload: () => void
}

export default function Episodes({ d, season, target, onSeason, onDownload }: Props) {
  const { t } = useI18n()
  const navigate = useNavigate()
  const q = useQuery({
    queryKey: ['season', d.id, season],
    queryFn: () => api.season(d.id, season),
    // season switch: the old list stays, dimmed, until the new one is there
    placeholderData: (prev, prevQuery) => (prevQuery?.queryKey[1] === d.id ? prev : undefined),
  })
  const progress = useProgress('tv', d.id)
  const rows = progress.data ?? []
  const markEp = useMarkEpisode(d.id)
  const markSeason = useMarkTitle('tv', d.id)
  const torrents = useTorrents()
  const { spoiler } = usePrefs()
  const [pick, setPick] = useState(false)
  const [sheet, setSheet] = useState<Episode | null>(null)
  const [sheetOpen, setSheetOpen] = useState(false)
  const [from, setFrom] = useState<number | null>(null)
  const [all, setAll] = useState(false)
  const busy = useRef(false)
  // Opening an episode's sheet pins the window: marking it must not push the rows away under the thumb.
  useEffect(() => {
    setFrom(null)
    setAll(false)
  }, [season, d.id])

  const stale = q.isPlaceholderData
  const shown = stale ? (q.data?.season_number ?? season) : season
  const eps = q.data?.episodes ?? []
  const cur = target.s === shown ? eps.findIndex((x) => x.episode_number === target.e) : 0
  // One or two episodes before the current one are simply shown; a button for them would cost as much room.
  const skip = Math.min(cur - 1, eps.length - WINDOW)
  const start = from ?? (skip > 2 ? skip : 0)
  const end = all ? eps.length : Math.min(eps.length, Math.max(start, cur - 1) + WINDOW)

  const label = (n: number) => (n === 0 ? t('htitel.extras') : t('htitel.season', { n }))
  const seasonInfo = (s: Season) => {
    const done = doneIn(rows, s)
    return done > 0 ? t('htitel.epSeen', { a: done, b: s.episode_count }) : s.episode_count === 1 ? t('htitel.epOne') : t('htitel.epCount', { n: s.episode_count })
  }
  const here = d.seasons.find((s) => s.season_number === season)
  const aired = eps.filter((x) => !isUpcoming(x.air_date))
  const seasonDone = !stale && aired.length > 0 && aired.every((x) => isDone(rows, shown, x.episode_number))

  const onDevice = new Set<number>()
  for (const x of torrents.data?.torrents ?? []) {
    if (x.media?.type !== 'tv' || x.media.id !== d.id) continue
    for (const f of x.files ?? []) if (f.video && f.season === shown && f.episode != null && f.size > 0 && f.downloaded >= f.size) onDevice.add(f.episode)
    if (x.state === 'completed' && x.media.season === shown && x.media.episode != null) onDevice.add(x.media.episode)
  }

  const meta = (x?: Episode) => ({ item: d, episode_name: x?.name, still: x?.still })
  const mark = (x: Episode, watched: boolean) => {
    onSeason(shown)
    markEp.mutate(
      { s: shown, e: x.episode_number, watched, meta: meta(x) },
      {
        // An episode really watched to the end keeps its history entry: say so instead of a check that seems stuck.
        onSuccess: async () => {
          if (watched) return
          const now = await progress.refetch()
          if (!isDone(now.data ?? [], shown, x.episode_number)) return
          showAction(REAL_KEPT, t('ep.realKept'), t('ep.toHistory'), () => navigate('/verlauf'))
          window.setTimeout(() => hideAction(REAL_KEPT), 6000)
        },
      },
    )
  }
  /** Everything up to this episode, earlier seasons included. Undo takes back only what this changed. */
  const markUntil = async (x: Episode) => {
    if (busy.current) return
    busy.current = true
    onSeason(shown)
    const before = rows
    const seasons = shown > 0 ? d.seasons.filter((s) => s.season_number > 0 && s.season_number < shown && doneIn(before, s) < s.episode_count) : []
    // the chosen episode goes last, so "Weiterschauen" continues right after it
    const singles = eps.filter((y) => y.episode_number <= x.episode_number && !isUpcoming(y.air_date) && !isDone(before, shown, y.episode_number))
    const undo = async () => {
      for (const y of singles) await markEp.mutateAsync({ s: shown, e: y.episode_number, watched: false, meta: meta(y) })
      for (const s of seasons) {
        if (doneIn(before, s) === 0) await markSeason.mutateAsync({ s: s.season_number, watched: false, meta: meta() })
        else
          for (let e = 1; e <= s.episode_count; e++)
            if (!isDone(before, s.season_number, e)) await markEp.mutateAsync({ s: s.season_number, e, watched: false, meta: meta() })
      }
    }
    try {
      for (const s of seasons) await markSeason.mutateAsync({ s: s.season_number, watched: true, meta: meta() })
      for (const y of singles) await markEp.mutateAsync({ s: shown, e: y.episode_number, watched: true, meta: meta(y) })
      showUndo(t('htitel.untilDone', { ep: epCode(shown, x.episode_number) ?? '' }), () => void undo().catch(() => progress.refetch()))
    } catch {
      void progress.refetch()
      showAction('htitel-until', t('htitel.untilFail'), t('htitel.retry'), () => void markUntil(x))
    }
    busy.current = false
  }
  const open = (x: Episode) => {
    setFrom(start)
    setSheet(x)
    setSheetOpen(true)
  }
  const act = (fn: () => void) => () => {
    setSheetOpen(false)
    afterSheet(fn)
  }
  const hidden = (x: Episode) => {
    const p = rows.find((r) => r.season === shown && r.episode === x.episode_number)
    return spoiler && !p?.finished && !(p && p.position >= 30)
  }

  return (
    <section className="pd-sec pd-eps" aria-labelledby="pd-eps">
      <div className="pd-eps-head">
        <h2 id="pd-eps">{t('detail.episodes')}</h2>
        <button type="button" className="pd-season" aria-haspopup="dialog" aria-label={`${t('season.pick')}: ${label(season)}`} onClick={() => setPick(true)}>
          <span>
            {label(season)}
            <Icon name="down" size={18} />
          </span>
        </button>
      </div>
      {here && doneIn(rows, here) > 0 && <p className="pd-eps-sum">{seasonInfo(here)}</p>}

      {q.error ? (
        <ErrorState error={q.error} onRetry={() => void q.refetch()} />
      ) : q.isPending || progress.isPending ? (
        <ol className="pd-eps-list" aria-busy="true" aria-label={t('common.loading')}>
          {Array.from({ length: Math.min(WINDOW, here?.episode_count || WINDOW) }, (_, i) => (
            <li key={`skel-${i}`} className="pd-ep" aria-hidden="true">
              <div className="pd-ep-main">
                <span className="pd-still skel" />
                <span className="pd-ep-text">
                  <span className="skel skel-line" />
                  <span className="skel skel-line short" />
                </span>
              </div>
            </li>
          ))}
        </ol>
      ) : eps.length === 0 ? (
        <p className="pd-quiet">{t('ep.none')}</p>
      ) : (
        <>
          {start > 0 && (
            <button type="button" className="pd-morebtn" onClick={() => setFrom(0)}>
              {t('htitel.earlier', { n: start })}
              <span className="pd-turn is-up">
                <Icon name="down" size={18} />
              </span>
            </button>
          )}
          <ol className={`pd-eps-list${stale ? ' is-stale' : ''}`} aria-busy={stale || undefined}>
            {eps.slice(start, end).map((x) => (
              <Row
                key={x.episode_number}
                x={x}
                to={playPath('tv', d.id, shown, x.episode_number)}
                p={rows.find((r) => r.season === shown && r.episode === x.episode_number)}
                blur={hidden(x)}
                current={target.s === shown && target.e === x.episode_number}
                onDevice={onDevice.has(x.episode_number)}
                onMore={() => open(x)}
              />
            ))}
          </ol>
          {end < eps.length && (
            <button type="button" className="pd-morebtn" onClick={() => (setFrom(0), setAll(true))}>
              {t('htitel.rest', { n: eps.length })}
              <Icon name="down" size={18} />
            </button>
          )}
        </>
      )}

      <Sheet open={pick} onClose={() => setPick(false)} title={t('season.pick')} className="pd-sheet">
        <div role="radiogroup" aria-label={t('season.pick')}>
          {d.seasons.map((s) => {
            const done = doneIn(rows, s)
            return (
              <button
                key={s.season_number}
                type="button"
                role="radio"
                aria-checked={s.season_number === season}
                className="p-row"
                onClick={() => {
                  setPick(false)
                  afterSheet(() => onSeason(s.season_number))
                }}
              >
                <span className="p-row-text">
                  <span className="p-row-title">{label(s.season_number)}</span>
                  <span className="p-row-hint">{[s.air_date?.slice(0, 4), seasonInfo(s)].filter(Boolean).join(' · ')}</span>
                  {done > 0 && done < s.episode_count && <Bar k={done / s.episode_count} />}
                </span>
                {s.season_number === season && (
                  <span className="p-row-check">
                    <Icon name="check" size={20} />
                  </span>
                )}
              </button>
            )
          })}
        </div>
        {season > 0 && aired.length > 0 && !stale && (
          <div className="pd-sheet-foot">
            <ListRow
              icon="check"
              title={t(seasonDone ? 'mark.seasonUndoLabel' : 'mark.seasonLabel', { n: season })}
              onClick={() => {
                setPick(false)
                afterSheet(() => {
                  onSeason(season)
                  markSeason.mutate({ s: season, watched: !seasonDone, meta: meta() })
                })
              }}
            />
          </div>
        )}
      </Sheet>

      <Sheet open={sheetOpen} onClose={() => setSheetOpen(false)} title={sheet ? `${sheet.episode_number}. ${sheet.name}` : ''} className="pd-sheet">
        {sheet && (
          <>
            {sheet.overview && !hidden(sheet) && <p className="pd-sheet-note">{sheet.overview}</p>}
            {!isUpcoming(sheet.air_date) && (
              <>
                <ListRow icon="play" title={t('htitel.epPlay')} onClick={act(() => navigate(playPath('tv', d.id, shown, sheet.episode_number)))} />
                <ListRow
                  icon="check"
                  title={t(isDone(rows, shown, sheet.episode_number) ? 'mark.unwatched' : 'mark.watched')}
                  onClick={act(() => mark(sheet, !isDone(rows, shown, sheet.episode_number)))}
                />
                {(sheet.episode_number > 1 || shown > 1) && <ListRow icon="layers" title={t('htitel.until')} hint={t('htitel.untilHint')} onClick={act(() => void markUntil(sheet))} />}
              </>
            )}
            <ListRow icon="download" title={t('dl.seasonLoad', { n: shown })} onClick={act(onDownload)} />
          </>
        )}
      </Sheet>
    </section>
  )
}

export const Bar = ({ k }: { k: number }) => (
  <span className="pd-bar" aria-hidden="true">
    <span style={{ transform: `scaleX(${Math.min(1, Math.max(0.02, k))})` }} />
  </span>
)

type RowProps = { x: Episode; to: string; p?: Progress; blur: boolean; current: boolean; onDevice: boolean; onMore: () => void }

function Row({ x, to, p, blur, current, onDevice, onMore }: RowProps) {
  const { t } = useI18n()
  const hold = useHold(onMore)
  const upcoming = isUpcoming(x.air_date)
  const seen = !!p?.finished
  const started = !!p && !seen && p.position >= 30 && p.duration > 0
  const facts = upcoming
    ? [t('ep.airs', { date: formatDate(x.air_date) ?? t('ep.unknownDate') })]
    : [started ? remaining(p.position, p.duration) : formatRuntime(x.runtime), !started && formatDate(x.air_date), onDevice && t('ep.onDevice')]
  const body = (
    <>
      <span className={`pd-still${blur ? ' is-blur' : ''}`}>
        {x.still ? <img src={x.still} alt="" loading="lazy" decoding="async" width={300} height={169} draggable={false} /> : <Icon name="film" size={22} />}
        {seen && (
          <span className="pd-seen">
            <Icon name="check" size={14} stroke={3} />
            <span className="sr-only">{t('ep.seen')}</span>
          </span>
        )}
        {started && <Bar k={ratio(p.position, p.duration)} />}
      </span>
      <span className="pd-ep-text">
        <span className="pd-ep-name">
          {x.episode_number}. {x.name}
        </span>
        <span className="pd-ep-facts">{facts.filter(Boolean).join(' · ')}</span>
      </span>
    </>
  )
  return (
    <li className={`pd-ep${current ? ' is-current' : ''}${seen ? ' is-seen' : ''}${upcoming ? ' is-upcoming' : ''}`}>
      {upcoming ? (
        <div className="pd-ep-main">{body}</div>
      ) : (
        <Link to={to} className="pd-ep-main" draggable={false} aria-current={current || undefined} {...hold}>
          {body}
        </Link>
      )}
      <button type="button" className="pd-ep-more" aria-haspopup="dialog" aria-label={t('htitel.epMore', { n: x.episode_number })} onClick={onMore}>
        <Dots />
      </button>
    </li>
  )
}
