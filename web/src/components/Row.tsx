import { useEffect, useRef, useState, type ReactNode } from 'react'
import { dragScroll } from '../lib/dragScroll'
import { DismissRow } from './DismissChip'

type Props = { title: string; children: ReactNode; action?: ReactNode; look?: 'rank' | 'wide' | 'poster' | 'top' | 'tiles'; reco?: boolean; dismiss?: boolean }

/** Horizontal scroll shelf: native scroll/snap, dragged sideways with the mouse, soft fades where more is waiting. */
export default function Row({ title, children, action, look, reco, dismiss }: Props) {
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
    // no sync read on mount: that forces a layout per shelf while the page commits. The observer reports once right
    // after the browser's own layout, with the same values.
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
      // a recommendation row: a card marked as watched there leaves it (WatchedChip)
      data-reco={reco || undefined}
    >
      <div className="row-head">
        <h2 className="row-title">{title}</h2>
        {action}
      </div>
      <div className={`row-track${edge.start ? '' : ' fade-start'}${edge.end ? '' : ' fade-end'}`} ref={track}>
        {dismiss ? <DismissRow.Provider value>{children}</DismissRow.Provider> : children}
      </div>
    </section>
  )
}
