import { useLayoutEffect, useRef, useState } from 'react'
import { useI18n } from '../i18n'
import type { Item } from '../lib/api'
import { formatRating, typeLabel } from '../lib/format'
import { phoneImage, useIsPhone } from '../lib/platform'
import Icon from './Icon'

/**
 * The TMDB copy a stage picture needs: the 1280 px copy up to about its own width on screen, the original only where
 * the picture is drawn wider (a 1920 px window and up), w780 for small boxes. `cover` crops a 16:9 backdrop, so a box
 * taller than 16:9 needs its height times 16/9 in width.
 */
function stageUrl(src: string, box: DOMRect): string {
  if (!src.includes('/t/p/w1280/')) return src
  const need = Math.max(box.width, (box.height * 16) / 9) * (window.devicePixelRatio || 1)
  if (need <= 0) return src.replace('/t/p/w1280/', '/t/p/original/')
  if (need <= 780 * 1.1) return src.replace('/t/p/w1280/', '/t/p/w780/')
  if (need <= 1280 * 1.1) return src
  return src.replace('/t/p/w1280/', '/t/p/original/')
}

const SIZES = ['/t/p/w780/', '/t/p/w1280/', '/t/p/original/']
const rank = (url: string) => SIZES.findIndex((s) => url.includes(s))

export function StageImg({ src, className, eager }: { src: string; className?: string; eager?: boolean }) {
  const phone = useIsPhone()
  const [plain, setPlain] = useState(false)
  const [picked, setPicked] = useState<string | null>(null)
  const ref = useRef<HTMLImageElement>(null)
  // measured before the first paint, so the browser only ever requests the chosen copy; a bigger window later
  // upgrades it, a smaller one keeps what is already loaded
  useLayoutEffect(() => {
    const el = ref.current
    if (phone || !el) return
    const pick = () => {
      const next = stageUrl(src, el.getBoundingClientRect())
      setPicked((cur) => (cur && rank(cur) >= rank(next) ? cur : next))
    }
    setPicked(stageUrl(src, el.getBoundingClientRect()))
    const ro = new ResizeObserver(pick)
    ro.observe(el)
    return () => ro.disconnect()
  }, [src, phone])
  const url = phone ? (phoneImage(src, 'wide') ?? src) : plain ? src : (picked ?? undefined)
  return (
    <img
      ref={ref}
      src={url}
      className={className}
      alt=""
      decoding="async"
      loading={eager ? 'eager' : 'lazy'}
      fetchPriority={eager ? 'high' : 'auto'}
      onError={() => setPlain(true)}
    />
  )
}

/** The title as its logo where the server has one, as text otherwise. */
export function StageTitle({ item }: { item: Item }) {
  const [broken, setBroken] = useState(false)
  const [ready, setReady] = useState(false)
  const logo = item.logo_path
  if (!logo || broken) return <>{item.title}</>
  const set = logo.includes('/t/p/w500/')
    ? `${logo} 500w, ${logo.replace('/t/p/w500/', '/t/p/original/')} 1500w`
    : undefined
  // the name as text (headings and links read it), the logo is only its picture. Until the logo has arrived the
  // name stands in for it, so a slow logo never leaves the stage without a title.
  return (
    <>
      {ready ? <span className="sr-only">{item.title}</span> : <span className="stage-name">{item.title}</span>}
      <img
        className={ready ? 'stage-logo' : 'stage-logo-wait'}
        src={logo}
        srcSet={set}
        sizes="(max-width: 760px) 70vw, 520px"
        alt=""
        decoding="async"
        ref={(el) => {
          if (el?.complete && el.naturalWidth > 0 && !ready) setReady(true)
        }}
        onLoad={() => setReady(true)}
        onError={() => setBroken(true)}
      />
    </>
  )
}

/** One calm line of facts under a stage title. */
export function StageFacts({ item, rank }: { item: Item; rank?: number }) {
  const { t } = useI18n()
  const rating = formatRating(item.rating)
  return (
    <ul className="hero-facts">
      {rank !== undefined && rank >= 1 && rank <= 10 && <li className="hero-rank">{t('hero.rank', { n: rank })}</li>}
      <li>{typeLabel(item.type)}</li>
      {item.year && <li>{item.year}</li>}
      {rating && (
        <li className="hero-rating">
          <Icon name="star" size={13} solid />
          {rating}
        </li>
      )}
    </ul>
  )
}
