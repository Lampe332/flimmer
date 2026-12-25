import { useEffect, useRef, useState } from 'react'

/** Six large digit boxes over one real input: the numeric keyboard, paste and screen readers work as usual. */
export default function PinInput({ id, value, onChange, onFull, invalid, disabled, label }: { id: string; value: string; onChange: (pin: string) => void; onFull: (pin: string) => void; invalid?: boolean; disabled?: boolean; label: string }) {
  const input = useRef<HTMLInputElement>(null)
  const [focused, setFocused] = useState(false)
  useEffect(() => input.current?.focus(), [])
  return (
    <div className={`pin-boxes${focused ? ' is-focused' : ''}${invalid ? ' is-wrong' : ''}`}>
      <input
        ref={input}
        id={id}
        type="text"
        inputMode="numeric"
        pattern="[0-9]*"
        autoComplete="one-time-code"
        aria-label={label}
        aria-invalid={invalid}
        readOnly={disabled}
        value={value}
        onFocus={() => setFocused(true)}
        onBlur={() => setFocused(false)}
        onChange={(e) => {
          const pin = e.target.value.replace(/\D/g, '').slice(0, 6)
          onChange(pin)
          if (pin.length === 6 && pin !== value) onFull(pin)
        }}
        // The boxes show no caret: keep it at the end so typing and Backspace act on the last digit.
        onSelect={(e) => {
          const el = e.currentTarget
          if (el.selectionStart !== el.value.length) el.setSelectionRange(el.value.length, el.value.length)
        }}
      />
      {Array.from({ length: 6 }, (_, i) => (
        <span key={i} aria-hidden="true" className={i === Math.min(value.length, 5) ? 'is-next' : undefined}>
          {value[i] ?? ''}
        </span>
      ))}
    </div>
  )
}
