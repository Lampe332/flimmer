import { useEffect, useLayoutEffect, useRef, useState, type ComponentProps, type KeyboardEvent, type ReactNode } from 'react'
import { createPortal, flushSync } from 'react-dom'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { Link, useNavigate } from 'react-router'
import { useI18n } from '../i18n'
import { api, playPath, type Item, type Progress, type Season } from '../lib/api'
import { formatDate, isUpcoming } from '../lib/format'
import { useIsTablet } from '../lib/platform'
import { usePrefs } from '../lib/prefs'
import { invalidateWatching, ratio, remaining, useMarkEpisode, useMarkTitle, useProgress, type Ep } from '../lib/progress'
import { useTorrents } from '../lib/torrents'
import Icon from './Icon'
import Sheet from './Sheet'
import { ErrorState } from './States'
import { hideAction, showAction, showUndo } from './Toasts'

type Episode = Awaited<ReturnType<typeof api.season>>['episodes'][number]

const REAL_KEPT = 'ep-real-kept'

export type MenuEntry = {
  key: string
  label: string
  icon?: ComponentProps<typeof Icon>['name']
  note?: string
  /** set = a choice with a check (one of several) */
  checked?: boolean
  busy?: boolean
  run: () => void
}
type Anchor = { left: number; right: number; top: number; bottom: number }

type MenuProps = { at: Anchor; label: string; items: MenuEntry[]; onClose: () => void }

/** The menu of a title, season or episode: a sheet on tablets, a small floating menu with a mouse. */
export function Menu(props: MenuProps) {
  return useIsTablet() ? <SheetMenu {...props} /> : <FloatMenu {...props} />
}

function SheetMenu({ label, items, onClose }: MenuProps) {
  const [open, setOpen] = useState(true)
  const shut = () => {
    setOpen(false)
    // the sheet slides out first
    window.setTimeout(onClose, 200)
  }
  const pick = (run: () => void) => {
    flushSync(shut)
    // the sheet takes its own history entry back; an action that opens a page has to wait for that
    let done = false
    const go = () => {
      if (done) return
      done = true
      window.removeEventListener('popstate', go)
      run()
    }
    window.addEventListener('popstate', go)
    window.setTimeout(go, 250)
  }
  return (
    <Sheet open={open} onClose={shut} title={label}>
      <div className="tt-menu-sheet" role="menu" aria-label={label}>
        {items.map((x) => (
          <MenuItem key={x.key} item={x} onPick={() => pick(x.run)} />
        ))}
      </div>
    </Sheet>
  )
}

function MenuItem({ item: x, onPick }: { item: MenuEntry; onPick: () => void }) {
  return (
    <button
      type="button"
      tabIndex={-1}
      role={x.checked === undefined ? 'menuitem' : 'menuitemradio'}
      aria-checked={x.checked}
      aria-disabled={x.busy}
      className="tt-menu-item"
      onClick={() => {
        if (!x.busy) onPick()
      }}
    >
      {x.icon && <Icon name={x.icon} size={18} />}
      <span>{x.label}</span>
      {x.note && <span className="tt-menu-note">{x.note}</span>}
      {x.checked && <Icon name="check" size={16} stroke={2.4} />}
    </button>
  )
}

/** A small menu at a button or at the pointer. Arrows, Home, End, Enter, Escape; Tab and a click outside close it. */
function FloatMenu({ at, label, items, onClose }: MenuProps) {
  const ref = useRef<HTMLDivElement>(null)
  const [pos, setPos] = useState<{ left: number; top: number } | null>(null)
  const close = useRef(onClose)
  close.current = onClose

  useLayoutEffect(() => {
    const el = ref.current
    if (!el) return
    const w = el.offsetWidth
    const h = el.offsetHeight
    const gap = 6
    const below = at.bottom + gap + h <= window.innerHeight - 8
    setPos({
      left: Math.max(8, Math.min(at.left, window.innerWidth - w - 8)),
      top: Math.max(8, below ? at.bottom + gap : at.top - gap - h),
    })
  }, [at])
  // Unseen by opacity until then: a hidden element refuses the focus while its visibility still changes.
  // Focus only once it is placed, and give it back to where it came from.
  const placed = pos !== null
  useEffect(() => {
    const el = ref.current
    if (!placed || !el) return
    const from = document.activeElement as HTMLElement | null
    const first = el.querySelector<HTMLElement>('[aria-checked="true"]') ?? el.querySelector<HTMLElement>('[role^="menuitem"]')
    first?.focus({ preventScroll: true })
    if (first) el.scrollTop = Math.max(0, first.offsetTop - el.clientHeight / 2)
    const out = (e: Event) => {
      // a press on the button that opened it is that button's own business: its click closes the menu
      const own = e.type === 'pointerdown' && from?.getAttribute('aria-haspopup') === 'menu' && from.contains(e.target as Node)
      if (!own && !el.contains(e.target as Node)) close.current()
    }
    const shut = () => close.current()
    document.addEventListener('pointerdown', out, true)
    document.addEventListener('scroll', out, true)
    window.addEventListener('resize', shut)
    return () => {
      document.removeEventListener('pointerdown', out, true)
      document.removeEventListener('scroll', out, true)
      window.removeEventListener('resize', shut)
      if (el.contains(document.activeElement) || document.activeElement === document.body) from?.focus({ preventScroll: true })
    }
  }, [placed])

  const onKey = (e: KeyboardEvent) => {
    const all = [...(ref.current?.querySelectorAll<HTMLElement>('[role^="menuitem"]') ?? [])]
    const i = all.indexOf(document.activeElement as HTMLElement)
    const to =
      e.key === 'ArrowDown' ? (i + 1) % all.length : e.key === 'ArrowUp' ? (i - 1 + all.length) % all.length : e.key === 'Home' ? 0 : e.key === 'End' ? all.length - 1 : -1
    if (to >= 0) {
      e.preventDefault()
      all[to]?.focus()
    } else if (e.key === 'Escape' || e.key === 'Tab') {
      e.preventDefault()
      e.stopPropagation()
      onClose()
    }
  }

  return createPortal(
    <div
      ref={ref}
      className="tt-menu"
      role="menu"
      aria-label={label}
      style={pos ? pos : { left: 0, top: 0, opacity: 0 }}
      onKeyDown={onKey}
      onContextMenu={(e) => e.preventDefault()}
    >
      {items.map((x) => (
        <MenuItem
          key={x.key}
          item={x}
          onPick={() => {
            // closed first, so the focus is back at its button before a window opens on top
            flushSync(onClose)
            x.run()
          }}
        />
      ))}
    </div>,
    document.body,
  )
}

