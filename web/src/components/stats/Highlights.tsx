import type { ReactNode } from 'react'

export type Highlight = { key: string; label: string; value: ReactNode; note?: ReactNode; data?: Record<`data-${string}`, string | number> }

/** A strip of single facts about the period (top genre, biggest month, favourite weekday …); only the known ones show. */
export default function Highlights({ title, items }: { title: string; items: Highlight[] }) {
  if (items.length === 0) return null
  return (
    <section className="hs-highs" aria-label={title}>
      <p className="hs-label">{title}</p>
      <dl>
        {items.map((i) => (
          <div key={i.key} className="hs-high" data-testid={`hs-high-${i.key}`} {...i.data}>
            <dt>{i.label}</dt>
            <dd>{i.value}</dd>
            {i.note && <p>{i.note}</p>}
          </div>
        ))}
      </dl>
    </section>
  )
}
