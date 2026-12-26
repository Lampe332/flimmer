import { useEffect, useSyncExternalStore } from 'react'

export const isPlayerPath = (path: string) => path.startsWith('/play/') || /^\/(?:local\/[^/]+|hentais\/(?!(?:search|local|favorites|watchlist|history|likes|settings)(?:\/|$))[^/]+)\/?$/.test(path)

/**
 * Phone layout: the same width rule as the stylesheet's phone block (max-width: 760px). Touch devices with a mouse
 * on a wide screen keep the desktop layout; a desktop browser made narrow gets the phone layout, like the CSS.
 */
export const PHONE_MQ = '(max-width: 760px)'
/** A finger is the main pointer (phones, tablets): the player gets its touch controls. */
export const COARSE_MQ = '(pointer: coarse)'

/** The Android app (Android System WebView, "; wv)" in the user agent). */
export const IS_ANDROID_APP = /Android/.test(navigator.userAgent) && /; wv\)/.test(navigator.userAgent)

function useMedia(query: string): boolean {
  return useSyncExternalStore(
    (on) => {
      const mq = window.matchMedia(query)
      mq.addEventListener('change', on)
      return () => mq.removeEventListener('change', on)
    },
    () => window.matchMedia(query).matches,
  )
}

export const useIsPhone = () => useMedia(PHONE_MQ)
/**
 * Tablet layout: a finger is the main pointer, the window is wider than the phone layout and tall enough that a
 * phone turned sideways stays out. Same rule as the blocks in tablet*.css; it holds in the app and in a browser.
 */
export const TABLET_MQ = '(pointer: coarse) and (min-width: 761px) and (min-height: 600px)'
/** The wide tablet step (landscape). Upright and landscape differ in CSS only, never in which components render. */
export const TABLET_WIDE_MQ = '(pointer: coarse) and (min-width: 1000px) and (min-height: 600px)'
export const useIsTablet = () => useMedia(TABLET_MQ)
export const useTabletWide = () => useMedia(TABLET_WIDE_MQ)
/**
 * The player page without app chrome: phones upright (the phone layout) and phones turned sideways (wide but low).
 * Same rule as the `.is-bare` player styles in mobile.css.
 */
export const PHONE_PLAYER_MQ = `${PHONE_MQ}, (orientation: landscape) and (max-height: 500px)`
export const usePhonePlayer = () => useMedia(PHONE_PLAYER_MQ)
export const useCoarse = () => useMedia(COARSE_MQ)
export const isPhone = () => window.matchMedia(PHONE_MQ).matches

/** Phone, tablet or the Android app: texts say "this device" there, not "this computer". */
export function useOnDevice(): boolean {
  const coarse = useCoarse()
  const phone = useIsPhone()
  return IS_ANDROID_APP || coarse || phone
}
const TYPING_INPUT = /^(text|search|email|url|tel|number|password)$/
const isTypingField = (el: Element | null): boolean =>
  el instanceof HTMLTextAreaElement ||
  (el instanceof HTMLInputElement && TYPING_INPUT.test(el.type) && !el.readOnly) ||
  (el instanceof HTMLElement && el.isContentEditable)

/**
 * On-screen keyboard: `data-kbd` on <html> while a text field has focus and the visible height is clearly lower than
 * the tallest seen at this width. The Android app shrinks the whole WebView for the keyboard (MainActivity pads the
 * IME inset), a browser may shrink only the visual viewport; visualViewport covers both. The phone CSS hides the tab
 * bar then, as Android apps do, so it no longer sits on the keyboard over the field being typed in.
 */
