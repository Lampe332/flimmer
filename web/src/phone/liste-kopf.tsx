import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { Link, useNavigate } from 'react-router'
import { useQuery, useQueryClient, type QueryKey } from '@tanstack/react-query'
import Icon from '../components/Icon'
import Sheet from '../components/Sheet'
import { useI18n } from '../i18n'
import type { PackKey } from '../i18n/packs'
import { extra } from '../lib/extra'
import type { Item } from '../lib/api'
import { phoneImage } from '../lib/platform'
import { reducedMotion } from '../lib/tilt'
import { ActionSheet, ACTIONS_ID, EmptyState, PageTitle, PullToRefresh, type Action } from './ui'
import './liste.css'

/** Shared by the phone's "My list" views and the downloads: head, bar of the five views, sheets, undo. */

const VIEWS: { id: ViewId; to: string; label: PackKey }[] = [
  { id: 'watchlist', to: '/merkliste', label: 'liste.tabWatchlist' },
  { id: 'lists', to: '/listen', label: 'liste.tabLists' },
  { id: 'calendar', to: '/kalender', label: 'liste.tabCalendar' },
  { id: 'history', to: '/verlauf', label: 'liste.tabHistory' },
  { id: 'stats', to: '/verlauf/statistik', label: 'liste.tabStats' },
]
export type ViewId = 'watchlist' | 'lists' | 'calendar' | 'history' | 'stats'

// ---------------------------------------------------------------- head

export function Dots() {
  return (
    <svg width="22" height="22" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
      <circle cx="5" cy="12" r="1.9" />
      <circle cx="12" cy="12" r="1.9" />
      <circle cx="19" cy="12" r="1.9" />
    </svg>
  )
}

/** The "…" button with its sheet. */
export function MoreButton({ title, actions, label }: { title: string; actions: Action[]; label?: string }) {
  const { t } = useI18n()
  const [open, setOpen] = useState(false)
  return (
    <>
      <button type="button" className="p-icon-btn" aria-haspopup="dialog" aria-label={label ?? t('hliste.menu')} onClick={() => setOpen(true)}>
        <Dots />
      </button>
      <ActionSheet open={open} onClose={() => setOpen(false)} title={title} actions={actions} />
    </>
  )
}

/** Name and actions sit in the app's top bar; without that slot they form a row at the top of the page. */
export function PageHead({ title, actions }: { title: string; actions?: ReactNode }) {
  const [bar, setBar] = useState(false)
  useLayoutEffect(() => setBar(document.getElementById(ACTIONS_ID) !== null), [])
  if (bar) return <PageTitle title={title} actions={actions} />
  return (
    <div className="hl-head">
      <h1>{title}</h1>
      {actions}
    </div>
  )
}

// ---------------------------------------------------------------- frame with the bar of views

/** Side the next view comes in from, set by a swipe or a tap on the bar. */
let enterFrom = 0

/** A row that scrolls sideways or a row with its own swipe keeps the gesture. */
function ownsSwipe(target: EventTarget | null, root: HTMLElement): boolean {
  for (let el = target instanceof Element ? target : null; el && el !== root; el = el.parentElement) {
    if (el.classList.contains('p-swipe') || el.tagName === 'INPUT') return true
    if (el.scrollWidth > el.clientWidth + 4 && /auto|scroll/.test(getComputedStyle(el).overflowX)) return true
  }
  return false
}

