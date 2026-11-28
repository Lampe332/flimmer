import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { Link } from 'react-router'
import { useI18n } from '../i18n'
import { imageColor, setAmbient } from '../lib/ambient'
import { playStartPath, titlePath, type Item } from '../lib/api'
import { formatRating, typeLabel } from '../lib/format'
import { phoneImage, useIsPhone } from '../lib/platform'
import { canTilt, follow } from '../lib/tilt'
import Icon from './Icon'
import SaveButton from './SaveButton'

/** How long one slide stays. */
const DWELL = 8000
/** The slow zoom: from scale(1 + ZOOM) down to 1 over ZOOM_TIME. */
const ZOOM = 0.06
const ZOOM_TIME = 9000
/**
 * Zoom and progress bar move in steps from a timer, not as CSS animations: a running animation makes the compositor
 * draw every display frame (240 a second on a 240 Hz screen, ~40 % of a core), ten steps a second cost ~8 %.
 * A zoom step is 0.43 px at the picture's edge.
 */
const TICK = 100
/** How far the stage drifts against the mouse, in px (styles: .hero-pan is that much larger than the stage). */
const PAN_X = 14
const PAN_Y = 8

/** /api/home may add a title logo (TMDB path) to the first trending entries. */
type HeroItem = Item & { logo_path?: string | null }
/** The logo comes through the same image host as the backdrop, in w500. */
function logoUrl(s: HeroItem): string | null {
  const p = s.logo_path
  if (!p) return null
  if (/^https?:/.test(p)) return p
  const base = s.backdrop?.includes('/t/p/') ? s.backdrop.split('/t/p/')[0] : 'https://image.tmdb.org'
  return `${base}/t/p/w500${p.startsWith('/') ? p : `/${p}`}`
}

const prefersReducedMotion = () =>
  typeof window !== 'undefined' && window.matchMedia('(prefers-reduced-motion: reduce)').matches