/** The three dots, or any button text given as children, with the menu behind it. */
export function MenuButton({ label, items, className = '', children }: { label: string; items: MenuEntry[]; className?: string; children?: ReactNode }) {
  const [at, setAt] = useState<Anchor | null>(null)
  const { t } = useI18n()
  return (
    <>
      <button
        type="button"
        className={`tt-more ${className}`}
        aria-label={children ? undefined : label}
        title={children ? undefined : t('titel.moreShort')}
        aria-haspopup="menu"
        aria-expanded={at !== null}
        onClick={(e) => setAt(at ? null : e.currentTarget.getBoundingClientRect())}
        onKeyDown={(e) => {
          if (e.key !== 'ArrowDown') return
          e.preventDefault()
          setAt(e.currentTarget.getBoundingClientRect())
        }}
      >
        {children ?? (
          <svg width="20" height="20" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
            <circle cx="5" cy="12" r="2" />
            <circle cx="12" cy="12" r="2" />
            <circle cx="19" cy="12" r="2" />
          </svg>
        )}
      </button>
      {at && <Menu at={at} label={label} items={items} onClose={() => setAt(null)} />}
    </>
  )
}

/** The whole season (its aired episodes) watched or not; `can` is false for specials and seasons not out yet. */
export function useSeasonMark(series: Item, season: number, enabled = true) {
  const q = useQuery({
    queryKey: ['season', series.id, season],
    queryFn: () => api.season(series.id, season),
    enabled,
  })
  const progress = useProgress('tv', series.id, enabled)
  const mark = useMarkTitle('tv', series.id)
  const aired = (q.data?.episodes ?? []).filter((ep) => !isUpcoming(ep.air_date))
  const seen =
    aired.length > 0 &&
    aired.every((ep) => progress.data?.some((r) => r.season === season && r.episode === ep.episode_number && r.finished))
  return {
    can: season >= 1 && aired.length > 0,
    seen,
    pending: mark.isPending,
    toggle: () => {
      if (!mark.isPending) mark.mutate({ s: season, watched: !seen, meta: { item: series } })
    },
  }
}

/** "Watched up to here": earlier seasons and this one's aired episodes up to `e`; only what was not watched yet, so the undo is exact. */
function useMarkUpTo(series: (Item & { seasons?: Season[] }) | undefined) {
  const qc = useQueryClient()
  const { t } = useI18n()
  const [busy, setBusy] = useState(false)
  const run = async (s: number, e: number, rows: Progress[]) => {
    if (!series || busy) return
    setBusy(true)
    const id = series.id
    const done = (x: number, y?: number) => rows.some((r) => r.finished && r.season === x && (y === undefined || r.episode === y))
    const undo: (() => Promise<unknown>)[] = []
    let count = 0
    let whole = false
    let failed = false
    try {
      const earlier = s < 1 ? [] : (series.seasons ?? []).filter((x) => x.season_number >= 1 && x.season_number < s && x.episode_count > 0)
      for (const n of [...earlier.map((x) => x.season_number), s]) {
        if (n !== s && !done(n)) {
          await api.markScope('tv', id, n, true, { item: series })
          undo.push(() => api.markScope('tv', id, n, false, { item: series }))
          whole = true
          continue
        }
        const data = await qc.fetchQuery({ queryKey: ['season', id, n], queryFn: () => api.season(id, n), staleTime: 60_000 })
        for (const ep of data.episodes) {
          const y = ep.episode_number
          if (isUpcoming(ep.air_date) || (n === s && y > e) || done(n, y)) continue
          await api.markWatched('tv', id, n, y, { item: series, episode_name: ep.name, still: ep.still })
          undo.push(() => api.markUnwatched('tv', id, n, y))
          count++
        }
      }
    } catch {
      failed = true
    }
    invalidateWatching(qc, 'tv', id)
    setBusy(false)
    if (!undo.length && !failed) return
    showUndo(failed ? t('titel.upToError') : whole ? t('titel.upToSeasons', { s, e }) : t('titel.upToDone', { n: count }), () => {
      void (async () => {
        for (const u of undo) await u().catch(() => undefined)
        invalidateWatching(qc, 'tv', id)
      })()
    })
  }
  return { busy, run }
}

