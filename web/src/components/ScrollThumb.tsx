import { useEffect, useRef } from 'react'

const FINE_MQ = '(hover: hover) and (pointer: fine)'
const MIN_THUMB = 40

/**
 * The window's scrollbar, drawn over the page instead of beside it: a classic Windows scrollbar keeps a dark
 * column at the right edge that pictures cannot reach. The native bar is hidden on mouse devices (styles.css),
 * this thumb takes its place: drag it, or click the track to page. Wheel, keys and touch scroll natively.
 * It only repaints on scroll, resize and content size changes.
 */
export default function ScrollThumb() {
  const track = useRef<HTMLDivElement>(null)
  const thumb = useRef<HTMLDivElement>(null)

  useEffect(() => {
    const mq = window.matchMedia(FINE_MQ)
    const el = track.current
    const th = thumb.current
    if (!el || !th) return
    const root = document.documentElement
    let size = 0
    let range = 0

    let on = false
    let view = 0
    // scrolling only moves the thumb: sizes and the computed style are read when the page or window changes, so a
    // scroll event never forces a style or layout pass
    const place = () => {
      if (on) th.style.transform = `translateY(${(window.scrollY / range) * (view - size)}px)`
    }
    const update = () => {
      view = window.innerHeight
      const full = root.scrollHeight
      range = full - view
      on = mq.matches && range > 1 && getComputedStyle(root).overflowY !== 'hidden'
      el.hidden = !on
      if (!on) return
      size = Math.max(MIN_THUMB, (view * view) / full)
      th.style.height = `${size}px`
      place()
    }

    let drag: { y: number; from: number } | null = null
    const down = (e: PointerEvent) => {
      if (e.button !== 0) return
      e.preventDefault()
      if (e.target === th) {
        drag = { y: e.clientY, from: window.scrollY }
        th.setPointerCapture(e.pointerId)
        el.classList.add('is-drag')
      } else {
        const top = th.getBoundingClientRect().top
        window.scrollBy({ top: (e.clientY < top ? -1 : 1) * window.innerHeight * 0.9 })
      }
    }
    const move = (e: PointerEvent) => {
      if (!drag) return
      const free = window.innerHeight - size
      if (free > 0) window.scrollTo({ top: drag.from + ((e.clientY - drag.y) * range) / free, behavior: 'instant' })
    }
    const up = () => {
      drag = null
      el.classList.remove('is-drag')
    }

    update()
    const ro = new ResizeObserver(update)
    ro.observe(document.body)
    const mo = new MutationObserver(update)
    mo.observe(root, { attributes: true, attributeFilter: ['style', 'class'] })
    window.addEventListener('scroll', place, { passive: true })
    window.addEventListener('resize', update)
    mq.addEventListener('change', update)
    el.addEventListener('pointerdown', down)
    th.addEventListener('pointermove', move)
    th.addEventListener('pointerup', up)
    th.addEventListener('pointercancel', up)
    return () => {
      ro.disconnect()
      mo.disconnect()
      window.removeEventListener('scroll', place)
      window.removeEventListener('resize', update)
      mq.removeEventListener('change', update)
      el.removeEventListener('pointerdown', down)
      th.removeEventListener('pointermove', move)
      th.removeEventListener('pointerup', up)
      th.removeEventListener('pointercancel', up)
    }
  }, [])

  return (
    <div ref={track} className="scroll-thumb" aria-hidden="true" hidden>
      <div ref={thumb} className="scroll-thumb-bar" />
    </div>
  )
}
