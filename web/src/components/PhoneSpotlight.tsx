import { useEffect, useRef, useState } from 'react'
import { Link } from 'react-router'
import { localeOf, useI18n } from '../i18n'
import { imageColor, setAmbient } from '../lib/ambient'
import { titlePath, type Item } from '../lib/api'
import { formatRating, typeLabel } from '../lib/format'
import { useCardHandlers, WideImg } from './PosterCard'
import Icon from './Icon'

/** Today's titles at the top of the phone's home, in place of the hero. */
const COUNT = 8

/** The titles the spotlight shows; the home's Top 10 rows leave these out on phones. */
export const spotItems = (items: Item[] | undefined) => items?.filter((i) => i.backdrop).slice(0, COUNT)

function SpotCard({ item, rank }: { item: Item; rank: number }) {
  const { t } = useI18n()
  const rating = formatRating(item.rating)
  const on = useCardHandlers(item)
  return (
    <article className="spot-card" data-rank={rank} {...on}>
      <Link to={titlePath(item)} className="card-link spot-link">
        <div className="spot-pic">
          {item.backdrop && <WideImg src={item.backdrop} alt="" />}
          <span className="spot-rank" aria-hidden="true">
            {rank}
          </span>
        </div>
        <h3 className="spot-name">{item.title}</h3>
        <p className="spot-meta">
          <span>{typeLabel(item.type)}</span>
          {item.year && <span>{item.year}</span>}
          {rating && (
            <span className="spot-score" aria-label={t('card.rating', { r: rating })}>
              <Icon name="star" size={11} />
              {rating}
            </span>
          )}
        </p>
        {item.overview && <p className="spot-blurb">{item.overview}</p>}
      </Link>
    </article>
  )
}

/**
 * The phone's opener: a short page head with today's date, then the day's trending titles as landscape cards that
 * carry their names under the picture, never on it. The card that rests in view lends its colour to the mood light.
 */
export default function PhoneSpotlight({ items }: { items: Item[] | undefined }) {
  const { t, lang } = useI18n()
  const rail = useRef<HTMLDivElement>(null)
  const [now] = useState(() => new Date())
  const shown = spotItems(items)
  const day = new Intl.DateTimeFormat(localeOf(lang), { weekday: 'long', day: 'numeric', month: 'long' }).format(now)

  // the card most in view gives the mood light its colour; it changes only when a new card settles, no running work
  useEffect(() => {
    const el = rail.current
    if (!el || !shown?.length) return
    let live = true
    let current = -1
    const paint = (n: number) => {
      if (n === current) return
      current = n
      const src = shown[n]?.backdrop
      if (src) void imageColor(src).then((c) => live && current === n && setAmbient('hero', c))
    }
    paint(0)
    const io = new IntersectionObserver(
      (entries) => {
        for (const e of entries)
          if (e.isIntersecting) paint(Number((e.target as HTMLElement).dataset.rank) - 1)
      },
      { root: el, threshold: 0.6 },
    )
    el.querySelectorAll('.spot-card').forEach((c) => io.observe(c))
    return () => {
      live = false
      io.disconnect()
    }
  }, [shown?.length, shown?.[0]?.id]) // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => () => setAmbient('hero', null), [])

  if (shown && shown.length === 0) return null
  return (
    <section className="spot" aria-labelledby="spot-title">
      <header className="spot-head">
        <h1 id="spot-title" className="spot-title">
          {t('home.spotTitle')}
        </h1>
        <p className="spot-day">{day}</p>
      </header>
      <div className="spot-rail" ref={rail}>
        {shown
          ? shown.map((item, n) => <SpotCard key={`${item.type}-${item.id}`} item={item} rank={n + 1} />)
          : (
            <div className="spot-card spot-skel" aria-hidden="true">
              <div className="spot-pic skel" />
              <span className="skel" />
              <span className="skel" />
            </div>
          )}
      </div>
    </section>
  )
}
