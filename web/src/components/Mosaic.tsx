import type { ReactNode } from 'react'
import { Link } from 'react-router'
import { titlePath, type Item } from '../lib/api'
import { WideCard } from './PosterCard'

type Props = { title: string; items: Item[] | undefined; action?: ReactNode; flip?: boolean }

/**
 * One list as a wall in three sizes instead of a shelf: its first title large, a poster standing next to it and
 * two landscape cards stacked. `flip` mirrors the wall so two of them on a page do not look alike.
 */
export default function Mosaic({ title, items, action, flip }: Props) {
  const wide = (items ?? []).filter((i) => i.backdrop)
  const [lead, b, c] = wide
  if (!lead || !b || !c) return null
  const tall = (items ?? []).find((i) => i.poster && i !== lead && i !== b && i !== c)
  return (
    <section className={`mosaic${flip ? ' is-flip' : ''}${tall ? '' : ' no-tall'}`} aria-label={title}>
      <div className="row-head">
        <h2 className="row-title">{title}</h2>
        {action}
      </div>
      <div className="row-track mosaic-grid">
        <article className="card card-wide mosaic-lead">
          <Link to={titlePath(lead)} className="card-link">
            <div className="card-poster">
              <img src={lead.backdrop ?? ''} alt="" loading="lazy" decoding="async" width={1280} height={720} />
              <div className="mosaic-lead-text">
                <h3 className="card-title">{lead.title}</h3>
                {lead.overview && <p className="mosaic-overview">{lead.overview}</p>}
              </div>
            </div>
          </Link>
        </article>
        {tall && (
          <article className="card mosaic-tall">
            <Link to={titlePath(tall)} className="card-link" aria-label={tall.title}>
              <div className="card-poster">
                <img src={tall.poster ?? ''} alt="" loading="lazy" decoding="async" width={500} height={750} />
              </div>
            </Link>
          </article>
        )}
        <div className="mosaic-cell mosaic-b">
          <WideCard item={b} />
        </div>
        <div className="mosaic-cell mosaic-c">
          <WideCard item={c} />
        </div>
      </div>
    </section>
  )
}
