/**
 * Mood light for the home page: one colour pulled out of a picture (hero backdrop or hovered card), shown as a
 * soft glow behind the shelves. Two stacked layers cross-fade by opacity, so nothing is repainted per frame.
 */
const cache = new Map<string, Promise<string | null>>()

const small = (src: string) => src.replace(/\/t\/p\/(?:w1280|w780|original)\//, '/t/p/w300/')

function pick(d: Uint8ClampedArray): string {
  let r = 0
  let g = 0
  let b = 0
  let w = 0
  for (let i = 0; i < d.length; i += 4) {
    const pr = d[i] ?? 0
    const pg = d[i + 1] ?? 0
    const pb = d[i + 2] ?? 0
    const mx = Math.max(pr, pg, pb)
    const mn = Math.min(pr, pg, pb)
    const sat = mx ? (mx - mn) / mx : 0
    const k = sat * sat * (mx / 255) + 0.02
    r += pr * k
    g += pg * k
    b += pb * k
    w += k
  }
  r /= w
  g /= w
  b /= w
  const top = Math.max(r, g, b, 1)
  const f = 220 / top
  r *= f
  g *= f
  b *= f
  const sat = (220 - Math.min(r, g, b)) / 220
  // a grey picture gets the cool default instead of a white haze
  if (sat < 0.08) return '108 128 214'
  if (sat < 0.6) {
    const k = 0.6 / sat
    r = Math.max(0, 220 - (220 - r) * k)
    g = Math.max(0, 220 - (220 - g) * k)
    b = Math.max(0, 220 - (220 - b) * k)
  }
  return `${Math.round(r)} ${Math.round(g)} ${Math.round(b)}`
}

/** Dominant vivid colour of a picture as "r g b", or null when it cannot be read. */
export function imageColor(src: string): Promise<string | null> {
  const url = small(src)
  let p = cache.get(url)
  if (!p) {
    p = new Promise<string | null>((done) => {
      const img = new Image()
      img.crossOrigin = 'anonymous'
      img.decoding = 'async'
      img.onerror = () => done(null)
      img.onload = () => {
        try {
          const c = document.createElement('canvas')
          c.width = c.height = 12
          const ctx = c.getContext('2d', { willReadFrequently: true })
          if (!ctx) return done(null)
          ctx.drawImage(img, 0, 0, 12, 12)
          done(pick(ctx.getImageData(0, 0, 12, 12).data))
        } catch {
          done(null)
        }
      }
      // own URL: the CDN answers a request without Origin with no CORS header, and the browser would
      // reuse that cached poster here and block the canvas read
      img.src = `${url}${url.includes('?') ? '&' : '?'}cors=1`
    })
    cache.set(url, p)
  }
  return p
}

let host: HTMLElement | null = null
const want: { hero: string | null; card: string | null } = { hero: null, card: null }
let shown = ''
let flip = 0

const ambientOff = () => document.documentElement.dataset.ambient === 'off'

function paint() {
  if (!host) return
  // switched off in the settings: both layers stay dark (home.css hides the host as well)
  if (ambientOff()) {
    for (const l of host.children) l.classList.remove('is-on')
    shown = ''
    return
  }
  const c = want.card ?? want.hero
  if ((c ?? '') === shown) return
  shown = c ?? ''
  const layers = host.children
  if (!c) {
    for (const l of layers) l.classList.remove('is-on')
    return
  }
  flip ^= 1
  const on = layers[flip] as HTMLElement | undefined
  if (!on) return
  on.style.setProperty('--amb', c)
  on.classList.add('is-on')
  layers[flip ^ 1]?.classList.remove('is-on')
}

/** The hovered card's colour wins over the hero's; null hands back. */
export function setAmbient(slot: 'hero' | 'card', rgb: string | null) {
  want[slot] = rgb
  paint()
}

/** Ref callback for the element holding the two glow layers. */
export function bindAmbient(el: HTMLElement | null) {
  host = el
  shown = ''
  paint()
  return () => {
    host = null
  }
}
