/**
 * Mouse drag-to-scroll for a horizontal shelf. Touch and pen keep the native swipe, wheel and touchpad stay native.
 * A press that travels more than a few pixels becomes a drag: the row follows the mouse, the click that would end it
 * is swallowed and nothing gets selected. On release the row glides to the nearest card edge, a flick at most one card on (smooth scroll,
 * no animation frame of our own), so nothing runs once the row is still.
 * Left/right arrow keys move the focus between the cards of the row; focusing a card scrolls it into view.
 * State lives in data attributes (data-drag-scroll, data-dragging), not in className: React rewrites className on
 * every render of the row (its edge fades change while it scrolls) and would drop a class mid-drag, which brings
 * scroll snapping back and pins the row.
 */
const SLOP = 5

/** The scroll positions at which a card's leading edge sits at the row's snap line, in order. */
function cardEdges(track: HTMLElement) {
  const css = getComputedStyle(track)
  const pad = parseFloat(css.scrollPaddingLeft) || 0
  const max = track.scrollWidth - track.clientWidth
  const base = track.getBoundingClientRect().left - track.scrollLeft + pad
  const edges = [...track.children].map((c) => Math.round(Math.min(max, Math.max(0, c.getBoundingClientRect().left - base))))
  return [...new Set(edges)].sort((a, b) => a - b)
}

export function dragScroll(track: HTMLElement) {
  let id = -1
  let startX = 0
  let startLeft = 0
  let dragging = false
  let swallow = false
  let lastX = 0
  let lastT = 0
  let v = 0

  const down = (e: PointerEvent) => {
    if (e.pointerType !== 'mouse' || e.button !== 0 || id !== -1) return
    if (track.scrollWidth <= track.clientWidth + 1) return
    // no native link/image drag or text selection: either would cancel the pointer mid-drag
    e.preventDefault()
    id = e.pointerId
    startX = lastX = e.clientX
    lastT = e.timeStamp
    startLeft = track.scrollLeft
    dragging = false
    swallow = false
    v = 0
    window.addEventListener('pointermove', move)
    window.addEventListener('pointerup', up)
    window.addEventListener('pointercancel', up)
  }
  const move = (e: PointerEvent) => {
    if (e.pointerId !== id) return
    const dx = e.clientX - startX
    if (!dragging) {
      if (Math.abs(dx) <= SLOP) return
      dragging = true
      swallow = true
      track.dataset.dragging = ''
      try {
        track.setPointerCapture(id)
      } catch {
        /* pointer already gone */
      }
      getSelection()?.removeAllRanges()
    }
    e.preventDefault()
    const dt = e.timeStamp - lastT
    if (dt > 0) v = 0.7 * ((e.clientX - lastX) / dt) + 0.3 * v
    lastX = e.clientX
    lastT = e.timeStamp
    track.scrollLeft = startLeft - dx
  }
  const up = (e: PointerEvent) => {
    if (e.pointerId !== id) return
    window.removeEventListener('pointermove', move)
    window.removeEventListener('pointerup', up)
    window.removeEventListener('pointercancel', up)
    id = -1
    if (!dragging) return
    dragging = false
    // No roll-out: the row settles on the nearest card edge; a quick flick goes on to the next edge in its direction,
    // so it never travels more than one card past the release point.
    const still = e.timeStamp - lastT > 80
    const at = track.scrollLeft
    const edges = cardEdges(track)
    let left = edges.reduce((best, x) => (Math.abs(x - at) < Math.abs(best - at) ? x : best), at)
    if (!still && Math.abs(v) > 0.4) {
      const ahead = v < 0 ? edges.find((x) => x > at + 1) : [...edges].reverse().find((x) => x < at - 1)
      if (ahead !== undefined) left = ahead
    }
    track.scrollTo({ left, behavior: 'smooth' })
    // snapping stays off until the row has settled, or the browser would snap it a second time on the way
    const settle = () => {
      window.clearTimeout(timer)
      track.removeEventListener('scrollend', settle)
      if (id === -1) delete track.dataset.dragging
    }
    const timer = window.setTimeout(settle, 700)
    track.addEventListener('scrollend', settle)
    if (Math.abs(left - at) < 1) settle()
    window.setTimeout(() => (swallow = false), 0)
  }
  const click = (e: MouseEvent) => {
    if (!swallow) return
    swallow = false
    e.preventDefault()
    e.stopPropagation()
  }
  const noDrag = (e: DragEvent) => e.preventDefault()
  const key = (e: KeyboardEvent) => {
    if ((e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') || e.altKey || e.ctrlKey || e.metaKey) return
    const items = [...track.children]
      .map((c) => c.querySelector<HTMLElement>('a[href], button:not([disabled])'))
      .filter((a): a is HTMLElement => !!a)
    const at = items.findIndex((a) => a.contains(document.activeElement))
    if (at === -1) return
    const next = items[at + (e.key === 'ArrowRight' ? 1 : -1)]
    if (!next) return
    e.preventDefault()
    next.focus({ preventScroll: true })
    next.scrollIntoView({ block: 'nearest', inline: 'nearest' })
  }

  track.dataset.dragScroll = ''
  track.addEventListener('pointerdown', down)
  track.addEventListener('click', click, true)
  track.addEventListener('dragstart', noDrag)
  track.addEventListener('keydown', key)
  return () => {
    delete track.dataset.dragScroll
    delete track.dataset.dragging
    track.removeEventListener('pointerdown', down)
    track.removeEventListener('click', click, true)
    track.removeEventListener('dragstart', noDrag)
    track.removeEventListener('keydown', key)
    window.removeEventListener('pointermove', move)
    window.removeEventListener('pointerup', up)
    window.removeEventListener('pointercancel', up)
  }
}

/** Stable ref callback for shelves outside Row: React 19 runs the returned cleanup on unmount. */
export const dragRef = (el: HTMLElement | null) => (el ? dragScroll(el) : undefined)
