import { useEffect, useRef, useState, type ReactNode } from 'react'
import { useI18n } from '../i18n'
import { dragScroll } from '../lib/dragScroll'
import { DismissRow } from './DismissChip'
import Icon from './Icon'

type Props = { title: string; children: ReactNode; action?: ReactNode; look?: 'rank' | 'wide' | 'poster' | 'top' | 'tiles'; reco?: boolean; dismiss?: boolean }

/**
 * Horizontal scroll shelf: native scroll/snap (a sideways wheel or Shift and the wheel), dragged with the mouse, arrow
 * keys from card to card (lib/dragScroll), two arrows in its head that turn it by a window, fades where more is waiting.
 */
export default function Row({ title, children, action, look, reco, dismiss }: Props) {
  const track = useRef<HTMLDivElement>(null)
  const [edge, setEdge] = useState({ start: true, end: false })
  const { t } = useI18n()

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

  const turn = (by: -1 | 1) => {
    const el = track.current
    el?.scrollBy({ left: by * el.clientWidth * 0.82, behavior: 'smooth' })
  }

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
        {/* for the mouse only: with the keyboard the arrow keys walk through the cards */}
        {!(edge.start && edge.end) && (
          <div className="row-nav">
            <button type="button" className="row-arrow" tabIndex={-1} disabled={edge.start} onClick={() => turn(-1)} aria-label={t('start.rowBack', { title })}>
              <Icon name="left" size={20} />
            </button>
            <button type="button" className="row-arrow" tabIndex={-1} disabled={edge.end} onClick={() => turn(1)} aria-label={t('start.rowNext', { title })}>
              <Icon name="right" size={20} />
            </button>
          </div>
        )}
      </div>
      <div className={`row-track${edge.start ? '' : ' fade-start'}${edge.end ? '' : ' fade-end'}`} ref={track}>
        {dismiss ? <DismissRow.Provider value>{children}</DismissRow.Provider> : children}
      </div>
    </section>
  )
}