export function ListFrame({ view, actions, sticky, dock, keys, children }: {
  view: ViewId
  actions?: ReactNode
  /** Sticks together with the bar of views. */
  sticky?: ReactNode
  /** Fixed above the tab bar. */
  dock?: ReactNode
  keys: readonly QueryKey[]
  children: ReactNode
}) {
  const { t } = useI18n()
  const navigate = useNavigate()
  const index = VIEWS.findIndex((v) => v.id === view)
  const bar = useRef<HTMLElement>(null)
  const body = useRef<HTMLDivElement>(null)
  const [from] = useState(() => (reducedMotion() ? 0 : enterFrom))

  useLayoutEffect(() => {
    enterFrom = 0
    const on = bar.current?.querySelector<HTMLElement>('[aria-current]')
    if (bar.current && on) bar.current.scrollLeft = on.offsetLeft - (bar.current.clientWidth - on.offsetWidth) / 2
  }, [])

  useEffect(() => {
    const el = body.current
    // the whole view listens, also the empty space below a short list
    const root = el?.closest<HTMLElement>('.hl')
    if (!el || !root) return
    // a sideways drag must not end as a fling: Chrome then swallows the next tap ("Rückgängig" right after a swipe)
    let row: { x: number; y: number; on: boolean } | null = null
    let s: { x: number; y: number; dx: number; on: boolean } | null = null
    const place = (dx: number) => {
      el.style.transition = dx ? 'none' : ''
      el.style.transform = dx ? `translateX(${dx}px)` : ''
    }
    const start = (e: TouchEvent) => {
      const p = e.touches[0]
      // the outer 24 px belong to Android's back gesture
      const ok = p && e.touches.length === 1 && p.clientX > 24 && p.clientX < window.innerWidth - 24 && !ownsSwipe(e.target, root)
      row = p && e.target instanceof Element && e.target.closest('.p-swipe') ? { x: p.clientX, y: p.clientY, on: false } : null
      s = ok ? { x: p.clientX, y: p.clientY, dx: 0, on: false } : null
    }
    const move = (e: TouchEvent) => {
      const p = e.touches[0]
      if (row && p) {
        const dx = Math.abs(p.clientX - row.x)
        const dy = Math.abs(p.clientY - row.y)
        if (!row.on && dy > 10 && dy >= dx) row = null
        else if ((row.on ||= dx >= 10 && dx > dy) && e.cancelable) e.preventDefault()
      }
      if (!s || !p) return
      const dx = p.clientX - s.x
      const dy = p.clientY - s.y
      if (!s.on) {
        if (Math.abs(dx) < 12 && Math.abs(dy) < 12) return
        if (Math.abs(dx) < Math.abs(dy) * 1.4) {
          s = null
          return
        }
        s.on = true
      }
      s.dx = dx
      if (e.cancelable) e.preventDefault()
      place(VIEWS[index + (dx < 0 ? 1 : -1)] ? dx * 0.45 : dx * 0.12)
    }
    const end = (e: TouchEvent) => {
      const done = s
      s = null
      if (!done?.on) return
      const dir = done.dx < 0 ? 1 : -1
      const next = VIEWS[index + dir]
      if (e.type === 'touchend' && next && Math.abs(done.dx) > 64) {
        enterFrom = dir
        void navigate(next.to, { replace: true })
      } else place(0)
    }
    root.addEventListener('touchstart', start, { passive: true })
    root.addEventListener('touchmove', move, { passive: false })
    root.addEventListener('touchend', end)
    root.addEventListener('touchcancel', end)
    return () => {
      root.removeEventListener('touchstart', start)
      root.removeEventListener('touchmove', move)
      root.removeEventListener('touchend', end)
      root.removeEventListener('touchcancel', end)
    }
  }, [index, navigate])

  return (
    <div className="hl">
      <PullToRefresh keys={keys}>
        <PageHead title={t('liste.title')} actions={actions} />
        <div className="p-sticky hl-stick">
          <nav className="hl-bar" ref={bar} aria-label={t('liste.title')}>
            {VIEWS.map((v, i) => (
              <Link key={v.id} to={v.to} replace className="hl-tab" aria-current={v.id === view ? 'page' : undefined} onClick={() => (enterFrom = Math.sign(i - index))}>
                <span>{t(v.label)}</span>
              </Link>
            ))}
          </nav>
          {sticky}
        </div>
        <div className="hl-body" ref={body} data-from={from || undefined}>
          {children}
        </div>
      </PullToRefresh>
      {dock}
    </div>
  )
}

// ---------------------------------------------------------------- small shared parts

export function Cover({ item, className = '' }: { item: Pick<Item, 'title' | 'poster'>; className?: string }) {
  const src = phoneImage(item.poster, 'poster')
  return (
    <span className={`hl-cover ${className}`}>
      {src ? <img src={src} alt="" loading="lazy" decoding="async" draggable={false} /> : <span className="hl-cover-name">{item.title}</span>}
    </span>
  )
}

export function Failed({ onRetry }: { onRetry: () => void }) {
  const { t } = useI18n()
  return (
    <EmptyState icon="warn" title={t('hliste.loadFailed')} text={t('hliste.loadFailedText')}>
      <button type="button" className="p-btn" onClick={onRetry}>
        {t('err.retry')}
      </button>
    </EmptyState>
  )
}

export function RowSkeletons({ n = 6, wide }: { n?: number; wide?: boolean }) {
  const { t } = useI18n()
  return (
    <div role="status" aria-label={t('common.loading')}>
      {Array.from({ length: n }, (_, i) => (
        <div key={i} className={`hl-skel-row${wide ? ' is-wide' : ''}`} aria-hidden="true">
          <i />
          <span />
        </div>
      ))}
    </div>
  )
}

/** A question from below with its answers as large buttons. */
export function ConfirmSheet({ open, onClose, title, text, children }: { open: boolean; onClose: () => void; title: string; text: string; children: ReactNode }) {
  const { t } = useI18n()
  return (
    <Sheet open={open} onClose={onClose} title={title}>
      <div className="hl-ask">
        <p>{text}</p>
        {children}
        <button type="button" className="p-btn is-quiet" onClick={onClose}>
          {t('common.cancel')}
        </button>
      </div>
    </Sheet>
  )
}

