import { createContext, useContext, useRef } from 'react'
import { useI18n } from '../i18n'
import type { Item } from '../lib/api'
import { useDismissActions, useToggleDismiss } from '../lib/dismiss'
import Icon from './Icon'

/** Only with a mouse: on touch a card has no hover, the title page keeps its own "Kein Interesse" button. */
const FINE = typeof matchMedia === 'function' && matchMedia('(hover: hover) and (pointer: fine)').matches
const REDUCED = typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches

/** Set by a recommendation row ("For you", "Because you liked X"): only its cards offer "Kein Interesse". */
export const DismissRow = createContext(false)

/** Small round "Kein Interesse" next to the watched chip, shown on hover; the card fades out of the row. */
export default function DismissChip({ item }: { item: Item }) {
  const on = useContext(DismissRow)
  if (!FINE || !on) return null
  return <Chip item={item} />
}

function Chip({ item }: { item: Item }) {
  const ref = useRef<HTMLButtonElement>(null)
  const { t } = useI18n()
  const { dismiss } = useDismissActions()

  const go = () => {
    const card = ref.current?.closest<HTMLElement>('.card')
    if (!card || REDUCED) return dismiss(item)
    card.style.pointerEvents = 'none'
    card
      .animate(
        [
          { opacity: 1, transform: 'scale(1)' },
          { opacity: 0, transform: 'scale(0.94)' },
        ],
        { duration: 240, easing: 'cubic-bezier(0.25, 1, 0.5, 1)', fill: 'forwards' },
      )
      .finished.then(() => dismiss(item), () => dismiss(item))
  }

  return (
    <button
      ref={ref}
      type="button"
      className="dismiss-chip"
      aria-label={t('dismiss.addLabel', { title: item.title })}
      title={t('dismiss.hide')}
      data-preview-hold=""
      onClick={(e) => {
        e.preventDefault()
        e.stopPropagation()
        if (e.detail < 2) go()
      }}
    >
      <Icon name="eyeOff" size={15} stroke={2.1} />
    </button>
  )
}

/** Title page, every device: "Kein Interesse", pressed once dismissed (then "Wieder empfehlen"). */
export function DismissButton({ item }: { item: Item }) {
  const { dismissed, toggle } = useToggleDismiss(item)
  const { t } = useI18n()
  return (
    <button
      type="button"
      className={`btn-round dismiss-btn${dismissed ? ' is-dismissed' : ''}`}
      aria-pressed={dismissed}
      aria-label={t(dismissed ? 'dismiss.removeLabel' : 'dismiss.addLabel', { title: item.title })}
      title={t(dismissed ? 'dismiss.undo' : 'dismiss.hide')}
      onClick={toggle}
    >
      <Icon name="eyeOff" size={19} />
    </button>
  )
}

/** Under the title page's actions while the title is dismissed. */
export function DismissNote({ item }: { item: Item }) {
  const { dismissed } = useToggleDismiss(item)
  const { t } = useI18n()
  if (!dismissed) return null
  return (
    <p className="detail-local dt-local">
      <Icon name="eyeOff" size={14} stroke={2.2} />
      {t('dismiss.note')}
    </p>
  )
}