export function useKeyboardFlag(): void {
  useEffect(() => {
    const root = document.documentElement
    const vv = window.visualViewport
    const coarse = window.matchMedia(COARSE_MQ)
    let width = 0
    let tallest = 0
    let frame = 0
    const update = () => {
      frame = 0
      const h = vv ? vv.height * vv.scale : window.innerHeight
      if (window.innerWidth !== width) {
        width = window.innerWidth
        tallest = h
      } else tallest = Math.max(tallest, h)
      const open = coarse.matches && tallest - h > 120 && isTypingField(document.activeElement)
      if (open) root.dataset.kbd = ''
      else delete root.dataset.kbd
    }
    // focus moving from one field to the next fires focusout before focusin: decide once both are through
    const later = () => {
      if (!frame) frame = requestAnimationFrame(update)
    }
    update()
    const target: EventTarget = vv ?? window
    target.addEventListener('resize', later)
    window.addEventListener('resize', later)
    document.addEventListener('focusin', later)
    document.addEventListener('focusout', later)
    return () => {
      cancelAnimationFrame(frame)
      target.removeEventListener('resize', later)
      window.removeEventListener('resize', later)
      document.removeEventListener('focusin', later)
      document.removeEventListener('focusout', later)
      delete root.dataset.kbd
    }
  }, [])
}

/** A mouse that hovers: card lean, hover preview, wheel and media keys only work with one (lib/tilt, CardPreview). */
export const FINE_MQ = '(hover: hover) and (pointer: fine)'
export const useFinePointer = () => useMedia(FINE_MQ)

/**
 * TMDB artwork in the size the phone needs: a 104 px poster is drawn from w342 instead of w500 and a 250 px wide
 * card from w780 instead of w1280 (less than half the pixels to load and decode). Desktop keeps the server's sizes.
 */
export function phoneImage(url: string | null | undefined, kind: 'poster' | 'wide'): string | undefined {
  if (!url) return undefined
  if (!isPhone()) return url
  return kind === 'poster' ? url.replace('/t/p/w500/', '/t/p/w342/') : url.replace('/t/p/w1280/', '/t/p/w780/')
}

// ---------------------------------------------------------------- Back closes the top sheet first

type Closer = () => void
const stack: Closer[] = []

/**
 * Android Back while a sheet is open closes the sheet. Outside fullscreen the sheet adds a history entry that Back
 * pops (the WebView goes back in its history); in fullscreen the app asks `window.flimmerBack()` before it leaves
 * fullscreen (MainActivity). Returns a function that closes from the UI and removes the entry again.
 */
export function pushBack(close: Closer): () => void {
  stack.push(close)
  const depth = stack.length
  const marker = { ...(window.history.state ?? {}), flimmerSheet: depth }
  window.history.pushState(marker, '')
  let done = false
  const onPop = () => {
    // a sheet stacked on top (a menu's sub page) was popped: this one's entry is still there
    if (done || ((window.history.state as { flimmerSheet?: number } | null)?.flimmerSheet ?? 0) >= depth) return
    done = true
    window.removeEventListener('popstate', onPop)
    remove()
    close()
  }
  const remove = () => {
    const i = stack.lastIndexOf(close)
    if (i >= 0) stack.splice(i, 1)
  }
  window.addEventListener('popstate', onPop)
  return () => {
    if (done) return
    done = true
    window.removeEventListener('popstate', onPop)
    remove()
    if (window.history.state?.flimmerSheet) backSoon()
  }
}

/** Sheets closing together (a menu and its sub page) drop all their entries in one step. */
let pendingBack = 0
function backSoon() {
  if (pendingBack++ > 0) return
  queueMicrotask(() => {
    const n = pendingBack
    pendingBack = 0
    window.history.go(-n)
  })
}

declare global {
  interface Window {
    flimmerBack?: () => boolean
  }
}
/** Called by the Android app on Back in fullscreen: true when a sheet was open and is now closed. */
window.flimmerBack = () => {
  const top = stack.at(-1)
  if (!top) return false
  window.history.back()
  return true
}

// ---------------------------------------------------------------- smaller TMDB copies for small pictures

const TMDB_W = [92, 154, 185, 342, 500, 780]

/**
 * The TMDB copies of an image up to its own width as a srcset: a cover drawn 46 px wide takes w92 or w154 instead of
 * decoding the whole w500 poster. With a `sizes` no smaller than the drawn width the picture stays as sharp as before.
 */
export function tmdbSrcSet(url: string | null | undefined): string | undefined {
  const m = url ? /\/t\/p\/w(\d+)\//.exec(url) : null
  if (!url || !m) return undefined
  const own = Number(m[1])
  return [...TMDB_W.filter((w) => w < own), own].map((w) => `${url.replace(m[0], `/t/p/w${w}/`)} ${w}w`).join(', ')
}
