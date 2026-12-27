import { pushBack } from '../lib/platform'
import { useEffect, useLayoutEffect, useRef, useSyncExternalStore, type ReactNode } from 'react'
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
// null leaves rendering to the owner of a non-TMDB card, using the same singleton and panel.
type Open = { item: Item | null; touch?: boolean; el: HTMLElement; rect: DOMRect; seq: number; instant: boolean; out: boolean }

/** First hover waits this long; while the mouse keeps moving over the card the wait starts again. */
const DELAY = 620
const REST = 420
let open: Open | null = null
let seq = 0
let showTimer = 0
let hideTimer = 0
let hover: { el: HTMLElement; item: Item | null } | null = null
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

function display(el: HTMLElement, item: Item | null, touch = false) {
  if (!el.isConnected) return
  const instant = !!open && !open.out
  open = { item, el, rect: el.getBoundingClientRect(), seq: ++seq, instant, out: false, touch }
  mark(el)
  emit()
}

function show(el: HTMLElement, item: Item | null, delay: number) {
  window.clearTimeout(showTimer)
  // An outgoing panel still needs its unmount timer while another card is warming up.
  if (!open?.out) window.clearTimeout(hideTimer)
  const mode = previewMode()
  if (mode === 'off') return
  if (mode === 'fast') delay = Math.round(delay * 0.45)
  showTimer = window.setTimeout(() => display(el, item), delay)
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
function previewHandlers(item: Item | null) {
  return {
    onPointerEnter: (e: React.PointerEvent<HTMLElement> | PointerEvent) => {
      if (e.pointerType !== 'mouse' || !finePointer()) return
      const el = e.currentTarget as HTMLElement
      hover?.el.removeEventListener('pointermove', onHoverMove)
      hover = { el, item }
      el.addEventListener('pointermove', onHoverMove, { passive: true })
      // Closing exposes the source underneath a stationary pointer. Only deliberate
      // movement over it should start another preview.
      if (open?.out && open.el === el) return
      if ((e.target as Element).closest('[data-preview-hold], .card-play')) return
      show(el, item, open && !open.out ? REST : DELAY)
    },
    // a press on the card is a click on it: a panel still waiting to open would land on top of it
    onPointerDown: () => window.clearTimeout(showTimer),
    onPointerLeave: (e: React.PointerEvent<HTMLElement> | PointerEvent) => {
      const el = e.currentTarget as HTMLElement
      el.removeEventListener('pointermove', onHoverMove)
      if (hover?.el === el) hover = null
      // Native pointerleave fires after React's synthetic enter on the portal. Do not
      // schedule another close after the pointer has already reached this card's panel.
      if (open?.el === el && e.relatedTarget instanceof Element && e.relatedTarget.closest('.cpv')) return
      if (e.pointerType === 'mouse') closePreview(90)
    },
    onFocus: (e: React.FocusEvent<HTMLElement> | FocusEvent) => {
      const target = e.target as HTMLElement
      if (finePointer() && target.matches(':focus-visible') && !target.closest('[data-preview-hold]')) show(e.currentTarget as HTMLElement, item, 300)
    },
    onBlur: (e: React.FocusEvent<HTMLElement> | FocusEvent) => {
      if (open?.touch && e.relatedTarget instanceof Element && e.relatedTarget.closest('.cpv')) return
      if (!(e.currentTarget as HTMLElement).contains(e.relatedTarget as Node | null)) closePreview()
    },
    // Space on the focused card opens it like Enter, instead of scrolling the page (buttons keep their own Space)
    onKeyDown: (e: React.KeyboardEvent<HTMLElement> | KeyboardEvent) => {
      const a = e.target as HTMLElement
      if (e.key !== ' ' || e.repeat || !a.matches('a.card-link')) return
      e.preventDefault()
      a.click()
    },
  }
}

export const usePreview = (item: Item) => previewHandlers(item)

/** Cards with their own catalogue supply the panel content from their action rail. The rail stays
 * subscribed only to its own card, so marks remain live and unmounting the source removes the portal. */
export function useNestedPreview(enabled: boolean) {
  const rail = useRef<HTMLDivElement>(null)
  const owner = useRef<HTMLElement | null>(null)
  const state = useSyncExternalStore(subscribe, () => open && open.el === owner.current ? open : null)
  useLayoutEffect(() => {
    const el = rail.current?.closest<HTMLElement>('.card')
    if (!el) return
    owner.current = el
    const on = previewHandlers(null)
    el.addEventListener('keydown', on.onKeyDown)
    if (enabled) {
      el.addEventListener('pointerenter', on.onPointerEnter)
      el.addEventListener('pointerdown', on.onPointerDown)
      el.addEventListener('pointerleave', on.onPointerLeave)
      el.addEventListener('focusin', on.onFocus)
      el.addEventListener('focusout', on.onBlur)
      // Related cards can receive their metadata while already focused or hovered.
      if (finePointer() && el.querySelector('.card-link:focus-visible')) show(el, null, 300)
      else if (finePointer() && el.matches(':hover:not(:has([data-preview-hold]:hover, .card-play:hover))')) {
        hover?.el.removeEventListener('pointermove', onHoverMove)
        hover = { el, item: null }
        el.addEventListener('pointermove', onHoverMove, { passive: true })
        show(el, null, REST)
      }
    }
    return () => {
      el.removeEventListener('keydown', on.onKeyDown)
      el.removeEventListener('pointerenter', on.onPointerEnter)
      el.removeEventListener('pointermove', onHoverMove)
      el.removeEventListener('pointerdown', on.onPointerDown)
      el.removeEventListener('pointerleave', on.onPointerLeave)
      el.removeEventListener('focusin', on.onFocus)
      el.removeEventListener('focusout', on.onBlur)
      if (hover?.el === el) hover = null
      if (open?.el === el) closePreview()
      owner.current = null
    }
  }, [enabled])
  const expand = () => {
    if (!owner.current) return
    window.clearTimeout(showTimer)
    window.clearTimeout(hideTimer)
    display(owner.current, null, true)
  }
  return { rail, state, expand }
}

export function CardPreviewHost() {
  const state = useSyncExternalStore(subscribe, () => open)
  const { pathname } = useLocation()

  useEffect(() => closePreview(), [pathname])
  useEffect(() => {
    if (!state) return
    const onScroll = (e: Event) => {
      if (open?.touch && e.target instanceof Element && e.target.closest('.cpv')) return
      closePreview()
    }
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && closePreview()
    window.addEventListener('scroll', onScroll, { capture: true, passive: true })
    window.addEventListener('keydown', onKey)
    window.addEventListener('blur', onScroll)
    const release = state.touch ? pushBack(closePreview) : undefined
    if (state.touch) {
      window.addEventListener('pointerdown', onScroll, true)
      window.addEventListener('resize', onScroll)
    }
    return () => {
      release?.()
      window.removeEventListener('scroll', onScroll, { capture: true })
      window.removeEventListener('keydown', onKey)
      window.removeEventListener('blur', onScroll)
      window.removeEventListener('pointerdown', onScroll, true)
      window.removeEventListener('resize', onScroll)
    }
  }, [!!state, state?.touch])

  return state?.item ? <TitlePreview state={state} item={state.item} /> : null
}

function TitlePreview({ state, item }: { state: Open; item: Item }) {
  const details = useQuery({
    queryKey: ['title', item.type, item.id],
    queryFn: () => api.title(item.type, item.id),
    staleTime: 5 * 60_000,
  })
  const genres = (details.data as { genres?: { id: number; name: string }[] } | undefined)?.genres ?? []
  const img = item.backdrop?.replace('/t/p/w1280/', '/t/p/w780/') ?? item.poster

  return <CardPreview state={state} to={titlePath(item)} play={playStartPath(item)}
    img={img} title={item.title} rating={formatRating(item.rating)} year={item.year} overview={item.overview}
    meta={<>
      <li>{typeLabel(item.type)}</li>
      {genres.slice(0, 2).map((g) => <li key={g.id}>{g.name}</li>)}
    </>}
    save={<SaveButton item={item} variant="round" />} />
}

type PanelProps = {
  state: Open
  title: string
  img?: string | null
  artwork?: ReactNode
  year?: string | number | null
  rating?: string | null
  overview?: string | null
  meta: ReactNode
  to: string
  details?: string
  /** Left out when there is nothing to play. */
  play?: string
  playLabel?: string
  save: ReactNode
}

export function CardPreview(props: PanelProps) {
  return createPortal(<Panel key={props.state.seq} {...props} />, document.body)
}

function Panel({ state, title, img, artwork, rating, year, overview, meta, to, details = to,
  play, playLabel, save }: PanelProps) {
  const { rect, touch } = state
  const { t } = useI18n()
  const navigate = useNavigate()
  const ref = useRef<HTMLDivElement>(null)
  const card = useRef<HTMLDivElement>(null)
  const glare = useRef<HTMLSpanElement>(null)
  // The panel grows under a resting mouse: a click already on its way was meant for the card, not for the button
  // that slid beneath it. The buttons count once the mouse has moved over the open panel.
  const aim = useRef<{ at: number; x?: number; y?: number; armed: boolean }>({ at: performance.now(), armed: false })
  const width = Math.round(Math.min(touch ? window.innerWidth - 24 : 480, Math.max(320, rect.width * 1.4)))

  // Place it centred on the card, kept inside the window, then let it grow from the card's own rectangle (FLIP):
  // it starts at the card's width, sitting on the card, and eases out to its place.
  useLayoutEffect(() => {
    const el = ref.current
    if (!el) return
    if (!touch) for (const f of el.querySelectorAll<HTMLElement>('a, button')) f.tabIndex = -1
    const h = el.offsetHeight
    const pad = 12
    const left = Math.min(window.innerWidth - width - pad, Math.max(pad, rect.left + rect.width / 2 - width / 2))
    const top = Math.max(pad, Math.min(window.innerHeight - h - pad, Math.max(70, rect.top + rect.height / 2 - h / 2)))
    el.style.left = `${left}px`
    el.style.top = `${top}px`
    if (touch || !canTilt()) return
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
      className={`cpv${touch ? ' cpv-touch' : ''}${state.instant ? ' is-instant' : ''}${state.out ? ' is-out' : ''}`}
      style={{ width }}
      aria-hidden={touch ? undefined : true}
      role={touch ? 'group' : undefined}
      aria-label={touch ? title : undefined}
      onPointerEnter={() => window.clearTimeout(hideTimer)}
      onClickCapture={(e) => {
        if (touch || aim.current.armed) return
        e.preventDefault()
        e.stopPropagation()
        navigate(to)
      }}
      onPointerMove={(e) => {
        if (touch) return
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
        if (touch) return
        if (card.current) tiltRelease(card.current)
        closePreview(60)
      }}
    >
      <div
        className="cpv-card"
        ref={card}
        onClick={(e) => {
          // the panel stands for the card: a click anywhere but its own buttons opens the title
          if (!(e.target as Element).closest('a, button')) navigate(to)
        }}
      >
        {touch && <button type="button" aria-label={t('toast.close')} className="icon-btn hub-collapse"
          onClick={() => closePreview()}><Icon name="down" size={20} /></button>}
        <Link to={to} className="cpv-media">
          {artwork ?? (img ? <img src={img} alt="" decoding="async" /> : <Icon name="film" size={32} />)}
        </Link>
        <div className="cpv-body">
          <h3 className="cpv-title">{title}</h3>
          <ul className="cpv-meta">
            {rating && (
              <li className="cpv-rating">
                <Icon name="star" size={12} />
                {rating}
              </li>
            )}
            {year && <li>{year}</li>}
            {meta}
          </ul>
          {overview && <p className="cpv-overview">{overview}</p>}
          <div className="cpv-actions">
            {play && <Link to={play} className="btn btn-primary cpv-play">
              <Icon name="play" size={16} />
              {playLabel ?? t('common.play')}
            </Link>}
            {save}
            <Link to={details} className="icon-btn cpv-more" aria-label={t('common.details')}>
              <Icon name="info" size={18} />
            </Link>
          </div>
        </div>
        <span className="tilt-glare" ref={glare} aria-hidden="true" />
      </div>
    </div>
  )
}
