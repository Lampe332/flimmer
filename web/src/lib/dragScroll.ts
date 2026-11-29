/**
 * Mouse drag-to-scroll for a horizontal shelf. Touch and pen keep the native swipe, wheel and touchpad stay native.
 * A press that travels more than a few pixels becomes a drag: the row follows the mouse, the click that would end it
 * is swallowed and nothing gets selected. On release the browser rolls the row on to a snap point (smooth scroll,
 * no animation frame of our own), so nothing runs once the row is still.
 * Left/right arrow keys move the focus between the cards of the row; focusing a card scrolls it into view.
 * State lives in data attributes (data-drag-scroll, data-dragging), not in className: React rewrites className on
 * every render of the row (its edge fades change while it scrolls) and would drop a class mid-drag, which brings
 * scroll snapping back and pins the row.
 */
const SLOP = 5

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
    delete track.dataset.dragging
    // a flick rolls on; a slow release only settles on the nearest card
    const still = e.timeStamp - lastT > 80
    const fling = still ? 0 : Math.max(-1, Math.min(1, -v / 3)) * track.clientWidth * 0.6
    track.scrollTo({ left: track.scrollLeft + fling, behavior: 'smooth' })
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