/** `series` enables the "watched" toggle (it is stored with the mark); `next` is the episode to go on with, it stands out. */
type Props = { tvId: number; season: number; current?: number; compact?: boolean; series?: Item & { seasons?: Season[] }; next?: Ep }

export default function EpisodeList({ tvId, season, current, compact, series, next }: Props) {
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
  const upTo = useMarkUpTo(series)
  const [earlier, setEarlier] = useState(false)
  const [menu, setMenu] = useState<{ e: number; at: Anchor } | null>(null)
  useEffect(() => setEarlier(false), [season])
  const stale = q.isPlaceholderData
  // While the previous season is shown, marks and links belong to that season.
  const shown = stale ? (q.data?.season_number ?? season) : season

  if (q.error) return <ErrorState error={q.error} onRetry={() => void q.refetch()} />

  if (q.isPending) {
    return (
      <ol className={`episodes${compact ? ' is-compact' : ' is-rows'}`} aria-busy="true">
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

  const setSeen = (ep: Episode, seen: boolean) => {
    if (!series) return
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
  }
  const entries = (ep: Episode, seen: boolean): MenuEntry[] => [
    { key: 'play', icon: 'play', label: t('titel.watch'), run: () => void navigate(playPath('tv', tvId, shown, ep.episode_number)) },
    { key: 'seen', icon: 'check', label: t(seen ? 'mark.unwatched' : 'mark.watched'), run: () => setSeen(ep, seen) },
    { key: 'upto', icon: 'next', label: t('titel.upTo'), busy: upTo.busy, run: () => void upTo.run(shown, ep.episode_number, progress.data ?? []) },
  ]

  // Deep in a season, what lies behind folds away: the episode to go on with is in view at once.
  const nextAt = !compact && next?.s === shown ? q.data.episodes.findIndex((ep) => ep.episode_number === next.e) : -1
  const hidden = !earlier && nextAt >= 4 ? nextAt - 1 : 0

  return (
    <>
    {hidden > 0 && (
      <button type="button" className="tt-earlier" onClick={() => setEarlier(true)}>
        {t('titel.earlier', { n: hidden })}
      </button>
    )}
    <ol
      className={`episodes${compact ? ' is-compact' : ' is-rows'}`}
      aria-busy={stale || undefined}
      // The previous season stays dimmed and inert while the chosen one loads.
      style={stale ? { opacity: 0.55, pointerEvents: 'none', transition: 'opacity 0.16s ease' } : undefined}
    >
      {q.data.episodes.slice(hidden).map((ep) => {
        const upcoming = isUpcoming(ep.air_date)
        const date = formatDate(ep.air_date)
        const active = current === ep.episode_number
        const p = progress.data?.find((r) => r.season === shown && r.episode === ep.episode_number)
        const seen = !!p?.finished
        const started = !!p && !seen && p.position >= 30 && p.duration > 0
        const canMark = !!series && !upcoming
        const isNext = !compact && next?.s === shown && next.e === ep.episode_number
        // spoiler guard: an episode not finished, not begun and not the one playing keeps its still and summary blurred
        const spoil = spoiler && !seen && !started && !active
        const cls = `episode${active ? ' is-current' : ''}${upcoming ? ' is-upcoming' : ''}${seen ? ' is-seen' : ''}${canMark ? ' has-mark' : ''}${spoil ? ' is-spoiler' : ''}${isNext ? ' is-next' : ''}`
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
              {isNext && <p className="episode-next">{t(started ? 'titel.here' : 'titel.next')}</p>}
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
          <li
            key={ep.episode_number}
            className="episode-item"
            onContextMenu={
              canMark && !compact
                ? (e) => {
                    e.preventDefault()
                    setMenu({ e: ep.episode_number, at: { left: e.clientX, right: e.clientX, top: e.clientY, bottom: e.clientY } })
                  }
                : undefined
            }
          >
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
                onClick={() => setSeen(ep, seen)}
              >
                <Icon name="check" size={17} stroke={2.2} />
              </button>
            )}
            {canMark && !compact && <MenuButton className="episode-more" label={t('titel.epMore', { n: ep.episode_number })} items={entries(ep, seen)} />}
            {menu?.e === ep.episode_number && (
              <Menu at={menu.at} label={t('titel.epMore', { n: ep.episode_number })} items={entries(ep, seen)} onClose={() => setMenu(null)} />
            )}
          </li>
        )
      })}
    </ol>
    </>
  )
}
