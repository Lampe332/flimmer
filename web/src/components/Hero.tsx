import { useEffect, useRef, useState } from 'react'
import { Link } from 'react-router'
import { useI18n } from '../i18n'
import { playStartPath, titlePath, type Item } from '../lib/api'
import { formatRating, typeLabel } from '../lib/format'
import { phoneImage } from '../lib/platform'
import Icon from './Icon'
import SaveButton from './SaveButton'

/** How long one slide stays; keep in step with the `fill` animation in styles.css. */
const DWELL = 8000

const prefersReducedMotion = () =>
  typeof window !== 'undefined' && window.matchMedia('(prefers-reduced-motion: reduce)').matches

export default function Hero({ items }: { items: Item[] }) {
  const slides = items.filter((i) => i.backdrop).slice(0, 6)
  const [index, setIndex] = useState(0)
  const [paused, setPaused] = useState(prefersReducedMotion)
  const [hold, setHold] = useState(false)
  const [inView, setInView] = useState(true)
  const [shown, setShown] = useState(() => typeof document === 'undefined' || document.visibilityState === 'visible')
  const [loaded, setLoaded] = useState<number[]>([])
  const ref = useRef<HTMLElement>(null)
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

  const current = slides[index]
  if (!current) return null
  const rating = formatRating(current.rating)

  return (
    <section
      ref={ref}
      className={`hero${live ? '' : ' is-still'}`}
      aria-roledescription={t('hero.carousel')}
      aria-label={t('hero.label')}
      onMouseEnter={() => setHold(true)}
      onMouseLeave={() => setHold(false)}
      onFocus={() => setHold(true)}
      onBlur={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setHold(false)
      }}
    >
      <div className="hero-stage" aria-hidden="true">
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
        <div className="hero-shade" />
        <div className="hero-grain" />
      </div>

      <div className="hero-body" key={`${current.type}-${current.id}`} aria-live={running ? 'off' : 'polite'}>
        <ul className="meta">
          <li className="meta-tag">{typeLabel(current.type)}</li>
          {current.year && <li>{current.year}</li>}
          {rating && (
            <li className="meta-rating">
              <Icon name="star" size={14} />
              {rating}
            </li>
          )}
        </ul>
        <h1 className="hero-title">
          <Link to={titlePath(current)}>{current.title}</Link>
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
                  {i === index && (
                    <span
                      className="hero-pick-fill"
                      style={{ animationPlayState: running ? 'running' : 'paused' }}
                    />
                  )}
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
      </div>
    </section>
  )
}
