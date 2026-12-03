/**
 * Touch press for cards. A WebView sets :active on a tap only late (or not at all when the finger lifts fast), so the
 * small give of a card under the finger was rarely seen. A passive pointerdown marks the card link with
 * data-pressed after a short wait (a finger that starts a scroll fires pointercancel first, so scrolling never presses
 * a card), a quick tap still shows it for a moment. Passive listeners only: nothing here can delay or block a scroll.
 */
const SHOW_AFTER = 60
const HOLD_MIN = 110

export function installTouchPress() {
  let link: HTMLElement | null = null
  let shown = 0
  let timer = 0

  const show = () => {
    timer = 0
    if (!link) return
    link.dataset.pressed = ''
    shown = performance.now()
  }
  const release = (keep: boolean) => {
    const el = link
    link = null
    if (!el) return
    if (timer) {
      clearTimeout(timer)
      timer = 0
      if (!keep) return
      el.dataset.pressed = ''
      shown = performance.now()
    }
    const wait = keep ? Math.max(0, HOLD_MIN - (performance.now() - shown)) : 0
    setTimeout(() => delete el.dataset.pressed, wait)
  }

  document.addEventListener(
    'pointerdown',
    (e) => {
      if (e.pointerType !== 'touch' || !e.isPrimary) return
      const target = e.target as Element | null
      // the round buttons on a card (play, save) have their own press; they must not press the whole card
      if (!target || target.closest('button, .card-play')) return
      const el = target.closest<HTMLElement>('.card-link')
      if (!el) return
      release(false)
      link = el
      timer = window.setTimeout(show, SHOW_AFTER)
    },
    { passive: true },
  )
  document.addEventListener('pointerup', () => release(true), { passive: true })
  document.addEventListener('pointercancel', () => release(false), { passive: true })
}
