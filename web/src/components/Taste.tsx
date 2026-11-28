import { useEffect, useId, useRef, useState } from 'react'
import { useI18n } from '../i18n'
import type { Item } from '../lib/api'
import { useLikes, useToggleLike } from '../lib/likes'
import Icon from './Icon'

const LATER = 'flimmer.taste.later'
const small = (url: string) => url.replace('/t/p/w500/', '/t/p/w342/')

/** "Not now" on the taste banner is remembered in this browser. */
export function useTasteLater() {
  const [later, setLater] = useState(() => {
    try {
      return localStorage.getItem(LATER) === '1'
    } catch {
      return false
    }
  })
  const set = (v: boolean) => {
    setLater(v)
    try {
      if (v) localStorage.setItem(LATER, '1')
      else localStorage.removeItem(LATER)
    } catch {
      // private window: the banner comes back on the next visit
    }
  }
  return [later, set] as const
}

type BannerProps = { posters: Item[]; onStart: () => void; onLater: () => void }

/** Shown until the first likes exist: a few liked titles are what fills the home page with personal shelves. */
export function TasteBanner({ posters, onStart, onLater }: BannerProps) {
  const { t } = useI18n()
  return (
    <section className="taste" aria-label={t('taste.title')}>
      <div className="taste-fan" aria-hidden="true">
        {posters.map((p) => (p.poster ? <img key={`${p.type}-${p.id}`} src={small(p.poster)} alt="" decoding="async" /> : null))}
      </div>
      <div className="taste-text">
        <h2>{t('taste.title')}</h2>
        <p>{t('taste.text')}</p>
      </div>
      <div className="taste-actions">
        <button type="button" className="btn btn-primary" data-taste-open onClick={onStart}>
          {t('taste.start')}
        </button>
        <button type="button" className="btn btn-glass" onClick={onLater}>
          {t('taste.later')}
        </button>
      </div>
    </section>
  )
}

function Pick({ item }: { item: Item }) {
  const { liked, toggle } = useToggleLike(item)
  return (
    <button
      type="button"
      className={`taste-pick${liked ? ' is-on' : ''}`}
      aria-pressed={liked}
      aria-label={item.title}
      title={item.title}
      onClick={toggle}
    >
      {item.poster && <img src={small(item.poster)} alt="" loading="lazy" decoding="async" />}
      <span className="taste-mark" aria-hidden="true">
        <Icon name="check" size={16} />
      </span>
    </button>
  )
}

type PickerProps = { open: boolean; onClose: () => void; items: Item[] }

/** The picker: a wall of posters, a tap likes a title (the same likes as on the title page). */
export function TastePicker({ open, onClose, items }: PickerProps) {
  const ref = useRef<HTMLDialogElement>(null)
  const heading = useId()
  const { t } = useI18n()
  const likes = useLikes()
  const n = likes.data?.length ?? 0

  useEffect(() => {
    const d = ref.current
    if (!d) return
    if (open && !d.open) d.showModal()
    if (!open && d.open) d.close()
  }, [open])

  return (
    <dialog
      ref={ref}
      className="taste-dialog"
      aria-labelledby={heading}
      onClose={onClose}
      onClick={(e) => {
        // the dialog itself is only hit outside its panel, on the shade
        if (e.target === e.currentTarget) onClose()
      }}
    >
      {open && (
        <div className="taste-panel">
          <header className="taste-head">
            <h2 id={heading}>{t('taste.pickTitle')}</h2>
            <p>{t('taste.pickText')}</p>
          </header>
          <div className="taste-grid">
            {items.map((item) => (
              <Pick key={`${item.type}-${item.id}`} item={item} />
            ))}
          </div>
          <footer className="taste-foot">
            <span className="taste-count" aria-live="polite">
              {n > 0 ? t('taste.count', { n }) : t('taste.none')}
            </span>
            <button type="button" className="btn btn-primary" onClick={onClose}>
              {t('taste.done')}
            </button>
          </footer>
        </div>
      )}
    </dialog>
  )
}
