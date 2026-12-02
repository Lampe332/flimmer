import { useState } from 'react'
import { Link } from 'react-router'
import { useI18n } from '../i18n'
import type { Item } from '../lib/api'

const LATER = 'flimmer.taste.later'
const small = (url: string) => url.replace('/t/p/w500/', '/t/p/w342/')
const key = (i: Item) => `${i.type}-${i.id}`

/** Where likes are picked: a page of its own with the whole catalogue (pages/Taste). */
export const TASTE_PATH = '/geschmack'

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

type BannerProps = { posters: Item[]; onLater: () => void }

/** Shown until the first likes exist: a few liked titles are what fills the home page with personal shelves. */
export function TasteBanner({ posters, onLater }: BannerProps) {
  const { t } = useI18n()
  return (
    <section className="taste" aria-label={t('taste.title')}>
      <div className="taste-fan" aria-hidden="true">
        {posters.map((p) => (p.poster ? <img key={key(p)} src={small(p.poster)} alt="" decoding="async" /> : null))}
      </div>
      <div className="taste-text">
        <h2>{t('taste.title')}</h2>
        <p>{t('taste.text')}</p>
      </div>
      <div className="taste-actions">
        <Link to={TASTE_PATH} className="btn btn-primary" data-taste-open>
          {t('taste.start')}
        </Link>
        <button type="button" className="btn btn-glass" onClick={onLater}>
          {t('taste.later')}
        </button>
      </div>
    </section>
  )
}
