import { useEffect, useRef, useState, type ReactNode } from 'react'
import { Link } from 'react-router'
import { useI18n } from '../i18n'
import { imageColor, setAmbient } from '../lib/ambient'
import { playStartPath, titlePath, type Item } from '../lib/api'
import Icon from './Icon'
import SaveButton from './SaveButton'
import { StageFacts, StageImg, StageTitle } from './Stage'

/** How long one slide stays. */
const DWELL = 8000
/** The line under the small picture grows in steps, four a second: a smooth one would keep the screen drawing. */
const STEP = 250

/** Small copy of a backdrop for the strip. */
const thumb = (url: string) => url.replace('/t/p/w1280/', '/t/p/w300/')

const prefersReducedMotion = () =>
  typeof window !== 'undefined' && window.matchMedia('(prefers-reduced-motion: reduce)').matches

/**
 * The day's trending titles across the whole window. The picture stands still between two slides: no zoom, no drift.
 * A strip of small pictures shows what comes next; a line under the one on show fills until the slide changes.
 */
export default function Hero({ items }: { items: Item[] }) {
  const slides = items.filter((i) => i.backdrop).slice(0, 6).map(item => ({
    key: `${item.type}-${item.id}`,
    title: item.title,
    heading: <StageTitle item={item} />,
    backdrop: item.backdrop,
    facts: <StageFacts item={item} rank={items.indexOf(item) + 1} />,
    overview: item.overview,
    details: titlePath(item),
    play: playStartPath(item),
    actions: <SaveButton item={item} variant="round" />,
  }))
  return <HeroCarousel slides={slides} />
}

export type HeroSlide = {
  key: string
  title: string
  heading?: ReactNode
  backdrop?: string | null
  fallback?: string[]
  facts: ReactNode
  overview?: string
  details: string
  /** Left out when there is nothing to play. */
  play?: string
  actions: ReactNode
}

/** Shared stage, controls and timing. Each catalogue supplies its own facts, links and actions. */
export function HeroCarousel({ slides: source, Artwork = StageImg }: { slides: HeroSlide[]; Artwork?: typeof StageImg }) {
  // Keep the strip, backdrop and ambient colour on the same image after a failed request.
  const [broken, setBroken] = useState<string[]>([])
  const slides = source.map(slide => slide.backdrop && broken.includes(slide.backdrop)
    ? { ...slide, backdrop: slide.fallback?.find(src => !broken.includes(src)) } : slide)
  const [step, setStep] = useState(0)
  const index = step % (slides.length || 1)
  const [paused, setPaused] = useState(prefersReducedMotion)
  const [hold, setHold] = useState(false)
  const [inView, setInView] = useState(true)
  const [shown, setShown] = useState(() => typeof document === 'undefined' || document.visibilityState === 'visible')
  const [trail, setTrail] = useState({ now: 0, from: 0 })
  const ref = useRef<HTMLElement>(null)
  const { t } = useI18n()

  // Off screen or in a hidden window the timer stops.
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

  // Three stage pictures exist at a time: the one on show, the one it fades from and the next one (preloaded).
  if (trail.now !== index) setTrail({ now: index, from: trail.now })
  const staged = slides.length ? [index, trail.from, (index + 1) % slides.length] : []

  const running = !paused && !hold && inView && shown

  // Pausing keeps the time already spent on the slide.
  const left = useRef(DWELL)
  const line = useRef<HTMLSpanElement>(null)
  useEffect(() => {
    left.current = DWELL
    if (line.current) line.current.style.transform = 'scaleX(0)'
  }, [index])
  const count = slides.length
  useEffect(() => {
    // the app's own "reduce motion" setting stops the carousel like the system one
    if (!running || count < 2 || document.documentElement.dataset.motion === 'reduce') return
    const start = performance.now()
    const rest = left.current
    const id = setTimeout(() => setStep((x) => (x + 1) % count), rest)
    const tick = setInterval(() => {
      const done = 1 - (rest - (performance.now() - start)) / DWELL
      if (line.current) line.current.style.transform = `scaleX(${Math.min(1, done).toFixed(3)})`
    }, STEP)
    return () => {
      clearTimeout(id)
      clearInterval(tick)
      left.current = Math.max(0, left.current - (performance.now() - start))
    }
  }, [running, index, count])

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

  const current = slides[index]
  if (!current) return null

  return (
    <section
      ref={ref}
      className="hero"
      aria-roledescription={t('hero.carousel')}
      aria-label={t('hero.label')}
      onErrorCapture={event => {
        if (!(event.target instanceof HTMLImageElement)) return
        const src = event.target.getAttribute('src')
        if (src && slides.some(slide => slide.backdrop === src && slide.fallback)) {
          setBroken(old => old.includes(src) ? old : [...old, src])
        }
      }}
      onFocus={() => setHold(true)}
      onBlur={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setHold(false)
      }}
    >
      <div className="hero-stage" aria-hidden="true">
        {slides.map((s, i) =>
          staged.includes(i) && s.backdrop ? (
            <Artwork
              key={s.key}
              src={s.backdrop}
              className={`hero-img${i === index ? ' is-active' : ''}`}
              eager={i === 0}
            />
          ) : null,
        )}
        <div className="hero-shade" />
      </div>

      {/* the slide waits while the mouse rests on its text, not while it is anywhere on the picture */}
      <div className="hero-hold" onMouseEnter={() => setHold(true)} onMouseLeave={() => setHold(false)}>
        <div className="hero-body" key={current.key} aria-live={running ? 'off' : 'polite'}>
          <h1 className="hero-title">
            <Link to={current.details}>
              {current.heading ?? current.title}
            </Link>
          </h1>
          {current.facts}
          {/* always there, even empty: every slide keeps the same height (no jump on change) */}
          <p className="hero-overview">{current.overview ?? ''}</p>
          <div className="actions stage-actions">
            {current.play && <Link to={current.play} className="btn btn-primary btn-lg" data-tour="play">
              <Icon name="play" size={20} />
              {t('common.play')}
            </Link>}
            <Link to={current.details} className="btn btn-glass btn-lg hero-details">
              <Icon name="info" size={18} />
              <span className="hero-details-label">{t('common.details')}</span>
            </Link>
            {current.actions}
          </div>
        </div>
      </div>

      {count > 1 && <div className="hero-dots">
        <ol>
          {slides.map((s, i) => (
            <li key={s.key}>
              <button
                type="button"
                className={`hero-dot${i === index ? ' is-active' : ''}`}
                onClick={() => setStep(i)}
                aria-current={i === index}
                aria-label={t('hero.show', { title: s.title })}
                title={s.title}
              >
                {s.backdrop && <img src={thumb(s.backdrop)} alt="" width={300} height={169} loading="lazy" decoding="async" draggable={false} />}
                {i === index && (
                  <span className="hero-line" aria-hidden="true">
                    <span ref={line} />
                  </span>
                )}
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
      </div>}
    </section>
  )
}

export function HeroSkeleton() {
  return (
    <section className="hero hero-skel" aria-hidden="true">
      <div className="hero-body">
        <div className="skel skel-title" />
        <div className="skel skel-line short" />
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
