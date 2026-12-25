import { useEffect, useLayoutEffect, useRef, useSyncExternalStore, type FocusEvent, type PointerEvent } from 'react'
import { createPortal } from 'react-dom'
import { useQuery } from '@tanstack/react-query'
import { Link, useLocation, useNavigate } from 'react-router'
import { useI18n } from '../i18n'
import { imageColor } from '../lib/ambient'
import { api, playStartPath, titlePath, type Item } from '../lib/api'
import { formatRating, typeLabel } from '../lib/format'
import { canTilt, tiltDrop, tiltMove, tiltRelease } from '../lib/tilt'
import Icon from './Icon'
import SaveButton from './SaveButton'

/**
 * The expanded card: once the mouse rests on a card (or keyboard focus lands on it), a larger panel with the
 * backdrop, genres, a few lines of the story and the actions grows out of it. One panel for the whole app, drawn
 * fixed over the card so rows with overflow clipping do not cut it. Touch and coarse pointers never see it.
 */
type Open = { item: Item; el: HTMLElement; rect: DOMRect; seq: number; instant: boolean; out: boolean }

/** First hover waits this long; while the mouse keeps moving over the card the wait starts again. */
const DELAY = 620
const REST = 420
let open: Open | null = null
let seq = 0
let showTimer = 0
let hideTimer = 0
let hover: { el: HTMLElement; item: Item } | null = null
let marked: HTMLElement | null = null
const subs = new Set<() => void>()
const emit = () => subs.forEach((f) => f())
const subscribe = (f: () => void) => {
  subs.add(f)
  return () => subs.delete(f)
}

const finePointer = () => window.matchMedia('(hover: hover) and (pointer: fine)').matches

/** The card a panel belongs to carries `is-open`, so its neighbours stay stepped back while the panel covers it. */
function mark(el: HTMLElement | null) {
  if (marked === el) return
  marked?.classList.remove('is-open')
  marked = el
  el?.classList.add('is-open')
}

/** Settings: "fast" shortens every wait, "off" never opens a panel. */
const previewMode = () => document.documentElement.dataset.preview

function show(el: HTMLElement, item: Item, delay: number) {
  window.clearTimeout(showTimer)
  window.clearTimeout(hideTimer)
  const mode = previewMode()
  if (mode === 'off') return
  if (mode === 'fast') delay = Math.round(delay * 0.45)
  showTimer = window.setTimeout(() => {
    if (!el.isConnected) return
    const instant = !!open && !open.out
    open = { item, el, rect: el.getBoundingClientRect(), seq: ++seq, instant, out: false }
    mark(el)
    emit()
  }, delay)
}

export function closePreview(soon = 0) {
  window.clearTimeout(showTimer)
  window.clearTimeout(hideTimer)
  if (!open) return
  hideTimer = window.setTimeout(() => {
    if (!open) return
    open = { ...open, out: true }
    mark(null)
    emit()
    hideTimer = window.setTimeout(() => {
      open = null
      emit()
    }, 140)
  }, soon)
}

// The mouse moving over the card (it leans along) puts the panel off; it opens when the mouse rests.
// Over a part marked data-preview-hold (a card's own buttons) it stays shut, so they remain reachable.
const onHoverMove = (e: globalThis.PointerEvent) => {
  if (!hover || (open && !open.out && open.el === hover.el)) return
  // On the play button, or with the mouse pressed, a panel would land between the aim and the click.
  if (e.buttons || (e.target as Element | null)?.closest?.('[data-preview-hold], .card-play')) window.clearTimeout(showTimer)
  else show(hover.el, hover.item, REST)
}

const overHold = (el: HTMLElement, x: number, y: number) =>
  [...el.querySelectorAll('[data-preview-hold]')].some((h) => {
    const r = h.getBoundingClientRect()
    return x >= r.left && x <= r.right && y >= r.top && y <= r.bottom
  })

