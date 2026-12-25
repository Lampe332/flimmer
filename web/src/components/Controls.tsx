import { createContext, useContext, useId, type KeyboardEvent, type ReactNode } from 'react'
import { usePrefs } from '../lib/prefs'

/** The label of the row a search or an old link points at: it shows even while the rare settings are folded away. */
export const Reveal = createContext<string | null>(null)

/** Whether a rare setting shows: with "show all settings" on, or because the search points at it. */
export function useShown(expert: boolean | undefined, label: string): boolean {
  const all = usePrefs().advanced
  const want = useContext(Reveal)
  return !expert || all || want === label
}

/** On/off switch with its label and an optional hint. `expert`: a rare setting (see `useShown`). */
export function Toggle(p: { label: string; hint?: ReactNode; checked: boolean; onChange: (on: boolean) => void; disabled?: boolean; expert?: boolean }) {
  const id = useId()
  if (!useShown(p.expert, p.label)) return null
  return (
    <div
      className="pref-row pref-toggle"
      // A tap anywhere on the row switches; the button itself stays the control for keyboard and screen reader.
      onClick={(e) => {
        if (!p.disabled && !(e.target as HTMLElement).closest('button, a')) p.onChange(!p.checked)
      }}
    >
      <div className="pref-text">
        <span className="pref-label" id={`${id}-l`}>
          {p.label}
        </span>
        {p.hint && (
          <span className="field-hint" id={`${id}-h`}>
            {p.hint}
          </span>
        )}
      </div>
      <button
        type="button"
        role="switch"
        className="switch"
        aria-checked={p.checked}
        aria-labelledby={`${id}-l`}
        aria-describedby={p.hint ? `${id}-h` : undefined}
        disabled={p.disabled}
        onClick={() => p.onChange(!p.checked)}
      >
        <span className="switch-knob" aria-hidden="true" />
      </button>
    </div>
  )
}

/** A row with a label (and hint) on the left and any control on the right. `expert`: a rare setting (see `useShown`). */
export function PrefRow(p: { label: string; hint?: string; children: ReactNode; htmlFor?: string; expert?: boolean }) {
  if (!useShown(p.expert, p.label)) return null
  return (
    <div className="pref-row">
      <div className="pref-text">
        {p.htmlFor ? (
          <label className="pref-label" htmlFor={p.htmlFor}>
            {p.label}
          </label>
        ) : (
          <span className="pref-label">{p.label}</span>
        )}
        {p.hint && <span className="field-hint">{p.hint}</span>}
      </div>
      <div className="pref-control">{p.children}</div>
    </div>
  )
}

/** Radio group drawn as chips; arrows move the choice like native radios. */
export function Segmented<T extends string | number>(p: {
  label: string
  value: T
  /** `count`: a number shown as a small badge after the label (keeps tab labels short enough for one line). */
  options: { id: T; label: string; swatch?: string; count?: number }[]
  onChange: (v: T) => void
  /** Only the colour dots, the names stay for screen readers and the tooltip. */
  dots?: boolean
}) {
  const onKey = (e: KeyboardEvent<HTMLDivElement>) => {
    const keys = ['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End']
    if (!keys.includes(e.key)) return
    e.preventDefault()
    const at = p.options.findIndex((o) => o.id === p.value)
    const last = p.options.length - 1
    const back = e.key === 'ArrowLeft' || e.key === 'ArrowUp'
    const i = e.key === 'Home' ? 0 : e.key === 'End' ? last : (at + (back ? -1 : 1) + p.options.length) % p.options.length
    const next = p.options[i]
    if (!next) return
    p.onChange(next.id)
    const group = e.currentTarget
    requestAnimationFrame(() => group.querySelector<HTMLElement>('[aria-checked="true"]')?.focus())
  }
  return (
    <div className={`seg${p.dots ? ' is-dots' : ''}`} role="radiogroup" aria-label={p.label} onKeyDown={onKey}>
      {p.options.map((o) => (
        <button
          key={String(o.id)}
          type="button"
          role="radio"
          className="seg-item"
          aria-checked={o.id === p.value}
          tabIndex={o.id === p.value ? 0 : -1}
          title={p.dots ? o.label : undefined}
          onClick={() => p.onChange(o.id)}
        >
          {o.swatch && <span className="seg-swatch" style={{ background: o.swatch }} aria-hidden="true" />}
          {p.dots ? <span className="sr-only">{o.label}</span> : o.label}
          {o.count !== undefined && <span className="seg-count">{o.count}</span>}
        </button>
      ))}
    </div>
  )
}
