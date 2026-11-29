import { imageColor, setAmbient } from './ambient'

/**
 * Cards lean towards the mouse. One spring loop for all tilted elements: it runs only while something is still
 * moving and stops by itself, so a resting page asks for no frames. Everything is written as transform/opacity
 * straight onto the element.
 */
export const reducedMotion = () =>
  window.matchMedia('(prefers-reduced-motion: reduce)').matches || document.documentElement.dataset.motion === 'reduce'

export const canTilt = () =>
  window.matchMedia('(hover: hover) and (pointer: fine)').matches && !reducedMotion() && document.documentElement.dataset.tilt !== 'off'

export type TiltParts = {
  /** largest angle in degrees */
  max: number
  /** extra scale while hovered */
  grow: number
  glare?: HTMLElement | null
  shadow?: HTMLElement | null
  img?: HTMLElement | null
}

type State = TiltParts & {
  rect: DOMRect
  stale: boolean
  tx: number
  ty: number
  tl: number
  rx: number
  ry: number
  l: number
  vx: number
  vy: number
  vl: number
}

const K = 260
const C = 26
const live = new Map<HTMLElement, State>()
let raf = 0
let last = 0

function clear(el: HTMLElement, s: State) {
  el.style.transform = ''
  el.classList.remove('is-tilt', 'is-hot')
  if (s.glare) {
    s.glare.style.transform = ''
    s.glare.style.opacity = ''
  }
  if (s.shadow) s.shadow.style.opacity = ''
  if (s.img) s.img.style.transform = ''
}

function draw(el: HTMLElement, s: State) {
  const l = Math.min(1, Math.max(0, s.l))
  const nx = s.ry / s.max
  const ny = -s.rx / s.max
  el.style.transform = `perspective(900px) rotateX(${s.rx.toFixed(2)}deg) rotateY(${s.ry.toFixed(2)}deg) scale(${(1 + s.grow * s.l).toFixed(4)})`
  if (s.glare) {
    s.glare.style.transform = `translate3d(${(nx * s.rect.width * 0.5).toFixed(1)}px, ${(ny * s.rect.height * 0.5).toFixed(1)}px, 0)`
    s.glare.style.opacity = l.toFixed(3)
  }
  if (s.shadow) s.shadow.style.opacity = l.toFixed(3)
  if (s.img) s.img.style.transform = `translate3d(${(-nx * 6).toFixed(2)}px, ${(-ny * 6).toFixed(2)}px, 0) scale(${(1 + 0.09 * l).toFixed(4)})`
}

function frame(now: number) {
  const dt = Math.min(0.032, Math.max(0.001, (now - last) / 1000))
  last = now
  let busy = false
  for (const [el, s] of live) {
    s.vx += ((s.tx - s.rx) * K - s.vx * C) * dt
    s.vy += ((s.ty - s.ry) * K - s.vy * C) * dt
    s.vl += ((s.tl - s.l) * K - s.vl * C) * dt
    s.rx += s.vx * dt
    s.ry += s.vy * dt
    s.l += s.vl * dt
    const rest =
      Math.abs(s.tx - s.rx) + Math.abs(s.ty - s.ry) < 0.02 &&
      Math.abs(s.vx) + Math.abs(s.vy) < 0.3 &&
      Math.abs(s.tl - s.l) < 0.002 &&
      Math.abs(s.vl) < 0.03
    if (rest) {
      Object.assign(s, { rx: s.tx, ry: s.ty, l: s.tl, vx: 0, vy: 0, vl: 0 })
      if (s.tl === 0) {
        clear(el, s)
        live.delete(el)
        continue
      }
    } else busy = true
    draw(el, s)
  }
  raf = busy ? requestAnimationFrame(frame) : 0
}

function kick() {
  if (raf) return
  last = performance.now() - 8
  raf = requestAnimationFrame(frame)
}

/** Lean `el` towards a pointer position (client coordinates). */
export function tiltMove(el: HTMLElement, x: number, y: number, parts: TiltParts, lean = 1) {
  let s = live.get(el)
  if (!s) {
    s = { ...parts, rect: el.getBoundingClientRect(), stale: false, tx: 0, ty: 0, tl: 0, rx: 0, ry: 0, l: 0, vx: 0, vy: 0, vl: 0 }
    live.set(el, s)
    el.classList.add('is-tilt')
  } else if (s.stale) {
    s.rect = el.getBoundingClientRect()
    s.stale = false
  }
  el.classList.add('is-hot')
  const r = s.rect
  const nx = Math.min(1, Math.max(-1, ((x - r.left) / r.width) * 2 - 1))
  const ny = Math.min(1, Math.max(-1, ((y - r.top) / r.height) * 2 - 1))
  // the side under the pointer is pressed away from the viewer
  s.tx = -ny * s.max * lean
  s.ty = nx * s.max * lean
  s.tl = 1
  kick()
}

/** Let it spring back to flat. */
export function tiltRelease(el: HTMLElement) {
  const s = live.get(el)
  if (!s) return
  el.classList.remove('is-hot')
  s.tx = s.ty = s.tl = 0
  kick()
}

