import type { ReactNode } from 'react'
import { Link } from 'react-router'
import { useI18n, type Key } from '../i18n'
import { useSeen } from '../lib/seen'
import type { Item } from '../lib/api'
import Icon, { type IconName } from './Icon'
import { Mark } from './Logo'

const WAYS: { to: string; label: Key; icon: IconName }[] = [
  { to: '/filme', label: 'nav.movies', icon: 'film' },
  { to: '/serien', label: 'nav.tv', icon: 'tv' },
  { to: '/merkliste', label: 'nav.watchlist', icon: 'bookmark' },
  { to: '/verlauf', label: 'nav.history', icon: 'clock' },
]

const small = (url: string) => url.replace('/t/p/w500/', '/t/p/w342/')

/**
 * The end of the home page: a wall of posters that runs back into the dark like a cinema foyer, the lamp in front
 * of it and the ways on from here. The wall stands still (one static transform), it is decoration only.
 * Its 33 posters are built only near the window, like the shelves: built at once they were most of the pictures a
 * back to the start page set up before its first frame. The wall is absolute, so the page keeps its height.
 */
export default function Finale({ items, children }: { items: Item[]; children?: ReactNode }) {
  const { t } = useI18n()
  const wall = items.filter((i) => i.poster).slice(0, 33)
  const [ref, near] = useSeen<HTMLElement>('1600px 0px')
  return (
    <footer className="finale" ref={ref}>
      {near && wall.length >= 22 && (
        <div className="finale-wall" aria-hidden="true">
          <div className="finale-floor">
            {wall.map((i) => (
              <img key={`${i.type}-${i.id}`} src={small(i.poster ?? '')} alt="" loading="lazy" decoding="async" width={342} height={513} />
            ))}
          </div>
        </div>
      )}
      <div className="finale-body">
        <Mark size={46} className="finale-mark" />
        <nav className="finale-ways" aria-label={t('nav.main')}>
          {WAYS.map((w) => (
            <Link key={w.to} to={w.to} className="finale-way">
              <Icon name={w.icon} size={16} />
              {t(w.label)}
            </Link>
          ))}
        </nav>
        {children}
      </div>
    </footer>
  )
}
