import { useEffect, useId, useRef, useState, useSyncExternalStore, type MouseEvent, type PointerEvent, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { useQueryClient, type QueryKey } from '@tanstack/react-query'
import { Link } from 'react-router'
import Icon, { type IconName } from '../components/Icon'
import Sheet from '../components/Sheet'
import { showUndo } from '../components/Toasts'
import { useI18n } from '../i18n'

/**
 * Building blocks of all phone pages (web/src/phone). Styles in phone.css, prefix `p-`.
 *
 * Page frame: wrap the content in `<div className="p-page">` (gutter, room under the bar, room above the tabs).
 * Something that sticks below the bar gets `className="p-sticky"`: it moves up when the bar hides.
 */

// ---------------------------------------------------------------- title in the top bar

type Top = { title: string; id: number }
let top: Top | null = null
let topId = 0
const topSubs = new Set<() => void>()
const setTop = (next: Top | null) => {
  top = next
  topSubs.forEach((f) => f())
}
/** For the top bar (Shell.tsx): the title the open page has set, null when it has its own heading. */
export const usePageTitle = () =>
  useSyncExternalStore(
    (on) => {
      topSubs.add(on)
      return () => topSubs.delete(on)
    },
    () => top?.title ?? null,
  )
export const ACTIONS_ID = 'phone-top-actions'

/**
 * The page's name, shown in the top bar instead of a big heading in the page. `actions`: up to one or two
 * `<button className="p-icon-btn">` in the bar, left of search. `note`: one quiet line at the top of the page.
 */
export function PageTitle({ title, note, actions }: { title: string; note?: ReactNode; actions?: ReactNode }) {
  const [slot, setSlot] = useState<HTMLElement | null>(null)
  useEffect(() => setSlot(document.getElementById(ACTIONS_ID)), [])
  useEffect(() => {
    const id = ++topId
    setTop({ title, id })
    return () => {
      if (top?.id === id) setTop(null)
    }
  }, [title])
  return (
    <>
      <h1 className="sr-only">{title}</h1>
      {note && <p className="p-note">{note}</p>}
      {actions && slot && createPortal(actions, slot)}
    </>
  )
}

// ---------------------------------------------------------------- segments

export type Segment<T extends string> = { id: T; label: string; count?: number | string; to?: string }

/**
 * One choice out of two to four. With `to` on the options they are links (Filme/Serien) and replace the page, so Back
 * does not walk through them; without it `onChange` gets the id.
 */
export function Segments<T extends string>({
  value,
  options,
  onChange,
  label,
}: {
  value: T
  options: readonly Segment<T>[]
  onChange?: (id: T) => void
  label: string
}) {
  const inner = (o: Segment<T>) => (
    <span>
      {o.label}
      {o.count !== undefined && <small>{o.count}</small>}
    </span>
  )
  return (
    <div className="p-segments" role="group" aria-label={label}>
      {options.map((o) =>
        o.to ? (
          <Link key={o.id} to={o.to} replace className="p-segment" aria-current={o.id === value ? 'page' : undefined}>
            {inner(o)}
          </Link>
        ) : (
          <button key={o.id} type="button" className="p-segment" aria-pressed={o.id === value} onClick={() => onChange?.(o.id)}>
            {inner(o)}
          </button>
        ),
      )}
    </div>
  )
}

// ---------------------------------------------------------------- list rows

type RowProps = {
  title: ReactNode
  hint?: ReactNode
  icon?: IconName
  /** In place of the icon: a cover, a flag. */
  media?: ReactNode
  /** At the right end instead of the arrow: a switch, a value. */
  end?: ReactNode
  to?: string
  onClick?: (e: MouseEvent<HTMLElement>) => void
  danger?: boolean
  /** The row opens a sheet (screen readers say so). */
  popup?: boolean
}

/** A row of a list: link with `to`, button with `onClick`, plain otherwise. Links and popups show the arrow. */
export function ListRow({ title, hint, icon, media, end, to, onClick, danger, popup }: RowProps) {
  const body = (
    <>
      {media ?? (icon && <Icon name={icon} size={22} />)}
      <span className="p-row-text">
        <span className="p-row-title">{title}</span>
        {hint && <span className="p-row-hint">{hint}</span>}
      </span>
      {end ?? ((to || popup) && <span className="p-row-arrow"><Icon name="right" size={18} /></span>)}
    </>
  )
  const cls = `p-row${danger ? ' is-danger' : ''}`
  if (to)
    return (
      <Link to={to} className={cls} onClick={onClick}>
        {body}
      </Link>
    )
  if (onClick)
    return (
      <button type="button" className={cls} onClick={onClick} aria-haspopup={popup ? 'dialog' : undefined}>
        {body}
      </button>
    )
  return <div className={cls}>{body}</div>
}

/** Rows that belong together on one surface, with an optional heading above. Children: `ListRow`s. */
export function ListGroup({ title, children }: { title?: string; children: ReactNode }) {
  const id = useId()
  return (
    <section className="p-group" aria-labelledby={title ? id : undefined}>
      {title && <h2 id={id}>{title}</h2>}
      <div className="p-group-rows">{children}</div>
    </section>
  )
}

// ---------------------------------------------------------------- action sheet

export type Action = {
  id: string
  label: string
  hint?: string
  icon?: IconName
  danger?: boolean
  /** Set for a choice (sort order): the current one carries a check. */
  checked?: boolean
  onPick: () => void
}

/** The "…" menu of a title, a row or a page: a sheet from below. Picking an action closes it. */
export function ActionSheet({ open, onClose, title, actions }: { open: boolean; onClose: () => void; title: string; actions: Action[] }) {
  return (
    <Sheet open={open} onClose={onClose} title={title}>
      <div role="menu" aria-label={title}>
        {actions.map((a) => (
          <button
            key={a.id}
            type="button"
            role={a.checked === undefined ? 'menuitem' : 'menuitemradio'}
            aria-checked={a.checked}
            className={`p-row${a.danger ? ' is-danger' : ''}`}
            onClick={() => {
              onClose()
              a.onPick()
            }}
          >
            {a.icon && <Icon name={a.icon} size={22} />}
            <span className="p-row-text">
              <span className="p-row-title">{a.label}</span>
              {a.hint && <span className="p-row-hint">{a.hint}</span>}
            </span>
            {a.checked && <span className="p-row-check"><Icon name="check" size={20} /></span>}
          </button>
        ))}
      </div>
    </Sheet>
  )
}

// ---------------------------------------------------------------- swipe to remove

const OPEN_W = 104

/**
 * A row that a swipe to the left opens: "Remove" shows; a long or fast swipe removes at once. The notice at the bottom
 * offers undo for 5 s. `onRemove` takes the item out of the list, `onUndo` puts it back. Give each row a stable key.
 * Not the only way: keep "Remove" in the row's "…" sheet too.
 */
export function SwipeRow({ name, onRemove, onUndo, children }: { name: string; onRemove: () => void; onUndo: () => void; children: ReactNode }) {
  const { t } = useI18n()
  const front = useRef<HTMLDivElement>(null)
  const [open, setOpen] = useState(false)
  const drag = useRef<{ x: number; y: number; from: number; dx: number; on: boolean; t: number } | null>(null)
  const swiped = useRef(false)

  const place = (x: number, live = false) => {
    const el = front.current
    if (!el) return
    el.style.transition = live ? 'none' : ''
    el.style.transform = x ? `translateX(${x}px)` : ''
    if (x) el.parentElement?.setAttribute('data-open', '')
    else el.parentElement?.removeAttribute('data-open')
  }
  const settle = (next: boolean) => {
    setOpen(next)
    place(next ? -OPEN_W : 0)
  }
  // a tap anywhere else closes the open row
  useEffect(() => {
    if (!open) return
    const away = (e: globalThis.PointerEvent) => {
      if (!front.current?.parentElement?.contains(e.target as Node)) settle(false)
    }
    document.addEventListener('pointerdown', away)
    return () => document.removeEventListener('pointerdown', away)
  }, [open])

  // a sideways drag must not end as a fling: Chrome then swallows the next tap ("Rückgängig" right after a swipe)
  useEffect(() => {
    const el = front.current
    if (!el) return
    let from: { x: number; y: number; on: boolean } | null = null
    const start = (e: TouchEvent) => {
      const p = e.touches[0]
      from = p && e.touches.length === 1 ? { x: p.clientX, y: p.clientY, on: false } : null
    }
    const move = (e: TouchEvent) => {
      const p = e.touches[0]
      if (!from || !p) return
      const dx = Math.abs(p.clientX - from.x)
      const dy = Math.abs(p.clientY - from.y)
      if (!from.on && dy > 10 && dy >= dx) from = null
      else if ((from.on ||= dx >= 10 && dx > dy) && e.cancelable) e.preventDefault()
    }
    el.addEventListener('touchstart', start, { passive: true })
    el.addEventListener('touchmove', move, { passive: false })
    return () => {
      el.removeEventListener('touchstart', start)
      el.removeEventListener('touchmove', move)
    }
  }, [])

  const remove = () => {
    place(-(front.current?.offsetWidth ?? 400))
    window.setTimeout(() => {
      onRemove()
      showUndo(t('handy.removed', { name }), onUndo)
      // still here (the page kept it): the row comes back
      window.setTimeout(() => front.current && settle(false), 400)
    }, 160)
  }
  const onDown = (e: PointerEvent<HTMLDivElement>) => {
    swiped.current = false
    if (e.pointerType === 'mouse' || !e.isPrimary) return
    drag.current = { x: e.clientX, y: e.clientY, from: open ? -OPEN_W : 0, dx: 0, on: false, t: e.timeStamp }
  }
  const onMove = (e: PointerEvent<HTMLDivElement>) => {
    const d = drag.current
    if (!d) return
    const dx = e.clientX - d.x
    if (!d.on) {
      if (Math.abs(dx) < 10 || Math.abs(dx) < Math.abs(e.clientY - d.y)) return
      d.on = true
      swiped.current = true
      e.currentTarget.setPointerCapture(e.pointerId)
    }
    d.dx = dx
    place(Math.min(0, d.from + dx), true)
  }
  const onEnd = (e: PointerEvent<HTMLDivElement>) => {
    const d = drag.current
    drag.current = null
    if (!d?.on) return
    const x = d.from + d.dx
    const w = e.currentTarget.offsetWidth
    const fast = -d.dx / Math.max(1, e.timeStamp - d.t) > 0.9
    if (e.type !== 'pointercancel' && (x < -w * 0.55 || (fast && x < -OPEN_W))) remove()
    else settle(x < -OPEN_W / 2)
  }
  return (
    <div className="p-swipe">
      <button type="button" className="p-swipe-remove" onClick={remove} tabIndex={open ? 0 : -1} aria-hidden={!open}>
        <Icon name="trash" size={20} />
        {t('handy.remove')}
      </button>
      <div
        className="p-swipe-front"
        ref={front}
        onPointerDown={onDown}
        onPointerMove={onMove}
        onPointerUp={onEnd}
        onPointerCancel={onEnd}
        onDragStart={(e) => e.preventDefault()}
        onClickCapture={(e) => {
          if (!swiped.current && !open) return
          swiped.current = false
          e.preventDefault()
          e.stopPropagation()
          if (open && !drag.current) settle(false)
        }}
      >
        {children}
      </div>
    </div>
  )
}

// ---------------------------------------------------------------- pull to refresh

const PULL_AT = 72

/**
 * Pulling down at the top of the page loads its data again. `keys`: the page's query keys (each also matches the
 * longer ones that start with it), or `onRefresh` for anything else. Wrap the whole page in it.
 */
export function PullToRefresh({ keys, onRefresh, children }: { keys?: readonly QueryKey[]; onRefresh?: () => Promise<unknown>; children: ReactNode }) {
  const { t } = useI18n()
  const qc = useQueryClient()
  const box = useRef<HTMLDivElement>(null)
  const dot = useRef<HTMLDivElement>(null)
  const [busy, setBusy] = useState(false)
  const run = useRef<() => Promise<unknown>>(async () => undefined)
  run.current = () => onRefresh?.() ?? Promise.all((keys ?? []).map((queryKey) => qc.refetchQueries({ queryKey, type: 'active' })))

  useEffect(() => {
    const el = box.current
    if (!el || busy) return
    let start: { x: number; y: number } | null = null
    let pull = 0
    const show = (px: number, live: boolean) => {
      const d = dot.current
      if (!d) return
      d.style.transition = live ? 'none' : ''
      d.style.transform = px ? `translate(-50%, ${px}px) rotate(${px * 2.4}deg)` : ''
      d.style.opacity = px ? String(Math.min(1, px / 40)) : ''
      d.toggleAttribute('data-ready', px >= PULL_AT)
    }
    const onStart = (e: TouchEvent) => {
      const p = e.touches[0]
      pull = 0
      start = p && e.touches.length === 1 && window.scrollY <= 0 ? { x: p.clientX, y: p.clientY } : null
    }
    const onMove = (e: TouchEvent) => {
      const p = e.touches[0]
      if (!start || !p) return
      const dy = p.clientY - start.y
      // sideways (a shelf) or up (the page scrolls): not a pull, until the next touch
      if (pull === 0 && (Math.abs(p.clientX - start.x) > Math.abs(dy) || window.scrollY > 0)) {
        if (Math.abs(p.clientX - start.x) > 8 || window.scrollY > 0) start = null
        return
      }
      pull = Math.max(0, Math.min(110, (dy - 12) * 0.5))
      show(pull, true)
    }
    const onEnd = () => {
      const go = start !== null && pull >= PULL_AT
      start = null
      if (pull) show(0, false)
      pull = 0
      if (!go) return
      setBusy(true)
      // at least a moment, so a quick answer still shows that something happened
      void Promise.allSettled([run.current(), new Promise((r) => window.setTimeout(r, 500))]).then(() => setBusy(false))
    }
    el.addEventListener('touchstart', onStart, { passive: true })
    el.addEventListener('touchmove', onMove, { passive: true })
    el.addEventListener('touchend', onEnd)
    el.addEventListener('touchcancel', onEnd)
    return () => {
      el.removeEventListener('touchstart', onStart)
      el.removeEventListener('touchmove', onMove)
      el.removeEventListener('touchend', onEnd)
      el.removeEventListener('touchcancel', onEnd)
    }
  }, [busy])

  return (
    <div className="p-pull" ref={box} aria-busy={busy}>
      <div className={`p-pull-dot${busy ? ' is-busy' : ''}`} ref={dot} aria-hidden="true">
        <Icon name="refresh" size={20} />
      </div>
      <span className="sr-only" role="status">
        {busy ? t('handy.refreshing') : ''}
      </span>
      {children}
    </div>
  )
}

// ---------------------------------------------------------------- empty state

/** Nothing here yet: what belongs here and one way on. `children`: one main button (`p-btn`) or link. */
export function EmptyState({ icon = 'film', title, text, children }: { icon?: IconName; title: string; text?: string; children?: ReactNode }) {
  return (
    <div className="p-empty">
      <Icon name={icon} size={40} stroke={1.5} />
      <h2>{title}</h2>
      {text && <p>{text}</p>}
      {children}
    </div>
  )
}
