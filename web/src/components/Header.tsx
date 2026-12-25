import { useEffect, useLayoutEffect, useRef, useState, type MouseEvent, type PointerEvent } from 'react'
import { flushSync } from 'react-dom'
import { Link, NavLink, useLocation, useNavigate, useNavigationType } from 'react-router'
import { useI18n, type Key } from '../i18n'
import { useNewEpisodes } from '../lib/progress'
import { isActive, useTorrents } from '../lib/torrents'
import Icon, { type IconName } from './Icon'
import { useIsPhone, useIsTablet, useKeyboardFlag } from '../lib/platform'
import PhoneShell from '../phone/Shell'
import Logo, { Mark } from './Logo'
import SettingsMenu from './SettingsMenu'
import { HeaderVpn } from './Torrents'

const NAV: { to: string; label: Key; end: boolean; icon: IconName; tour?: string }[] = [
  { to: '/', label: 'nav.home', end: true, icon: 'home' },
  { to: '/filme', label: 'nav.movies', end: false, icon: 'film' },
  { to: '/serien', label: 'nav.tv', end: false, icon: 'tv' },
  { to: '/merkliste', label: 'nav.watchlist', end: false, icon: 'bookmark' },
  { to: '/verlauf', label: 'nav.history', end: false, icon: 'clock', tour: 'history' },
  { to: '/downloads', label: 'nav.downloads', end: false, icon: 'download', tour: 'downloads' },
]

/** A title page lights up the list it belongs to (aria-current stays on the exact page only). */
const DETAIL_OF: Record<string, string> = { '/filme': '/titel/movie/', '/serien': '/titel/tv/' }
const navClass = (base: string, to: string, pathname: string) => ({ isActive }: { isActive: boolean }) =>
  isActive || (DETAIL_OF[to] && pathname.startsWith(DETAIL_OF[to])) ? `${base} active` : base

/** Series with new episodes on the history entry, running downloads on the downloads entry. */
function Badge({ to, fresh, loading }: { to: string; fresh: number; loading: number }) {
  const { t } = useI18n()
  const count = to === '/verlauf' ? fresh : to === '/downloads' ? loading : 0
  if (count === 0) return null
  return (
    <>
      <span className={`nav-badge${to === '/downloads' ? ' is-live' : ''}`} aria-hidden="true">
        {count > 9 ? '9+' : count}
      </span>
      <span className="sr-only">{to === '/verlauf' ? t('nav.newBadge', { n: count }) : t('nav.loadingBadge', { n: count })}</span>
    </>
  )
}

/**
 * Phone tab bar: the tab lights up on touch-down and the page switches one frame later, before the finger lifts.
 * The click that follows is swallowed; a tap on the open tab scrolls back to the top.
 */
function useTabPress() {
  const navigate = useNavigate()
  const { pathname, search } = useLocation()
  const handled = useRef(false)
  useEffect(() => {
    for (const a of document.querySelectorAll<HTMLElement>('.tabbar-link[data-pending]')) delete a.dataset.pending
  }, [pathname, search])
  const onPointerDown = (e: PointerEvent<HTMLAnchorElement>) => {
    handled.current = false
    if (e.pointerType !== 'touch' || !e.isPrimary) return
    const a = e.currentTarget
    const to = a.getAttribute('href') ?? '/'
    handled.current = true
    if (to === pathname && !search) {
      window.scrollTo({ top: 0, behavior: 'smooth' })
      return
    }
    for (const other of document.querySelectorAll<HTMLElement>('.tabbar-link[data-pending]')) delete other.dataset.pending
    a.dataset.pending = '1'
    requestAnimationFrame(() => window.setTimeout(() => navigate(to)))
  }
  const onClick = (e: MouseEvent<HTMLAnchorElement>) => {
    if (!handled.current) return
    handled.current = false
    e.preventDefault()
  }
  return { onPointerDown, onClick }
}

/** True as soon as the page has left the top: the bar is solid before any content can slide under it. */
function useScrolled(): boolean {
  const [scrolled, setScrolled] = useState(false)
  useEffect(() => {
    const onScroll = () => setScrolled(window.scrollY > 2)
    onScroll()
    window.addEventListener('scroll', onScroll, { passive: true })
    return () => window.removeEventListener('scroll', onScroll)
  }, [])
  return scrolled
}

const motionOff = () =>
  document.documentElement.dataset.motion === 'reduce' || window.matchMedia('(prefers-reduced-motion: reduce)').matches

/**
 * The marker under the active tab slides to the new one. Transform only: it takes the new tab's size at once and
 * starts from the old position, squeezed to the old width (FLIP), so nothing but transform moves.
 */