export default function Hero({ items }: { items: HeroItem[] }) {
  const slides = items.filter((i) => i.backdrop).slice(0, 6)
  const [badLogo, setBadLogo] = useState<string[]>([])
  const [index, setIndex] = useState(0)
  const [paused, setPaused] = useState(prefersReducedMotion)
  const [hold, setHold] = useState(false)
  const [inView, setInView] = useState(true)
  const [shown, setShown] = useState(() => typeof document === 'undefined' || document.visibilityState === 'visible')
  const [loaded, setLoaded] = useState<number[]>([])
  const ref = useRef<HTMLElement>(null)
  const pan = useRef<HTMLDivElement>(null)
  const drift = useRef<ReturnType<typeof follow> | null>(null)
  const fillRef = useRef<HTMLSpanElement>(null)
  const spent = useRef({ index: -1, zoom: 0, fill: 0 })
  const phone = useIsPhone()
  const { t } = useI18n()

  // Off screen or in a hidden window the timer and the slow zoom stop, so the idle page draws nothing.
  useEffect(() => {
    const el = ref.current
    const onVis = () => setShown(document.visibilityState === 'visible')
    document.addEventListener('visibilitychange', onVis)
    const io = el ? new IntersectionObserver((es) => setInView(es[es.length - 1]?.isIntersecting ?? true)) : null
    if (el && io) io.observe(el)
    return () => {
      document.removeEventListener('visibilitychange', onVis)
      io?.disconnect()
    }
  }, [slides.length > 0])

  // Only the active and the next stage picture load; a picture once loaded keeps its src so the fade never blanks.
  const want = slides.length ? [index, (index + 1) % slides.length] : []
  if (want.some((i) => !loaded.includes(i))) setLoaded([...new Set([...loaded, ...want])])

  const live = inView && shown
  const running = !paused && !hold && live

  // A timer, not the progress bar's animationend, moves the slides on: on phones the bar does not animate
  // (a running animation keeps the compositor drawing every frame). Pausing keeps the time already spent.
  const left = useRef(DWELL)
  useEffect(() => {
    left.current = DWELL
  }, [index])
  const count = slides.length
  useEffect(() => {
    // the app's own "reduce motion" setting stops the carousel like the system one (its bar does not run either)
    if (!running || count < 2 || document.documentElement.dataset.motion === 'reduce') return
    const start = performance.now()
    const id = setTimeout(() => setIndex((x) => (x + 1) % count), left.current)
    return () => {
      clearTimeout(id)
      left.current = Math.max(0, left.current - (performance.now() - start))
    }
  }, [running, index, count])

  // Zoom runs while the hero is on screen, the bar only while the carousel runs. Phones and reduced motion keep both
  // still (styles.css / mobile.css). A layout effect, so a new slide never shows one frame unzoomed or a full bar.
  useLayoutEffect(() => {
    const img = pan.current?.children[index] as HTMLElement | undefined
    const fill = fillRef.current
    if (!img || !live || phone || prefersReducedMotion() || document.documentElement.dataset.motion === 'reduce') return
    const s = spent.current
    if (s.index !== index) Object.assign(s, { index, zoom: 0, fill: 0 })
    const z0 = s.zoom
    const f0 = s.fill
    const t0 = performance.now()
    const draw = () => {
      const dt = performance.now() - t0
      s.zoom = z0 + dt
      if (running) s.fill = f0 + dt
      img.style.transform = `scale(${(1 + ZOOM * Math.max(0, 1 - s.zoom / ZOOM_TIME)).toFixed(5)})`
      if (fill) fill.style.transform = `scaleX(${Math.min(1, s.fill / DWELL).toFixed(4)})`
    }
    draw()
    const id = setInterval(draw, TICK)
    return () => {
      clearInterval(id)
      draw()
      img.style.transform = ''
      if (fill) fill.style.transform = ''
    }
  }, [index, live, running, phone])

  // The page's mood light takes the colour of the title on stage (lib/ambient).
  const backdrop = slides[index]?.backdrop ?? null
  useEffect(() => {
    if (!backdrop) return
    let on = true
    void imageColor(backdrop).then((c) => {
      if (on) setAmbient('hero', c)
    })
    return () => {
      on = false
    }
  }, [backdrop])
  useEffect(() => () => setAmbient('hero', null), [])

  // The stage drifts a few pixels against the mouse; frames are asked for only while it is still on the way.
  useEffect(() => {
    const f = follow((x, y) => {
      const el = pan.current
      if (el) el.style.transform = x || y ? `translate3d(${x.toFixed(2)}px, ${y.toFixed(2)}px, 0)` : ''
    })
    drift.current = f
    return () => {
      f.stop()
      drift.current = null
    }
  }, [])

  const current = slides[index]
  if (!current) return null
  const rating = formatRating(current.rating)
  const slideKey = `${current.type}-${current.id}`
  const logo = badLogo.includes(slideKey) ? null : logoUrl(current)
  const rank = items.indexOf(current) + 1

  return (
    <section
      ref={ref}
      className="hero"
      aria-roledescription={t('hero.carousel')}
      aria-label={t('hero.label')}
      onMouseEnter={() => setHold(true)}
      onMouseLeave={() => {
        setHold(false)
        drift.current?.to(0, 0)
      }}
      onPointerMove={(e) => {
        if (e.pointerType !== 'mouse' || !canTilt()) return
        const r = e.currentTarget.getBoundingClientRect()
        const nx = ((e.clientX - r.left) / r.width) * 2 - 1
        const ny = ((e.clientY - r.top) / r.height) * 2 - 1
        drift.current?.to(-nx * PAN_X, -ny * PAN_Y)
      }}
      onFocus={() => setHold(true)}
      onBlur={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setHold(false)
      }}
    >
      {/* the screen's light on the wall: a small, blurred copy of the picture behind the stage (styles: .hero-glow) */}
      {!phone && (
        <div className="hero-glow" aria-hidden="true">
          {slides.map((s, i) => (
            <img
              key={`${s.type}-${s.id}`}
              src={loaded.includes(i) ? s.backdrop?.replace('/t/p/w1280/', '/t/p/w300/') : undefined}
              alt=""
              className={i === index ? 'is-active' : undefined}
              decoding="async"
            />
          ))}
        </div>
      )}
      <div className="hero-stage" aria-hidden="true">
        <div className="hero-pan" ref={pan}>
          {slides.map((s, i) => (
            <img
              key={`${s.type}-${s.id}`}
              src={loaded.includes(i) ? phoneImage(s.backdrop, 'wide') : undefined}
              alt=""
              className={`hero-img${i === index ? ' is-active' : ''}`}
              fetchPriority={i === 0 ? 'high' : 'low'}
              decoding="async"
            />
          ))}
        </div>
        <div className="hero-shade" />
        <div className="hero-grain" />
      </div>

      <div className="hero-body" key={slideKey} aria-live={running ? 'off' : 'polite'}>
        <ul className="meta">
          {rank > 0 && rank <= 10 && <li className="meta-rank">{t('hero.rank', { n: rank })}</li>}
          <li className="meta-tag">{typeLabel(current.type)}</li>
          {current.year && <li>{current.year}</li>}
          {rating && (
            <li className="meta-rating">
              <Icon name="star" size={14} />
              {rating}
            </li>
          )}
        </ul>
        <h1 className={`hero-title${logo ? ' has-logo' : ''}`}>
          <Link to={titlePath(current)}>
            {logo ? (
              <img
                className="hero-logo"
                src={logo}
                alt={current.title}
                decoding="async"
                onError={() => setBadLogo((b) => [...b, slideKey])}
              />
            ) : (
              current.title
            )}
          </Link>
        </h1>
        {current.overview && <p className="hero-overview">{current.overview}</p>}
        <div className="actions">
          <Link to={playStartPath(current)} className="btn btn-primary btn-lg" data-tour="play">
            <Icon name="play" size={18} />
            {t('common.play')}
          </Link>
          <Link to={titlePath(current)} className="btn btn-glass btn-lg">
            <Icon name="info" size={18} />
            {t('common.details')}
          </Link>
          <SaveButton item={current} variant="round" />
        </div>
      </div>

      <div className="hero-strip">
        <ol className="hero-picks">
          {slides.map((s, i) => (
            <li key={`${s.type}-${s.id}`}>
              <button
                type="button"
                className={`hero-pick${i === index ? ' is-active' : ''}`}
                onClick={() => setIndex(i)}
                aria-current={i === index}
                aria-label={t('hero.show', { title: s.title })}
              >
                <span className="hero-pick-thumb">
                  <img src={s.backdrop?.replace('/t/p/w1280/', '/t/p/w300/')} alt="" loading="lazy" decoding="async" />
                </span>
                <span className="hero-pick-title">{s.title}</span>
                <span className="hero-pick-bar">
                  {i === index && <span className="hero-pick-fill" ref={fillRef} />}
                </span>
              </button>
            </li>
          ))}
        </ol>
        <button
          type="button"
          className="icon-btn hero-pause"
          onClick={() => setPaused((p) => !p)}
          aria-label={paused ? t('hero.autoStart') : t('hero.autoStop')}
        >
          <Icon name={paused ? 'play' : 'pause'} size={14} />
        </button>
      </div>
    </section>
  )
}

export function HeroSkeleton() {
  return (
    <section className="hero hero-skel" aria-hidden="true">
      <div className="hero-body">
        <div className="skel skel-line short" />
        <div className="skel skel-title" />
        <div className="skel skel-line" />
        <div className="skel skel-line" />
        <div className="hero-skel-actions">
          <div className="skel skel-btn" />
          <div className="skel skel-btn" />
        </div>
      </div>
    </section>
  )
}
