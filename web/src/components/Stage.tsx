import { useState } from 'react'
import { useI18n } from '../i18n'
import type { Item } from '../lib/api'
import { formatRating, typeLabel } from '../lib/format'
import { phoneImage, useIsPhone } from '../lib/platform'
import Icon from './Icon'

/** A stage picture fills the window: a desktop takes the original, the 1280 px copy would be drawn blown up. */
const sharp = (url: string) => url.replace('/t/p/w1280/', '/t/p/original/')

export function StageImg({ src, className, eager }: { src: string; className?: string; eager?: boolean }) {
  const phone = useIsPhone()
  const [plain, setPlain] = useState(false)
  const url = phone ? (phoneImage(src, 'wide') ?? src) : plain ? src : sharp(src)
  return (
    <img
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
  const logo = item.logo_path
  if (!logo || broken) return <>{item.title}</>
  const set = logo.includes('/t/p/w500/')
    ? `${logo} 500w, ${logo.replace('/t/p/w500/', '/t/p/original/')} 1500w`
    : undefined
  // the name as text (headings and links read it), the logo is only its picture
  return (
    <>
      <span className="sr-only">{item.title}</span>
      <img
      className="stage-logo"
      src={logo}
      srcSet={set}
      sizes="(max-width: 760px) 70vw, 520px"
      alt=""
      decoding="async"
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
