import { useEffect, useLayoutEffect, useRef, useSyncExternalStore, type FocusEvent, type PointerEvent } from 'react'
import { createPortal } from 'react-dom'
import { useQuery } from '@tanstack/react-query'
import { Link, useLocation } from 'react-router'
import { useI18n } from '../i18n'
import { api, playStartPath, titlePath, type Item } from '../lib/api'
import { formatRating, typeLabel } from '../lib/format'
import Icon from './Icon'
import SaveButton from './SaveButton'

/**
 * The expanded card: after a short rest of the mouse (or keyboard focus) on a card, a larger panel with the
 * backdrop, genres, a few lines of the story and the actions grows out of it. One panel for the whole app, drawn
 * fixed over the card so rows with overflow clipping do not cut it. Touch and coarse pointers never see it.
 */
type Open = { item: Item; rect: DOMRect; seq: number; instant: boolean; out: boolean }

const DELAY = 300
let open: Open | null = null
let seq = 0
let showTimer = 0
let hideTimer = 0
const subs = new Set<() => void>()
const emit = () => subs.forEach((f) => f())
const subscribe = (f: () => void) => {
  subs.add(f)
  return () => subs.delete(f)
}

const finePointer = () => window.matchMedia('(hover: hover) and (pointer: fine)').matches

function show(el: HTMLElement, item: Item, delay: number) {
  window.clearTimeout(showTimer)
  window.clearTimeout(hideTimer)
  showTimer = window.setTimeout(() => {
    if (!el.isConnected) return
    const instant = !!open && !open.out
    open = { item, rect: el.getBoundingClientRect(), seq: ++seq, instant, out: false }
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
    emit()
    hideTimer = window.setTimeout(() => {
      open = null
      emit()
    }, 140)
  }, soon)
}

/** Handlers for a card: mouse rest or keyboard focus opens the panel, leaving closes it. */
export function usePreview(item: Item) {
  return {
    onPointerEnter: (e: PointerEvent<HTMLElement>) => {
      if (e.pointerType !== 'mouse' || !finePointer()) return
      show(e.currentTarget, item, open && !open.out ? 60 : DELAY)
    },
    onPointerLeave: (e: PointerEvent<HTMLElement>) => {
      if (e.pointerType === 'mouse') closePreview(90)
    },
    onFocus: (e: FocusEvent<HTMLElement>) => {
      const target = e.target as HTMLElement
      if (finePointer() && target.matches(':focus-visible')) show(e.currentTarget, item, DELAY)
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
  const ref = useRef<HTMLDivElement>(null)
  const details = useQuery({
    queryKey: ['title', item.type, item.id],
    queryFn: () => api.title(item.type, item.id),
    staleTime: 5 * 60_000,
  })
  const genres = (details.data as { genres?: { id: number; name: string }[] } | undefined)?.genres ?? []
  const rating = formatRating(item.rating)
  const width = Math.round(Math.min(480, Math.max(320, rect.width * 1.4)))

  // Place it centred on the card, kept inside the window; it grows out of the card's centre.
  useLayoutEffect(() => {
    const el = ref.current
    if (!el) return
    for (const f of el.querySelectorAll<HTMLElement>('a, button')) f.tabIndex = -1
    // before the first measure: that measure resolves the @starting-style scale
    el.style.setProperty('--cpv-from', String(Math.min(0.95, rect.width / width).toFixed(3)))
    const h = el.offsetHeight
    const pad = 12
    const top0 = Math.max(70, rect.top + rect.height / 2 - h / 2)
    const left = Math.min(window.innerWidth - width - pad, Math.max(pad, rect.left + rect.width / 2 - width / 2))
    const top = Math.min(window.innerHeight - h - pad, top0)
    el.style.left = `${left}px`
    el.style.top = `${Math.max(pad, top)}px`
    el.style.transformOrigin = `${rect.left + rect.width / 2 - left}px ${rect.top + rect.height / 2 - Math.max(pad, top)}px`
  }, [rect, width])

  const img = item.backdrop?.replace('/t/p/w1280/', '/t/p/w780/') ?? item.poster
  return (
    <div
      ref={ref}
      className={`cpv${state.instant ? ' is-instant' : ''}${state.out ? ' is-out' : ''}`}
      style={{ width }}
      aria-hidden="true"
      onPointerEnter={() => window.clearTimeout(hideTimer)}
      onPointerLeave={() => closePreview(60)}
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
    </div>
  )
}
