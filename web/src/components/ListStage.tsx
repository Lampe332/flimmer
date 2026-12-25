import type { ReactNode } from 'react'
import { useI18n } from '../i18n'
import Icon, { type IconName } from './Icon'
import type { Kind } from './ListKit'

/** The pieces only the watchlist and the history have (lists.css): the pill filter and the big empty panel. */

/** All / Movies / TV shows as one pill group with counts. */
export function KindPills({ value, counts, onChange }: { value: Kind; counts: Record<Kind, number>; onChange: (k: Kind) => void }) {
  const { t } = useI18n()
  const opts: [Kind, string][] = [
    ['all', t('search.all')],
    ['movie', t('nav.movies')],
    ['tv', t('nav.tv')],
  ]
  return (
    <div className="lx-seg" role="group" aria-label={t('list.filter')}>
      {opts.map(([k, label]) => (
        <button
          key={k}
          type="button"
          className="lx-seg-btn"
          aria-pressed={value === k}
          disabled={k !== 'all' && counts[k] === 0}
          onClick={() => onChange(k)}
        >
          {label}
          <span className="lx-seg-n">{counts[k]}</span>
        </button>
      ))}
    </div>
  )
}

type EmptyProps = {
  icon: IconName
  title: string
  text: string
  /** backdrop behind the whole panel */
  bg: string | null
  /** two or three covers fanned out on the right (posters, or backdrops with `wide`) */
  art: string[]
  wide?: boolean
  children: ReactNode
}

/** Big empty-page panel: invitation on the left, a fan of covers from what is trending on the right. */
export function StageEmpty({ icon, title, text, bg, art, wide, children }: EmptyProps) {
  return (
    <section className={`lx-empty${wide ? ' is-wide' : ''}`}>
      {bg && (
        <div className="lx-empty-bg" aria-hidden="true">
          <img src={bg} alt="" decoding="async" />
        </div>
      )}
      <div className="lx-empty-text">
        <span className="lx-empty-icon" aria-hidden="true">
          <Icon name={icon} size={26} />
        </span>
        <h1 className="lx-empty-title">{title}</h1>
        <p className="lx-empty-sub">{text}</p>
        <div className="lx-actions">{children}</div>
      </div>
      {art.length > 0 && (
        <div className="lx-fan" aria-hidden="true">
          {art.slice(0, 3).map((src, i) => (
            <img key={src} src={src} className={`lx-fan-img lx-fan-${i}`} alt="" decoding="async" />
          ))}
        </div>
      )}
    </section>
  )
}
