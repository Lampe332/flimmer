import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { useI18n } from '../i18n'
import { reducedMotion } from '../lib/tilt'
import Icon from './Icon'

type Props = { title: string; children: ReactNode; action?: ReactNode; look?: 'rank' | 'wide' | 'poster' | 'top' | 'tiles' }

/** Horizontal scroll shelf: native scroll/snap, paging buttons that know when an end is reached. */
export default function Row({ title, children, action, look }: Props) {
  const root = useRef<HTMLElement>(null)
  const track = useRef<HTMLDivElement>(null)
  const [edge, setEdge] = useState({ start: true, end: false })
  // A shelf that starts below the window comes in once, card after card, when it is first scrolled into view
  // (styles: .row-pre hides, .row-run carries the staggered transition). Shelves already on screen stay as they are.
  const [phase, setPhase] = useState<'pre' | 'run' | 'done'>('done')
  const { t } = useI18n()

  useLayoutEffect(() => {
    const el = root.current
    if (!el || typeof IntersectionObserver === 'undefined' || reducedMotion()) return
    if (el.getBoundingClientRect().top < window.innerHeight) return
    setPhase('pre')
    let timer = 0
    const io = new IntersectionObserver(
      (es) => {
        if (!es.some((e) => e.isIntersecting)) return
        io.disconnect()
        setPhase('run')
        timer = window.setTimeout(() => setPhase('done'), 1400)
      },
      { rootMargin: '0px 0px -8% 0px' },
    )
    io.observe(el)
    return () => {
      io.disconnect()
      window.clearTimeout(timer)
      setPhase('done')
    }
  }, [])

  useEffect(() => {
    const el = track.current
    if (!el) return
    const update = () => {
      const start = el.scrollLeft <= 4
      const end = el.scrollLeft + el.clientWidth >= el.scrollWidth - 4
      setEdge((prev) => (prev.start === start && prev.end === end ? prev : { start, end }))
    }
    update()
    el.addEventListener('scroll', update, { passive: true })
    const ro = new ResizeObserver(update)
    ro.observe(el)
    return () => {
      el.removeEventListener('scroll', update)
      ro.disconnect()
    }
  }, [children])

  const page = (dir: 1 | -1) => {
    const el = track.current
    if (!el) return
    el.scrollBy({ left: dir * el.clientWidth * 0.85, behavior: 'smooth' })
  }

  return (
    <section
      ref={root}
      className={`row${look ? ` row-${look}` : ''}${phase === 'done' ? '' : ` row-${phase}`}`}
      aria-label={title}
    >
      <div className="row-head">
        <h2 className="row-title">{title}</h2>
        {action}
        <div className="row-nav">
          <button
            type="button"
            className="icon-btn"
            onClick={() => page(-1)}
            disabled={edge.start}
            aria-label={t('row.prev', { title })}
          >
            <Icon name="left" size={18} />
          </button>
          <button
            type="button"
            className="icon-btn"
            onClick={() => page(1)}
            disabled={edge.end}
            aria-label={t('row.next', { title })}
          >
            <Icon name="right" size={18} />
          </button>
        </div>
      </div>
      <div className={`row-track${edge.start ? '' : ' fade-start'}${edge.end ? '' : ' fade-end'}`} ref={track}>
        {children}
      </div>
    </section>
  )
}