/** Handlers for a card: mouse rest or keyboard focus opens the panel, leaving closes it. */
export function usePreview(item: Item) {
  return {
    onPointerEnter: (e: PointerEvent<HTMLElement>) => {
      if (e.pointerType !== 'mouse' || !finePointer()) return
      const el = e.currentTarget
      hover?.el.removeEventListener('pointermove', onHoverMove)
      hover = { el, item }
      el.addEventListener('pointermove', onHoverMove, { passive: true })
      if ((e.target as Element).closest('[data-preview-hold], .card-play')) return
      show(el, item, open && !open.out ? REST : DELAY)
    },
    // a press on the card is a click on it: a panel still waiting to open would land on top of it
    onPointerDown: () => window.clearTimeout(showTimer),
    onPointerLeave: (e: PointerEvent<HTMLElement>) => {
      e.currentTarget.removeEventListener('pointermove', onHoverMove)
      if (hover?.el === e.currentTarget) hover = null
      if (e.pointerType === 'mouse') closePreview(90)
    },
    onFocus: (e: FocusEvent<HTMLElement>) => {
      const target = e.target as HTMLElement
      if (finePointer() && target.matches(':focus-visible') && !target.closest('[data-preview-hold]')) show(e.currentTarget, item, 300)
    },
    onBlur: (e: FocusEvent<HTMLElement>) => {
      if (!e.currentTarget.contains(e.relatedTarget as Node | null)) closePreview()
    },
  }
}

export function CardPreviewHost() {
  const state = useSyncExternalStore(subscribe, () => open)
  const { pathname } = useLocation()

  useEffect(() => closePreview(), [pathname])
  useEffect(() => {
    if (!state) return
    const onScroll = () => closePreview()
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && closePreview()
    window.addEventListener('scroll', onScroll, { capture: true, passive: true })
    window.addEventListener('keydown', onKey)
    window.addEventListener('blur', onScroll)
    return () => {
      window.removeEventListener('scroll', onScroll, { capture: true })
      window.removeEventListener('keydown', onKey)
      window.removeEventListener('blur', onScroll)
    }
  }, [!!state])

  if (!state) return null
  return createPortal(<Panel key={state.seq} state={state} />, document.body)
}

