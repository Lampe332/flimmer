import { useState, type ReactNode } from 'react'
import { useI18n } from '../i18n'
import Icon from './Icon'
import '../guide.css'

export interface GuideStep {
  title: string
  body: ReactNode
}

/** A few steps, one open at a time: done ones carry a check, any can be opened again with a click. */
export function Guide({ steps, at, onAt }: { steps: GuideStep[]; at: number; onAt: (i: number) => void }) {
  return (
    <ol className="gd">
      {steps.map((s, i) => (
        <li key={s.title} className={`gd-step${i === at ? ' is-now' : i < at ? ' is-done' : ''}`} aria-current={i === at ? 'step' : undefined}>
          <button type="button" className="gd-head" aria-expanded={i === at} onClick={() => onAt(i)}>
            <span className="gd-dot" aria-hidden="true">
              {i < at ? <Icon name="check" size={14} stroke={2.6} /> : i + 1}
            </span>
            {s.title}
          </button>
          {i === at && <div className="gd-body">{s.body}</div>}
        </li>
      ))}
    </ol>
  )
}

/** "Copy it, Flimmer notices": shown while the clipboard is watched. */
export function Waiting({ children }: { children: ReactNode }) {
  return (
    <p className="gd-wait" role="status">
      <span className="gd-pulse" aria-hidden="true" />
      {children}
    </p>
  )
}

/** A value to copy into a form on another website. */
export function CopyChip({ label, value }: { label: string; value: string }) {
  const { t } = useI18n()
  const [done, setDone] = useState(false)
  return (
    <button
      type="button"
      className="gd-chip"
      onClick={() =>
        void navigator.clipboard.writeText(value).then(
          () => {
            setDone(true)
            window.setTimeout(() => setDone(false), 1600)
          },
          () => undefined,
        )
      }
    >
      <span className="gd-chip-label">{label}</span>
      <span className="gd-chip-value">{value}</span>
      <span className="gd-chip-do">{t(done ? 'setup.copied' : 'setup.copy')}</span>
    </button>
  )
}