/** Name of a list, for a new one and for renaming. */
export function NameSheet({ open, onClose, title, value = '', action, onSave }: { open: boolean; onClose: () => void; title: string; value?: string; action: string; onSave: (name: string) => Promise<unknown> }) {
  const { t } = useI18n()
  const [name, setName] = useState(value)
  const [state, setState] = useState<'idle' | 'busy' | 'failed'>('idle')
  const input = useRef<HTMLInputElement>(null)
  useEffect(() => {
    if (!open) return
    setName(value)
    setState('idle')
    // after the sheet has taken the focus itself
    const id = window.setTimeout(() => input.current?.focus({ preventScroll: true }), 60)
    return () => window.clearTimeout(id)
  }, [open, value])
  const clean = name.trim()
  return (
    <Sheet open={open} onClose={onClose} title={title}>
      <form
        className="hl-ask"
        onSubmit={(e) => {
          e.preventDefault()
          if (!clean || state === 'busy') return
          setState('busy')
          onSave(clean).then(onClose, () => setState('failed'))
        }}
      >
        <label>
          <span>{t('hliste.nameLabel')}</span>
          <input ref={input} value={name} maxLength={80} placeholder={t('hliste.namePlaceholder')} enterKeyHint="done" autoComplete="off" onChange={(e) => setName(e.target.value)} />
        </label>
        {state === 'failed' && <p className="hl-error" role="alert">{t('hliste.failed')}</p>}
        <button type="submit" className="p-btn" disabled={!clean || state === 'busy'}>
          {action}
        </button>
      </form>
    </Sheet>
  )
}

export const useLists = () => useQuery({ queryKey: ['lists'], queryFn: () => extra.lists(), staleTime: 30_000, retry: 1 })

/** Puts titles on one of the own lists or on a new one. */
export function PickListSheet({ open, onClose, items, onDone }: { open: boolean; onClose: () => void; items: Item[]; onDone: (name: string) => void }) {
  const { t } = useI18n()
  const qc = useQueryClient()
  const lists = useLists()
  const [naming, setNaming] = useState(false)
  const [failed, setFailed] = useState(false)
  const put = async (id: number, name: string) => {
    for (const item of items) await extra.listAdd(id, item)
    void qc.invalidateQueries({ queryKey: ['lists'] })
    onDone(name)
  }
  return (
    <>
      <Sheet open={open} onClose={onClose} title={t('hliste.toListTitle')}>
        <button type="button" className="p-row" onClick={() => (onClose(), setNaming(true))}>
          <span className="hl-mini is-new"><Icon name="plus" size={22} /></span>
          <span className="p-row-text"><span className="p-row-title">{t('hliste.newList')}</span></span>
        </button>
        {lists.data?.map((l) => (
          <button
            key={l.id}
            type="button"
            className="p-row"
            onClick={() => {
              setFailed(false)
              put(l.id, l.name).then(onClose, () => setFailed(true))
            }}
          >
            <span className="hl-mini">{l.covers[0] && <img src={phoneImage(l.covers[0], 'poster')} alt="" />}</span>
            <span className="p-row-text">
              <span className="p-row-title">{l.name}</span>
              <span className="p-row-hint">{l.count ? t('hliste.titles', { n: l.count }) : t('hliste.noTitles')}</span>
            </span>
          </button>
        ))}
        {failed && <p className="hl-error" role="alert">{t('hliste.failed')}</p>}
      </Sheet>
      <NameSheet open={naming} onClose={() => setNaming(false)} title={t('hliste.newList')} action={t('hliste.create')} onSave={async (name) => put((await extra.listCreate(name)).id, name)} />
    </>
  )
}

// ---------------------------------------------------------------- remove with undo

const UNDO_MS = 5200

/**
 * Removes on the server only after the undo notice is gone, so undo costs nothing and keeps the old place. Leaving the
 * page or the app, or removing the next one, sends what is waiting at once. `hidden`: keys the page leaves out.
 */
export function useLateRemove() {
  const [hidden, setHidden] = useState<ReadonlySet<string>>(() => new Set())
  const waiting = useRef<{ keys: string[]; run: () => Promise<unknown>; timer: number } | null>(null)
  const show = (keys: string[]) => setHidden((old) => new Set([...old].filter((k) => !keys.includes(k))))
  const flush = useRef(() => {
    const w = waiting.current
    if (!w) return
    waiting.current = null
    window.clearTimeout(w.timer)
    // the page has the new data by now, or the removal failed and the entry comes back
    w.run().then(
      () => show(w.keys),
      () => show(w.keys),
    )
  }).current
  useEffect(() => {
    window.addEventListener('pagehide', flush)
    return () => {
      window.removeEventListener('pagehide', flush)
      flush()
    }
  }, [flush])
  return {
    hidden,
    drop: (keys: string[], run: () => Promise<unknown>) => {
      flush()
      setHidden((old) => new Set([...old, ...keys]))
      waiting.current = { keys, run, timer: window.setTimeout(flush, UNDO_MS) }
    },
    undo: () => {
      const w = waiting.current
      if (!w) return
      waiting.current = null
      window.clearTimeout(w.timer)
      show(w.keys)
    },
  }
}
