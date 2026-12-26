import { useI18n } from '../i18n'
import type { Item } from '../lib/api'
import { useWatchToggle } from '../lib/watchlist'
import Icon from './Icon'

type Props = { item: Item; variant?: 'button' | 'chip' | 'round' }

export default function SaveButton({ item, variant = 'button' }: Props) {
  const { saved, toggle } = useWatchToggle(item)
  return <SaveControl title={item.title} saved={saved} toggle={toggle} variant={variant} />
}

/** Shared control. The catalogue that owns the card supplies its own watchlist. */
export function SaveControl({ title, saved, toggle, variant = 'button' }: {
  title: string; saved: boolean; toggle: () => void; variant?: Props['variant']
}) {
  const { t } = useI18n()

  if (variant === 'button') {
    return (
      <button type="button" className={`btn btn-glass btn-lg${saved ? ' is-saved' : ''}`} aria-pressed={saved} onClick={(e) => e.detail < 2 && toggle()}>
        <span className="swap" data-on={saved}>
          <Icon name="plus" size={18} />
          <Icon name="check" size={18} />
        </span>
        {saved ? t('save.saved') : t('save.save')}
      </button>
    )
  }

  return (
    <button
      type="button"
      className={`${variant === 'chip' ? 'save-chip' : 'btn-round'}${saved ? ' is-saved' : ''}`}
      aria-pressed={saved}
      data-preview-hold={variant === 'chip' ? '' : undefined}
      aria-label={saved ? t('save.removeLabel', { title }) : t('save.addLabel', { title })}
      title={saved ? t('save.removeTitle') : t('save.save')}
      onClick={(e) => {
        e.preventDefault()
        e.stopPropagation()
        // the second click of a double click would race the first request: one press, one change
        if (e.detail < 2) toggle()
      }}
    >
      <span className="swap" data-on={saved}>
        <Icon name="plus" size={variant === 'chip' ? 16 : 20} />
        <Icon name="check" size={variant === 'chip' ? 16 : 20} />
      </span>
    </button>
  )
}
