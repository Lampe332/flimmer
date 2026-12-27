import { useEffect, useId, useLayoutEffect, useRef, useState, type FocusEvent, type KeyboardEvent, type ReactNode } from 'react'
import { useI18n } from '../../i18n'
import { IS_ANDROID_APP, useIsTablet } from '../../lib/platform'
import Icon from '../Icon'
import Sheet from '../Sheet'

type Props = {
  label: string
  /** The chosen value, shown instead of the label. */
  value?: string | null
  on?: boolean
  /** The server cannot answer this filter: the button stays readable and says why. */
  locked?: boolean
  size?: 'm' | 'l' | 'xl'
  /** Stands before the value. */
  icon?: ReactNode
  onOpen?: () => void
  children: (close: () => void) => ReactNode
}

/** A filter: a button and the small panel under it. Escape, a click outside or tabbing out close it.
 *  On a tablet and in the Android app the same choices stand in a sheet. */
export default function FilterButton({ label, value, on = false, locked = false, size = 'm', icon, onOpen, children }: Props) {
  const { t } = useI18n()
  const tablet = useIsTablet() || IS_ANDROID_APP
  const [open, setOpen] = useState(false)
  const box = useRef<HTMLDivElement>(null)
  const button = useRef<HTMLButtonElement>(null)
  const panel = useRef<HTMLDivElement>(null)
  const id = useId()

  const close = () => {
    setOpen(false)
    button.current?.focus({ preventScroll: true })
  }

  useLayoutEffect(() => {
    const el = panel.current
    if (!open || tablet || !el || !box.current) return
    // a button far right opens its panel to the left instead of out of the window
    const over = box.current.getBoundingClientRect().left + el.offsetWidth + 16 - document.documentElement.clientWidth
    el.style.setProperty('--sb-shift', `${over > 0 ? -over : 0}px`)
    const first = el.querySelector<HTMLElement>('[data-opt]:is([aria-pressed="true"], [data-state])') ?? el.querySelector<HTMLElement>('[data-opt]')
    first?.focus({ preventScroll: true })
  }, [open, tablet])

  useEffect(() => {
    if (!open || tablet) return
    const away = (e: PointerEvent) => {
      if (!box.current?.contains(e.target as Node)) setOpen(false)
    }
    document.addEventListener('pointerdown', away)
    return () => document.removeEventListener('pointerdown', away)
  }, [open, tablet])

  const onKey = (e: KeyboardEvent) => {
    if (e.key === 'Escape' && open) {
      e.preventDefault()
      e.stopPropagation()
      close()
      return
    }
    const step = { ArrowDown: 1, ArrowRight: 1, ArrowUp: -1, ArrowLeft: -1, Home: 0, End: 0 }[e.key]
    if (step === undefined || !panel.current || (e.target as HTMLElement).tagName === 'INPUT') return
    const opts = Array.from(panel.current.querySelectorAll<HTMLElement>('[data-opt]'))
    if (!opts.length) return
    e.preventDefault()
    const at = opts.indexOf(document.activeElement as HTMLElement)
    const to = e.key === 'Home' ? 0 : e.key === 'End' ? opts.length - 1 : (at + step + opts.length) % opts.length
    opts[to]?.focus()
  }
  const onBlur = (e: FocusEvent) => {
    if (open && !tablet && e.relatedTarget && !box.current?.contains(e.relatedTarget as Node)) setOpen(false)
  }

  return (
    <div className="sb-filter" ref={box} onKeyDown={onKey} onBlur={onBlur}>
      <button
        type="button"
        ref={button}
        className={`sb-btn${on ? ' is-on' : ''}`}
        aria-expanded={open}
        aria-controls={open ? id : undefined}
        aria-disabled={locked || undefined}
        aria-label={value ? `${label}: ${value}` : undefined}
        title={locked ? t('stoebern.locked') : undefined}
        onClick={() => {
          if (locked) return
          if (!open) onOpen?.()
          setOpen(!open)
        }}
      >
        {value && icon}
        <span>{value ?? label}</span>
        <Icon name="down" size={16} />
      </button>
      {tablet ? (
        <Sheet open={open} onClose={() => setOpen(false)} title={label} className="sb-sheet">
          <div className={`sb-panel is-${size}`} id={id} ref={panel} role="group" aria-label={label}>
            {children(close)}
          </div>
        </Sheet>
      ) : (
        open && (
          <div className={`sb-panel is-${size}`} id={id} ref={panel} role="group" aria-label={label}>
            {children(close)}
          </div>
        )
      )}
    </div>
  )
}

type ChoiceProps<T> = {
  options: { value: T; label: string }[]
  value: T
  onPick: (value: T) => void
}

/** One of several: the chosen one stands on the light surface. */
export function Choice<T extends string | number | null>({ options, value, onPick }: ChoiceProps<T>) {
  return (
    <div className="sb-choice">
      {options.map((o) => (
        <button key={String(o.value)} type="button" data-opt className="sb-opt" aria-pressed={o.value === value} onClick={() => onPick(o.value)}>
          {o.label}
        </button>
      ))}
    </div>
  )
}
