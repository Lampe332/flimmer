import { useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { Link } from 'react-router'
import { useI18n } from '../../i18n'
import type { Details, Item } from '../../lib/api'
import { formatDate, formatRating, formatRuntime } from '../../lib/format'
import { titlePath } from '../../lib/api'
import Icon from '../Icon'

type Episode = { name: string; overview: string; air_date: string | null; runtime: number | null }

type Props = {
  d: Details
  /** Series only: which episode plays; `episode` is missing until the season is loaded. */
  ep?: { s: number; e: number; episode?: Episode }
  /** Buttons under the text. */
  actions: ReactNode
}

/** What plays, under the picture (PC and tablet): poster, title, facts, genres, plot and the buttons. */
export default function NowInfo({ d, ep, actions }: Props) {
  const { t } = useI18n()
  const date = ep ? ep.episode?.air_date : d.facts?.release_date
  const runtime = ep ? ep.episode?.runtime : d.runtime
  const rating = formatRating(d.rating)
  const text = ep?.episode?.overview || d.overview
  const directors = ep ? [] : (d.facts?.directors ?? [])
  return (
    <div className={`nowx${d.poster ? '' : ' no-poster'}`}>
      {d.poster && <img className="nowx-poster" src={d.poster} alt="" decoding="async" />}
      <div className="nowx-body">
        {ep && <p className="nowx-series">{d.title}</p>}
        <h2 className="nowx-title">
          {ep && <span className="nowx-no">{t('player.epShort', { s: ep.s, e: ep.e })}</span>}
          {ep ? ep.episode?.name || t('player.episodeN', { e: ep.e }) : d.title}
        </h2>
        {!ep && d.tagline && <p className="nowx-tagline">{d.tagline}</p>}
        <ul className="nowx-facts">
          {rating && (
            <li className="nowx-rating">
              <Icon name="star" size={18} />
              {rating}
            </li>
          )}
          {date ? <li>{formatDate(date)}</li> : !ep && d.year ? <li>{d.year}</li> : null}
          {runtime ? <li>{formatRuntime(runtime)}</li> : null}
          {d.certification && (
            <li className="nowx-age" title={t('extra.ageLabel')}>
              {/^\d+$/.test(d.certification) ? t('extra.age', { n: d.certification }) : d.certification}
            </li>
          )}
        </ul>
        {d.genres.length > 0 && (
          <ul className="nowx-genres">
            {d.genres.slice(0, 5).map((g) => (
              <li key={g.id}>{g.name}</li>
            ))}
          </ul>
        )}
        {text && <Plot key={text} text={text} />}
        {directors.length > 0 && (
          <p className="now-crew">
            <span>{t('detail.crewDirector')}</span> {directors.slice(0, 2).join(', ')}
          </p>
        )}
        <div className="now-actions">{actions}</div>
      </div>
    </div>
  )
}

/** Four lines of plot; the rest opens on "more", which only shows when something is cut off. */
function Plot({ text }: { text: string }) {
  const { t } = useI18n()
  const [open, setOpen] = useState(false)
  const [cut, setCut] = useState(false)
  const el = useRef<HTMLParagraphElement>(null)
  useLayoutEffect(() => {
    const p = el.current
    if (!p || open) return
    const measure = () => setCut(p.scrollHeight > p.clientHeight + 2)
    measure()
    const ro = new ResizeObserver(measure)
    ro.observe(p)
    return () => ro.disconnect()
  }, [open])
  return (
    <div className="nowx-plot">
      <p ref={el} className="now-overview" data-open={open}>
        {text}
      </p>
      {(cut || open) && (
        <button type="button" className="nowx-more" aria-expanded={open} onClick={() => setOpen(!open)}>
          {open ? t('detail.less') : t('detail.more')}
        </button>
      )}
    </div>
  )
}

/** Titles like this one as short rows: poster, name, year and rating. */
export function RelatedList({ items }: { items: Item[] }) {
  return (
    <ul className="now-rel">
      {items.map((i) => (
        <li key={`${i.type}-${i.id}`}>
          <Link to={titlePath(i)} className="now-rel-row">
            {i.poster ? <img src={i.poster} alt="" loading="lazy" decoding="async" /> : <span className="now-rel-ph" aria-hidden="true" />}
            <span className="now-rel-text">
              <span className="now-rel-name">{i.title}</span>
              <span className="now-rel-meta">
                {i.year}
                {formatRating(i.rating) && (
                  <span className="now-rating">
                    <Icon name="star" size={14} />
                    {formatRating(i.rating)}
                  </span>
                )}
              </span>
            </span>
          </Link>
        </li>
      ))}
    </ul>
  )
}
