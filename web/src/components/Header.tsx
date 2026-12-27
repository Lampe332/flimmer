import { useEffect, useLayoutEffect, useRef, useState, type MouseEvent, type PointerEvent } from 'react'
import { flushSync } from 'react-dom'
import { Link, NavLink, useLocation, useNavigate, useNavigationType } from 'react-router'
import { useI18n, type Key } from '../i18n'
import { useNewEpisodes } from '../lib/progress'
import { isActive, useTorrents } from '../lib/torrents'
import Icon, { type IconName } from './Icon'
import { PLAYER_KEYS } from '../lib/keys'
import { lockScreen, privateRoute, useScreenLock } from '../lib/hentaiLock'
import { useHentaisPages, useHentaisTab, useLocalPages } from '../lib/localTab'
import { useCoarse, useIsPhone, useIsTablet, useKeyboardFlag } from '../lib/platform'
import PhoneShell from '../phone/Shell'
import Logo, { Mark } from './Logo'
import { HeaderSearch } from './SearchParts'
import SettingsMenu from './SettingsMenu'
import { HeaderVpn } from './Torrents'
import { UpdateDot } from './UpdateWindow'

type Target = { to: string; label: Key | 'Local' | 'Hentais'; icon: IconName; on: string[]; tour?: string }
/** The head on a PC: every place with its icon and word. */
const HEAD: Target[] = [
  { to: '/', label: 'nav.home', icon: 'home', on: [] },
  { to: '/filme', label: 'nav.movies', icon: 'film', on: ['/titel/movie/'] },
  { to: '/serien', label: 'nav.tv', icon: 'tv', on: ['/titel/tv/'] },
  { to: '/merkliste', label: 'nav.watchlist', icon: 'bookmark', on: ['/listen'] },
  { to: '/verlauf', label: 'nav.history', icon: 'clock', on: [], tour: 'history' },
  { to: '/kalender', label: 'liste.tabCalendar', icon: 'calendar', on: [] },
  { to: '/downloads', label: 'nav.downloads', icon: 'download', on: [], tour: 'downloads' },
]
/** The rail on touch screens too wide for the tab bar. */
const RAIL: Target[] = [
  { to: '/', label: 'nav.home', icon: 'home', on: [] },
  { to: '/filme', label: 'shell.discover', icon: 'film', on: ['/serien', '/titel/'] },
  { to: '/merkliste', label: 'nav.watchlist', icon: 'bookmark', on: ['/listen'] },
  { to: '/verlauf', label: 'nav.history', icon: 'clock', on: ['/kalender'], tour: 'history' },
  { to: '/downloads', label: 'nav.downloads', icon: 'download', on: [], tour: 'downloads' },
]
const targetClass = (base: string, x: Target, pathname: string) => ({ isActive }: { isActive: boolean }) =>
  isActive || x.on.some((p) => pathname.startsWith(p)) ? `${base} active` : base

/** Series with new episodes on the history entry, running downloads on the downloads entry. */
function Badge({ to, fresh, loading }: { to: string; fresh: number; loading: number }) {
  const { t } = useI18n()
  const live = to === '/downloads'
  const count = to === '/verlauf' ? fresh : live ? loading : 0
  if (count === 0) return null
  return (
    <>
      <span className={`nav-badge${live ? ' is-live' : ''}`} aria-hidden="true">
        {count > 9 ? '9+' : count}
      </span>
      <span className="sr-only">{live ? t('nav.loadingBadge', { n: count }) : t('nav.newBadge', { n: count })}</span>
    </>
  )
}