function useNavMarker(pathname: string) {
  const navRef = useRef<HTMLElement>(null)
  const markRef = useRef<HTMLSpanElement>(null)
  const last = useRef<{ l: number; w: number } | null>(null)
  const how = useNavigationType()
  useLayoutEffect(() => {
    const nav = navRef.current
    const mark = markRef.current
    if (!nav || !mark) return
    const place = (slide: boolean) => {
      const a = nav.querySelector<HTMLElement>('.nav-link.active')
      if (!a || !a.offsetWidth) {
        mark.style.opacity = '0'
        last.current = null
        return
      }
      const l = a.offsetLeft
      const w = a.offsetWidth
      let p = last.current
      // a click mid-slide starts from where the marker is now, not from where it was heading
      if (p && mark.getAnimations().length) {
        const r = mark.getBoundingClientRect()
        const n = nav.getBoundingClientRect()
        p = { l: r.left - n.left - nav.clientLeft, w: r.width }
      }
      mark.style.width = `${w}px`
      mark.style.height = `${a.offsetHeight}px`
      mark.style.top = `${a.offsetTop}px`
      if (slide && p && (p.l !== l || p.w !== w) && !motionOff()) {
        mark.style.transition = 'none'
        mark.style.transform = `translateX(${p.l}px) scaleX(${(p.w / w).toFixed(4)})`
        void mark.offsetWidth
        mark.style.transition = ''
      } else if (!p) {
        mark.style.transition = 'none'
        mark.style.transform = `translateX(${l}px)`
        void mark.offsetWidth
        mark.style.transition = ''
      }
      mark.style.transform = `translateX(${l}px)`
      mark.style.opacity = '1'
      last.current = { l, w }
    }
    // Back/forward renders the new page in one go: reading the tab here forced a layout of all of it, which its
    // effects then dirtied again. In the frame (still before the first paint) the layout is done once.
    const frame = how === 'POP' ? requestAnimationFrame(() => place(true)) : (place(true), 0)
    const ro = new ResizeObserver(() => place(false))
    ro.observe(nav)
    return () => {
      cancelAnimationFrame(frame)
      ro.disconnect()
    }
  }, [pathname, how])
  return { navRef, markRef }
}

/**
 * Desktop tabs switch pages through a view transition (cross-fade, the header stays put). Without support, with
 * reduced motion or a modified click the normal link and the route's own fade-in take over.
 */
function useViewTransitionNav() {
  const navigate = useNavigate()
  const { pathname } = useLocation()
  return (e: MouseEvent<HTMLAnchorElement>, to: string) => {
    if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.defaultPrevented) return
    if (to === pathname || typeof document.startViewTransition !== 'function' || motionOff()) return
    e.preventDefault()
    const root = document.documentElement
    root.dataset.vt = '1'
    const vt = document.startViewTransition(() => flushSync(() => navigate(to)))
    void vt.finished.finally(() => {
      // the new page came in with the transition: its own entrance must not start once data-vt is gone
      document.querySelector<HTMLElement>('.route')?.setAttribute('data-entered', '')
      delete root.dataset.vt
    })
  }
}

export default function Header() {
  const navigate = useNavigate()
  const location = useLocation()
  const scrolled = useScrolled()
  const fresh = useNewEpisodes().data?.length ?? 0
  const loading = useTorrents().data?.torrents.filter(isActive).length ?? 0
  const { t } = useI18n()
  const tabPress = useTabPress()
  useKeyboardFlag()
  const { navRef, markRef } = useNavMarker(location.pathname)
  const vtNav = useViewTransitionNav()
  // Tablet: the tab bar is a rail on the left and carries the mark; the header drops the wordmark and the text links.
  const tablet = useIsTablet()
  const phone = useIsPhone()
  const onSearch = location.pathname === '/suche'
  const openSearch = () => {
    const field = document.querySelector<HTMLInputElement>('[data-search-field]')
    if (onSearch && field) {
      field.focus()
      field.select()
    } else navigate('/suche')
  }

  // The magnifier and "/" open the search page with the cursor in its field (the page focuses it when it opens).
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== '/' || e.ctrlKey || e.metaKey || e.altKey) return
      const t = e.target as HTMLElement | null
      if (t && (t.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT'].includes(t.tagName))) return
      e.preventDefault()
      openSearch()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  })

  if (phone) return <PhoneShell />
  return (
    <>
      <header className={`header${scrolled ? ' is-solid' : ''}`}>
        <div className="header-inner">
          <Logo />
          <nav className="nav" aria-label={t('nav.main')} ref={navRef}>
            <span className="nav-mark" ref={markRef} aria-hidden="true" />
            {NAV.map((n) => (
              <NavLink
                key={n.to}
                to={n.to}
                end={n.end}
                className={navClass('nav-link', n.to, location.pathname)}
                data-tour={n.tour}
                onClick={(e) => vtNav(e, n.to)}
              >
                <Icon name={n.icon} size={16} />
                <span className="nav-label">{t(n.label)}</span>
                <Badge to={n.to} fresh={fresh} loading={loading} />
              </NavLink>
            ))}
          </nav>
          <div className="header-tools">
            <Link
              to="/suche"
              className="header-icon header-search-btn"
              data-tour="search"
              aria-label={t('nav.search')}
              aria-keyshortcuts="/"
              title={t('nav.searchHint')}
              onClick={(e) => {
                if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return
                e.preventDefault()
                openSearch()
              }}
            >
              <Icon name="search" size={20} />
            </Link>
            <HeaderVpn />
            <SettingsMenu />
          </div>
        </div>
      </header>

      <nav className="tabbar" aria-label={t('nav.main')}>
        {tablet && (
          <Link to="/" className="tabbar-mark" aria-label={t('app.home')}>
            <Mark size={30} />
          </Link>
        )}
        {NAV.map((n) => (
          <NavLink
            key={n.to}
            to={n.to}
            end={n.end}
            className={navClass('tabbar-link', n.to, location.pathname)}
            data-tour={n.tour}
            {...tabPress}
          >
            <span className="tabbar-icon">
              <Icon name={n.icon} size={22} />
              <Badge to={n.to} fresh={fresh} loading={loading} />
            </span>
            <span>{t(n.label)}</span>
          </NavLink>
        ))}
      </nav>
    </>
  )
}