/** Forget an element at once (it is about to leave the page). */
export function tiltDrop(el: HTMLElement) {
  const s = live.get(el)
  if (!s) return
  clear(el, s)
  live.delete(el)
}

/** A point that eases after its target and asks for frames only while it is still on the way. */
export function follow(apply: (x: number, y: number) => void, tau = 0.16) {
  let x = 0
  let y = 0
  let tx = 0
  let ty = 0
  let id = 0
  let t0 = 0
  const step = (now: number) => {
    const k = 1 - Math.exp(-Math.min(0.05, Math.max(0.001, (now - t0) / 1000)) / tau)
    t0 = now
    x += (tx - x) * k
    y += (ty - y) * k
    if (Math.abs(tx - x) + Math.abs(ty - y) < 0.05) {
      x = tx
      y = ty
      id = 0
    } else id = requestAnimationFrame(step)
    apply(x, y)
  }
  return {
    to(nx: number, ny: number) {
      tx = nx
      ty = ny
      if (!id) {
        t0 = performance.now() - 8
        id = requestAnimationFrame(step)
      }
    },
    stop() {
      cancelAnimationFrame(id)
      id = 0
    },
  }
}

type CardParts = TiltParts & { poster: HTMLElement | null }
const known = new WeakMap<HTMLElement, CardParts>()

function partsOf(card: HTMLElement): CardParts {
  let p = known.get(card)
  if (p && (!p.glare || p.glare.isConnected)) return p
  const poster = card.querySelector<HTMLElement>('.card-poster')
  const link = card.querySelector<HTMLElement>('.card-link')
  const span = (cls: string, into: HTMLElement | null) => {
    if (!into) return null
    const e = document.createElement('span')
    e.className = cls
    e.setAttribute('aria-hidden', 'true')
    into.appendChild(e)
    return e
  }
  const wide = (poster?.offsetWidth ?? 0) > 250
  p = {
    poster,
    max: wide ? 7.5 : 11,
    grow: wide ? 0.05 : 0.08,
    glare: span('tilt-glare', poster),
    shadow: span('tilt-shadow', link),
    img: poster?.querySelector<HTMLElement>('img') ?? null,
  }
  known.set(card, p)
  return p
}

/**
 * How far a card may lean with the pointer at (x, y): all the way out on the picture, not at all on and right next
 * to one of its buttons, so a button holds still while the mouse travels to it and presses it.
 */
function steady(card: HTMLElement, x: number, y: number): number {
  const ramp = Math.min(64, Math.max(28, card.offsetWidth * 0.16))
  let k = 1
  for (const b of card.querySelectorAll<HTMLElement>('button, a:not(.card-link)')) {
    const r = b.getBoundingClientRect()
    if (!r.width) continue
    const d = Math.hypot(x - (r.left + r.width / 2), y - (r.top + r.height / 2))
    k = Math.min(k, (d - r.width / 2 - 10) / ramp)
  }
  // at the same angle a banner swings its corners much further than a poster, so it leans less
  return Math.max(0, k) * (card.offsetWidth > 520 ? 0.45 : 1)
}

/**
 * Ref callback for a container of shelves: every card inside leans towards the mouse, shines where the pointer is
 * and lends the page its colour. One listener for all cards; touch, coarse pointers and reduced motion are left alone.
 */
export function cardTilt(root: HTMLElement | null) {
  if (!root) return
  let cur: HTMLElement | null = null
  let timer = 0
  const leave = () => {
    window.clearTimeout(timer)
    if (!cur) return
    tiltRelease(cur)
    cur = null
    setAmbient('card', null)
  }
  const move = (e: PointerEvent) => {
    if (e.pointerType !== 'mouse' || !canTilt()) return leave()
    const card = (e.target as Element | null)?.closest?.<HTMLElement>('.row-track .card:not(.card-skel)') ?? null
    if (card !== cur) {
      leave()
      cur = card
      if (card) {
        const p = partsOf(card)
        if (p.shadow && p.poster) p.shadow.style.height = `${p.poster.offsetHeight}px`
        timer = window.setTimeout(() => {
          const src = (p.img as HTMLImageElement | null)?.currentSrc
          if (!src) return
          void imageColor(src).then((c) => {
            if (!c || cur !== card) return
            card.style.setProperty('--tint', c)
            setAmbient('card', c)
          })
        }, 140)
      }
    }
    if (card) tiltMove(card, e.clientX, e.clientY, partsOf(card), steady(card, e.clientX, e.clientY))
  }
  const scrolled = () => {
    for (const s of live.values()) s.stale = true
  }
  root.addEventListener('pointermove', move, { passive: true })
  root.addEventListener('pointerleave', leave)
  window.addEventListener('scroll', scrolled, { capture: true, passive: true })
  return () => {
    leave()
    root.removeEventListener('pointermove', move)
    root.removeEventListener('pointerleave', leave)
    window.removeEventListener('scroll', scrolled, { capture: true })
  }
}