/** `?` on every page: all shortcuts in one window. The player has its own overlay. */
function KeysHelp() {
  const { t } = useI18n()
  const { pathname } = useLocation()
  const box = useRef<HTMLDialogElement>(null)
  useEffect(() => {
    const show = () => box.current?.open || box.current?.showModal()
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== '?' || e.ctrlKey || e.metaKey || e.altKey || typing(e.target) || pathname.startsWith('/play/')) return
      e.preventDefault()
      if (box.current?.open) box.current.close()
      else show()
    }
    window.addEventListener('keydown', onKey)
    window.addEventListener('flimmer:keys', show)
    return () => {
      window.removeEventListener('keydown', onKey)
      window.removeEventListener('flimmer:keys', show)
    }
  }, [pathname])
  const app: { id: string; keys: string; what: string }[] = [
    { id: 'find', keys: t('shell.keyFindKeys'), what: t('shell.keyFind') },
    { id: 'pick', keys: '↑ / ↓', what: t('shell.keyPick') },
    { id: 'open', keys: 'Enter', what: t('shell.keyOpen') },
    { id: 'play', keys: t('shell.shiftEnter'), what: t('shell.keyPlay') },
    { id: 'close', keys: 'Esc', what: t('shell.hintClose') },
    { id: 'help', keys: '?', what: t('vp.keyHelp') },
  ]
  const player = PLAYER_KEYS.map((k) => ({ id: k.id, keys: k.keys.startsWith('vp.') ? t(k.keys as Key) : k.keys, what: t(k.what) }))
  return (
    // a click on the dimmed page closes it (the dialog itself has no padding, so only the backdrop is its own target)
    <dialog ref={box} className="keys" aria-labelledby="keys-title" onClick={(e) => e.target === e.currentTarget && e.currentTarget.close()}>
      <div className="keys-in">
        <div className="keys-head">
          <h2 id="keys-title">{t('shell.keys')}</h2>
          <button type="button" className="header-icon" aria-label={t('shell.hintClose')} onClick={() => box.current?.close()}>
            <Icon name="close" size={20} />
          </button>
        </div>
        <div className="keys-cols">
          {[
            { title: t('shell.keysApp'), rows: app },
            { title: t('shell.keysPlayer'), rows: player },
          ].map((g) => (
            <section key={g.title}>
              <h3>{g.title}</h3>
              <dl>
                {g.rows.map((r) => (
                  <div key={r.id}>
                    <dt>{r.what}</dt>
                    <dd>
                      <kbd>{r.keys}</kbd>
                    </dd>
                  </div>
                ))}
              </dl>
            </section>
          ))}
        </div>
      </div>
    </dialog>
  )
}

