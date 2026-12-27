import '../hub-classic.css'
import { useMemo, useRef, useLayoutEffect } from 'react'
import { Link, Navigate, useLocation, useParams } from 'react-router'
import { useI18n } from '../i18n'
import { IS_ANDROID_APP, useIsPhone } from '../lib/platform'
import { useTitle } from '../lib/title'
import { useDiscreet, useHentaisPages } from '../lib/localTab'
import { useNavMarker, useViewTransitionNav } from '../components/Header'
import HentaiHistory from '../components/HentaiHistory'
import LikedEpisodes from '../components/LikedEpisodes'
import HentaiLists from '../components/HentaiLists'
import Preferences from '../components/HentaiSettings'
import { collectionOf, useLibrary } from '../lib/localLibrary'
import { useHentaiPrefs } from '../lib/hentaiPrefs'
import Icon, { type IconName } from '../components/Icon'
import Local from './Local'
import HentaiHome from '../components/HentaiHome'
import HentaiDetails from '../components/HentaiDetails'
import HentaiSearch from '../components/HentaiSearch'
import '../hentai-hub.css'
import '../hentai-touch.css'

type Tab = 'home' | 'search' | 'local' | 'watchlist' | 'history' | 'favorites' | 'likes' | 'settings' | 'details'
/** What needs own files: Flimmer on Android has no folder for them. */
const ownFiles = (tab: Tab) => tab === 'local' || tab === 'history'
const allLinks: [Tab, string, string, IconName][] = [
  ['home', 'Home', 'Home', 'home'],
  ['search', 'Suche', 'Search', 'search'],
  ['watchlist', 'Merkliste', 'Watchlist', 'bookmark'],
  ['history', 'Verlauf', 'History', 'clock'],
  ['favorites', 'Favoriten', 'Favourites', 'star'],
  ['likes', 'Gelikte Folgen', 'Liked episodes', 'heart'],
  ['local', 'Lokal', 'Local', 'folder'],
  ['settings', 'Einstellungen', 'Settings', 'gear'],
]
const links = allLinks.filter(([tab]) => !IS_ANDROID_APP || !ownFiles(tab))
function Menu({ tab }: { tab: Tab }) {
  const de = useI18n().lang === 'de'
  const { privateMode } = useHentaiPrefs()
  const { pathname } = useLocation()
  const { navRef, markRef } = useNavMarker(pathname)
  const transition = useViewTransitionNav()
  const selected = useRef<HTMLAnchorElement>(null)
  const bar = useRef<HTMLDivElement>(null)
  const phone = useIsPhone()
  // PhoneShell already tracks scroll direction and safe-area insets on small screens.
  useLayoutEffect(() => {
    const rail = bar.current
    if (!rail || phone) return
    let last = 0
    let from = 0
    const scroll = () => {
      const y = window.scrollY
      if ((y > last) !== (last > from)) from = last
      last = y
      if (y < 68 || from - y > 16) rail.toggleAttribute('data-compact', false)
      else if (y - from > 32) rail.toggleAttribute('data-compact', true)
    }
    scroll()
    window.addEventListener('scroll', scroll, { passive: true })
    return () => {
      rail.removeAttribute('data-compact')
      window.removeEventListener('scroll', scroll)
    }
  }, [phone])
  useLayoutEffect(() => {
    const link = selected.current
    if (link?.parentElement) link.parentElement.scrollLeft = link.offsetLeft - (link.parentElement.clientWidth - link.offsetWidth) / 2
  }, [tab])
  return <div className="hh-nav" ref={bar}>
    <nav ref={navRef} className="nav hh-tabs" aria-label="Hentais">
      <span className="nav-mark" ref={markRef} aria-hidden="true" />
      {links.map(([id, german, english, icon]) => {
        const to = id === 'home' ? '/hentais' : '/hentais/' + id
        const label = de ? german : english
        return <Link key={id} to={to} aria-label={label} title={label} onClick={event => transition(event, to)}
          ref={tab === id ? selected : undefined} className={'nav-link' + (tab === id ? ' active' : '')}
          aria-current={tab === id ? 'page' : undefined}>
          <Icon name={icon} size={16} /><span>{label}</span>
        </Link>
      })}
    </nav>
    {privateMode && <Link to="/hentais/settings" className="hh-quiet" aria-label={de ? 'Privat' : 'Private'}><Icon name="eyeOff" size={16} /></Link>}
  </div>
}

export default function HentaiHub({ tab }: { tab: Tab }) {
  const { anilistId } = useParams()
  const { search } = useLocation()
  const on = useHentaisPages()
  const { data, isLoading, isError } = useLibrary(on && !IS_ANDROID_APP)
  const items = useMemo(() => data?.filter(i => collectionOf(i) === 'hentais') ?? [], [data])
  const de = useI18n().lang === 'de'
  const discreet = useDiscreet()
  useTitle(discreet ? undefined : 'Hentais')
  if (!on) return <Navigate to="/" replace />
  if (IS_ANDROID_APP && ownFiles(tab)) return <Navigate to="/hentais" replace />
  if (tab === 'home' && search) return <Navigate replace to={'/hentais/search' + search} />
  if (tab === 'details' && !/^[1-9]\d{0,8}$/.test(anilistId ?? '')) return <Navigate replace to="/hentais" />
  return <div className="hub-hentai" data-tab={tab}>
    <Menu tab={tab} />
    {isError && tab !== 'local' && <p role="alert" className="hh-error">{de ? 'Lokale Bibliothek nicht erreichbar.' : 'Local library unavailable.'}</p>}
    {tab === 'home' && <HentaiHome items={items} />}
    {tab === 'search' && <HentaiSearch items={items} />}
    {tab === 'local' && <Local collection="hentais" />}
    {(tab === 'favorites' || tab === 'watchlist') && !isLoading && <HentaiLists items={items} saved={tab === 'watchlist'} />}
    {tab === 'history' && <HentaiHistory items={items} />}
    {tab === 'likes' && !isLoading && <LikedEpisodes items={items} />}
    {tab === 'settings' && <Preferences />}
    {tab === 'details' && <HentaiDetails key={anilistId} items={items} id={Number(anilistId)} />}
  </div>
}
