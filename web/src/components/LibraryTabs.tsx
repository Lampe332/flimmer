import { NavLink } from 'react-router'
import { useI18n } from '../i18n'

const TABS = [
  { to: '/merkliste', key: 'liste.tabWatchlist' },
  { to: '/listen', key: 'liste.tabLists' },
  { to: '/kalender', key: 'liste.tabCalendar' },
  { to: '/verlauf', key: 'liste.tabHistory' },
  { to: '/verlauf/statistik', key: 'liste.tabStats' },
] as const

/** The pages of "My list", on top of each of them. */
export default function LibraryTabs() {
  const { t } = useI18n()
  return (
    <nav className="lib-tabs" aria-label={t('liste.title')}>
      {TABS.map((x) => (
        <NavLink key={x.to} to={x.to} end={x.to === '/verlauf'} replace className="lib-tab">
          {t(x.key)}
        </NavLink>
      ))}
    </nav>
  )
}