function Panel({ state }: { state: Open }) {
  const { item, rect } = state
  const { t } = useI18n()
  const navigate = useNavigate()
  const ref = useRef<HTMLDivElement>(null)
  const card = useRef<HTMLDivElement>(null)
  const glare = useRef<HTMLSpanElement>(null)
  // The panel grows under a resting mouse: a click already on its way was meant for the card, not for the button
  // that slid beneath it. The buttons count once the mouse has moved over the open panel.
  const aim = useRef<{ at: number; x?: number; y?: number; armed: boolean }>({ at: performance.now(), armed: false })
  const details = useQuery({
    queryKey: ['title', item.type, item.id],
    queryFn: () => api.title(item.type, item.id),
    staleTime: 5 * 60_000,
  })
  const genres = (details.data as { genres?: { id: number; name: string }[] } | undefined)?.genres ?? []
  const rating = formatRating(item.rating)
  const width = Math.round(Math.min(480, Math.max(320, rect.width * 1.4)))
  const img = item.backdrop?.replace('/t/p/w1280/', '/t/p/w780/') ?? item.poster

  // Place it centred on the card, kept inside the window, then let it grow from the card's own rectangle (FLIP):
  // it starts at the card's width, sitting on the card, and eases out to its place.
  useLayoutEffect(() => {
    const el = ref.current
    if (!el) return
    for (const f of el.querySelectorAll<HTMLElement>('a, button')) f.tabIndex = -1
    const h = el.offsetHeight
    const pad = 12
    const left = Math.min(window.innerWidth - width - pad, Math.max(pad, rect.left + rect.width / 2 - width / 2))
    const top = Math.max(pad, Math.min(window.innerHeight - h - pad, Math.max(70, rect.top + rect.height / 2 - h / 2)))
    el.style.left = `${left}px`
    el.style.top = `${top}px`
    if (!canTilt()) return
    const s = rect.width / width
    const dx = rect.left + rect.width / 2 - (left + width / 2)
    const cy = h * s > rect.height ? rect.top + (h * s) / 2 : rect.top + rect.height / 2
    const dy = cy - (top + h / 2)
    el.animate(
      [{ transform: `translate(${dx.toFixed(1)}px, ${dy.toFixed(1)}px) scale(${s.toFixed(4)})` }, { transform: 'none' }],
      { duration: state.instant ? 320 : 480, easing: 'cubic-bezier(0.22, 1, 0.36, 1)' },
    )
    el.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 150, easing: 'ease-out' })
  }, [])

  // The panel's glow takes the picture's colour; a tilt still in flight ends with the panel.
  useEffect(() => {
    const node = card.current
    let on = true
    if (img)
      void imageColor(img).then((c) => {
        if (on && c) node?.style.setProperty('--tint', c)
      })
    return () => {
      on = false
      if (node) tiltDrop(node)
    }
  }, [img])

  return (
    <div
      ref={ref}
      className={`cpv${state.instant ? ' is-instant' : ''}${state.out ? ' is-out' : ''}`}
      style={{ width }}
      aria-hidden="true"
      onPointerEnter={() => window.clearTimeout(hideTimer)}
      onClickCapture={(e) => {
        if (aim.current.armed) return
        e.preventDefault()
        e.stopPropagation()
        navigate(titlePath(item))
      }}
      onPointerMove={(e) => {
        const a = aim.current
        if (a.x === undefined || a.y === undefined) {
          a.x = e.clientX
          a.y = e.clientY
        } else if (!a.armed) a.armed = performance.now() - a.at > 250 && Math.hypot(e.clientX - a.x, e.clientY - a.y) > 8
        // the mouse aiming at a button of the card underneath (play, remove): the panel steps aside at once
        if (e.pointerType === 'mouse' && overHold(state.el, e.clientX, e.clientY)) {
          ref.current?.classList.add('is-out')
          closePreview()
          return
        }
        if (card.current && e.pointerType === 'mouse' && canTilt())
          tiltMove(card.current, e.clientX, e.clientY, { max: 6.5, grow: 0, glare: glare.current })
      }}
      onPointerLeave={() => {
        if (card.current) tiltRelease(card.current)
        closePreview(60)
      }}
    >
      <div
        className="cpv-card"
        ref={card}
        onClick={(e) => {
          // the panel stands for the card: a click anywhere but its own buttons opens the title
          if (!(e.target as Element).closest('a, button')) navigate(titlePath(item))
        }}
      >
        <Link to={titlePath(item)} className="cpv-media">
          {img ? <img src={img} alt="" decoding="async" /> : <Icon name="film" size={32} />}
        </Link>
        <div className="cpv-body">
          <h3 className="cpv-title">{item.title}</h3>
          <ul className="cpv-meta">
            {rating && (
              <li className="cpv-rating">
                <Icon name="star" size={12} />
                {rating}
              </li>
            )}
            {item.year && <li>{item.year}</li>}
            <li>{typeLabel(item.type)}</li>
            {genres.slice(0, 2).map((g) => (
              <li key={g.id}>{g.name}</li>
            ))}
          </ul>
          {item.overview && <p className="cpv-overview">{item.overview}</p>}
          <div className="cpv-actions">
            <Link to={playStartPath(item)} className="btn btn-primary cpv-play">
              <Icon name="play" size={16} />
              {t('common.play')}
            </Link>
            <SaveButton item={item} variant="round" />
            <Link to={titlePath(item)} className="icon-btn cpv-more" aria-label={t('common.details')}>
              <Icon name="info" size={18} />
            </Link>
          </div>
        </div>
        <span className="tilt-glare" ref={glare} aria-hidden="true" />
      </div>
    </div>
  )
}
