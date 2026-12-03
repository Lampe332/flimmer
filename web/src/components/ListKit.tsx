import { startTransition, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { useLocation, useNavigationType } from 'react-router'
import { useI18n } from '../i18n'
import type { MediaType } from '../lib/api'
import Icon, { type IconName } from './Icon'

/** Shared pieces of the Watchlist and History pages. */

export type Kind = 'all' | MediaType

/** Last scroll position per history entry of a page with a growing list. */
const scrolls = new Map<string, number>()

/**
 * How many cards of a long list to render: the first `first` at once, the rest in small steps, one per painted frame
 * and as interruptible updates, so hundreds of cards never block the page in one long task. A new `reset` (filter,
 * sort) starts from the top again. Back/forward renders, before the first paint, only as many cards as the saved scroll
 * position needs (rendering all of them cost 0.6 s at 4x CPU even when the page was left at the top).
 */
export function useGrowing(total: number, reset: string, first = 24, step = 12): number {
  const { key } = useLocation()
  const pop = useNavigationType() === 'POP'
  const [s, setS] = useState(() => ({ reset, n: first }))
  let n = s.n
  if (s.reset !== reset) {
    n = first
    setS({ reset, n })
  }
  const shown = Math.min(n, total)

  useLayoutEffect(() => {
    const onScroll = () => scrolls.set(key, window.scrollY)
    window.addEventListener('scroll', onScroll, { passive: true })
    return () => window.removeEventListener('scroll', onScroll)
  }, [key])

  // back/forward: grow synchronously until the page is tall enough for the scroll restore (App), then grow as usual
  const target = useRef(pop ? (scrolls.get(key) ?? 0) : 0)
  useLayoutEffect(() => {
    const y = target.current
    if (!y || shown >= total) return
    if (document.documentElement.scrollHeight >= y + window.innerHeight * 2) {
      target.current = 0
      return
    }
    setS((p) => ({ ...p, n: p.n + step * 4 }))
  }, [shown, total, step])

  useEffect(() => {
    if (n >= total) return
    let id = 0
    // after the next paint: each step is its own short task, the frames in between stay free for scrolling and input
    const frame = requestAnimationFrame(() => {
      id = window.setTimeout(() => startTransition(() => setS((p) => ({ ...p, n: p.n + step }))), 0)
    })
    return () => {
      cancelAnimationFrame(frame)
      window.clearTimeout(id)
    }
  }, [n, total, step])
  return shown
}

export function countKinds(types: MediaType[]): Record<Kind, number> {
  const c: Record<Kind, number> = { all: types.length, movie: 0, tv: 0 }
  for (const k of types) c[k]++
  return c
}

/** A filter that points at an empty category (the last of its kind was just removed) falls back to "all". */
export function liveKind(kind: Kind, counts: Record<Kind, number>): Kind {
  return kind !== 'all' && counts[kind] === 0 ? 'all' : kind
}

/** All / Movies / TV shows as one pill group with counts. */
export function KindFilter({ value, counts, onChange }: { value: Kind; counts: Record<Kind, number>; onChange: (k: Kind) => void }) {
  const { t } = useI18n()
  const opts: [Kind, string][] = [
    ['all', t('search.all')],
    ['movie', t('nav.movies')],
    ['tv', t('nav.tv')],
  ]
  return (
    <div className="lx-seg" role="group" aria-label={t('list.filter')}>
      {opts.map(([k, label]) => (
        <button
          key={k}
          type="button"
          className="lx-seg-btn"
          aria-pressed={value === k}
          disabled={k !== 'all' && counts[k] === 0}
          onClick={() => onChange(k)}
        >
          {label}
          <span className="lx-seg-n">{counts[k]}</span>
        </button>
      ))}
    </div>
  )
}

type EmptyProps = {
  icon: IconName
  title: string
  text: string
  /** backdrop behind the whole panel */
  bg: string | null
  /** two or three covers fanned out on the right (posters, or backdrops with `wide`) */
  art: string[]
  wide?: boolean
  children: ReactNode
}

/** Big empty-page panel: invitation on the left, a fan of covers from what is trending on the right. */
export function ListEmpty({ icon, title, text, bg, art, wide, children }: EmptyProps) {
  return (
    <section className={`lx-empty${wide ? ' is-wide' : ''}`}>
      {bg && (
        <div className="lx-empty-bg" aria-hidden="true">
          <img src={bg} alt="" decoding="async" />
        </div>
      )}
      <div className="lx-empty-text">
        <span className="lx-empty-icon" aria-hidden="true">
          <Icon name={icon} size={26} />
        </span>
        <h1 className="lx-empty-title">{title}</h1>
        <p className="lx-empty-sub">{text}</p>
        <div className="lx-actions">{children}</div>
      </div>
      {art.length > 0 && (
        <div className="lx-fan" aria-hidden="true">
          {art.slice(0, 3).map((src, i) => (
            <img key={src} src={src} className={`lx-fan-img lx-fan-${i}`} alt="" decoding="async" />
          ))}
        </div>
      )}
    </section>
  )
}