/** The key press belongs to a text field. */
const typing = (el: EventTarget | null) => {
  const x = el as HTMLElement | null
  return !!x && (x.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT'].includes(x.tagName))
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
export function useNavMarker(pathname: string) {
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
export function useViewTransitionNav() {
  const navigate = useNavigate()
  const { pathname } = useLocation()
  return (e: MouseEvent<HTMLAnchorElement>, to: string) => {
    if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.defaultPrevented) return
    // Do not capture the private view into a transition that outlives its lock.
    if (privateRoute(pathname) && !privateRoute(to)) return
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
  const { pathname } = useLocation()
  const scrolled = useScrolled()
  const fresh = useNewEpisodes().data?.length ?? 0
  const loading = useTorrents().data?.torrents.filter(isActive).length ?? 0
  const { t, lang } = useI18n()
  const localPages = useLocalPages()
  const hentaisPages = useHentaisPages()
  const hentaisTab = useHentaisTab()
  const lock = useScreenLock()
  const concealed = lock !== 'off' && lock !== 'unlocked'
  const extra: Target[] = [
    ...(localPages ? [{ to: '/local', label: 'Local', icon: 'folder', on: [] } as Target] : []),
    ...(hentaisPages && hentaisTab ? [{ to: concealed ? '/private' : '/hentais', label: 'Hentais', icon: concealed ? 'shield' : 'layers', on: ['/hentais'] } as Target] : []),
  ]
  const navLabel = (label: Target['label']) => (label === 'Hentais' ? (concealed ? '???' : label) : label === 'Local' ? label : t(label))
  const tabPress = useTabPress()
  useKeyboardFlag()
  const { navRef, markRef } = useNavMarker(pathname + (concealed ? '#concealed' : ''))
  const vtNav = useViewTransitionNav()
  const phone = useIsPhone()
  const tablet = useIsTablet()
  const coarse = useCoarse()
  // the field of the search page; elsewhere the search page opens and focuses it
  const searchPath = hentaisPages && !concealed && /^\/hentais(?:\/|$)/.test(pathname) ? '/hentais/search' : '/suche'
  const openSearch = () => {
    const field = [...document.querySelectorAll<HTMLInputElement>('[data-search-field]')].find((f) => f.offsetParent)
    if (field && (searchPath === '/suche' || pathname === searchPath)) {
      field.focus({ preventScroll: true })
      field.select()
    } else navigate(searchPath)
  }

  // "/" and Ctrl+K open the search from everywhere, except over a fullscreen film
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const slash = e.key === '/' && !e.ctrlKey && !e.metaKey && !e.altKey && !typing(e.target)
      const k = e.key.toLowerCase() === 'k' && (e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey
      if ((!slash && !k) || document.fullscreenElement) return
      e.preventDefault()
      openSearch()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  })

  if (phone) return <PhoneShell />

  const tools = (
    <div className="header-tools">
      {localPages && lock === 'unlocked' && privateRoute(pathname) && (
        <button type="button" className="header-icon" title={lang === 'de' ? 'Jetzt sperren' : 'Lock now'} aria-label={lang === 'de' ? 'Jetzt sperren' : 'Lock now'} onClick={lockScreen}>
          <Icon name="shield" size={20} />
        </button>
      )}
      {!coarse && searchPath === '/suche' && pathname !== '/suche' && <HeaderSearch />}
      <Link
        to={searchPath}
        className="header-icon header-search-btn"
        data-tour="search"
        aria-label={t('nav.search')}
        aria-keyshortcuts="/"
        title={coarse ? undefined : t('nav.searchHint')}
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
  )

  if (!coarse)
    return (
      <>
        <header className={`header${scrolled ? ' is-solid' : ''}`}>
          <div className="header-inner">
            <Logo />
            <nav className="nav" aria-label={t('nav.main')} ref={navRef}>
              <span className="nav-mark" ref={markRef} aria-hidden="true" />
              {HEAD.concat(extra).map((n) => (
                <NavLink
                  key={n.to}
                  to={n.to}
                  end={n.to === '/'}
                  className={targetClass('nav-link', n, pathname)}
                  data-tour={n.tour}
                  title={navLabel(n.label)}
                  onClick={(e) => vtNav(e, n.to)}
                >
                  <Icon name={n.icon} size={16} />
                  <span className="nav-label">{navLabel(n.label)}</span>
                  <Badge to={n.to} fresh={fresh} loading={loading} />
                </NavLink>
              ))}
            </nav>
            {tools}
          </div>
        </header>
        <KeysHelp />
      </>
    )

  const head = (
    <header className={`header${scrolled ? ' is-solid' : ''}`}>
      <div className="header-inner">
        <Logo />
        {tools}
      </div>
    </header>
  )

  // Touch screens too wide for the tab bar: a rail on the left. The tablet has room for search and settings in it and
  // needs no header; a phone turned sideways is too low for that and keeps the small one.
  return (
    <>
      {!tablet && head}
      <nav className="tabbar rail" aria-label={t('nav.main')}>
        {tablet && (
          <Link to="/" className="tabbar-mark" aria-label={t('app.home')}>
            <Mark size={30} />
          </Link>
        )}
        {RAIL.concat(extra).map((n) => (
          <NavLink key={n.to} to={n.to} end={n.to === '/'} className={targetClass('tabbar-link', n, pathname)} data-tour={n.tour} {...tabPress}>
            <span className="tabbar-icon">
              <Icon name={n.icon} size={24} />
              <Badge to={n.to} fresh={fresh} loading={loading} />
            </span>
            <span>{navLabel(n.label)}</span>
          </NavLink>
        ))}
        {tablet && (
          <div className="rail-end">
            <HeaderVpn />
            <NavLink to="/suche" className={({ isActive }) => `tabbar-link${isActive ? ' active' : ''}`} data-tour="search" {...tabPress}>
              <span className="tabbar-icon">
                <Icon name="search" size={24} />
              </span>
              <span>{t('nav.search')}</span>
            </NavLink>
            <NavLink to="/einstellungen" className={({ isActive }) => `tabbar-link${isActive ? ' active' : ''}`} data-tour="settings" {...tabPress}>
              <span className="tabbar-icon">
                <Icon name="gear" size={24} />
                <UpdateDot />
              </span>
              <span>{t('settings.title')}</span>
            </NavLink>
          </div>
        )}
      </nav>
    </>
  )
}
