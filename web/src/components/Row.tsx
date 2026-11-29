import { useEffect, useRef, useState, type ReactNode } from 'react'
import { dragScroll } from '../lib/dragScroll'

type Props = { title: string; children: ReactNode; action?: ReactNode; look?: 'rank' | 'wide' | 'poster' | 'top' | 'tiles' }

/** Horizontal scroll shelf: native scroll/snap, dragged sideways with the mouse, soft fades where more is waiting. */
export default function Row({ title, children, action, look }: Props) {
  const track = useRef<HTMLDivElement>(null)
  const [edge, setEdge] = useState({ start: true, end: false })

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

  useEffect(() => (track.current ? dragScroll(track.current) : undefined), [])

  return (
    <section
      className={`row${look ? ` row-${look}` : ''}`}
      aria-label={title}
    >
      <div className="row-head">
        <h2 className="row-title">{title}</h2>
        {action}
      </div>
      <div className={`row-track${edge.start ? '' : ' fade-start'}${edge.end ? '' : ' fade-end'}`} ref={track}>
        {children}
      </div>
    </section>
  )
}
