import { useEffect, useLayoutEffect, useRef, useState, type MouseEvent, type PointerEvent } from 'react'
import { Link, useLocation, useNavigate } from 'react-router'
import Icon, { type IconName } from '../components/Icon'
import Logo from '../components/Logo'
import { SyncDot } from '../components/SyncBadge'
import { UpdateDot } from '../components/UpdateWindow'
import { useI18n, type Key } from '../i18n'
import { useConcealed } from '../lib/hentaiLock'
import { useHentaisPages, useHentaisTab } from '../lib/localTab'
import { useNewEpisodes } from '../lib/progress'
import { isActive, useTorrents } from '../lib/torrents'
import { ACTIONS_ID, usePageTitle } from './ui'

/**
 * What surrounds every phone page: the top bar, the tabs and the page transitions. Rendered by Header.tsx, so it
 * is gone in the player and during the setup. Styles in phone.css (`p-top`, `p-tabs`).
 */

type Tab = 'home' | 'discover' | 'list' | 'downloads' | 'hentais'
type TabItem = { id: Tab; root: string; label: Key | 'Hentais' | '???'; icon: IconName; tour?: string }
const TABS: TabItem[] = [
  { id: 'home', root: '/', label: 'nav.home', icon: 'home' },
  { id: 'discover', root: '/filme', label: 'handy.discover', icon: 'film' },
  { id: 'list', root: '/merkliste', label: 'handy.myList', icon: 'bookmark', tour: 'history' },
  { id: 'downloads', root: '/downloads', label: 'nav.downloads', icon: 'download', tour: 'downloads' },
]
/** Pages reached by a tab or a tab's own switch: no back arrow, changing between them only fades. */
const ROOTS: Record<string, Tab> = {
  '/': 'home',
  '/filme': 'discover',
  '/serien': 'discover',
  '/merkliste': 'list',
  '/listen': 'list',
  '/kalender': 'list',
  '/verlauf': 'list',
  '/verlauf/statistik': 'list',
  '/downloads': 'downloads',
  '/private': 'hentais',
  '/hentais': 'hentais',
  '/hentais/search': 'hentais',
  '/hentais/watchlist': 'hentais',
  '/hentais/favorites': 'hentais',
  '/hentais/likes': 'hentais',
  '/hentais/settings': 'hentais',
}
/** The tab a page belongs to; titles, search and settings are opened from any tab and belong to none. */
const tabOf = (path: string): Tab | null => ROOTS[path] ?? (path.startsWith('/listen/') ? 'list' : path.startsWith('/hentais/') ? 'hentais' : null)
/** Where the arrow leads when there is no page to go back to (opened from outside). */
const parentOf = (path: string) =>
  path.startsWith('/listen/') ? '/listen' : path.startsWith('/hentais/') ? '/hentais' : path.startsWith('/einstellungen/') || path === '/geschmack' || path === '/hilfe' ? '/einstellungen' : '/'

/** Each tab's last page and scroll position; module level, so the player (no shell) does not lose it. */
const memory = new Map<Tab, { url: string; y: number }>()
let shownPath = window.location.pathname
let shownIdx = 0
let lastTab: Tab = 'home'
let restoreY: number | null = null
const historyIdx = () => (window.history.state as { idx?: number } | null)?.idx ?? 0

// ---------------------------------------------------------------- page transitions

const motionOff = () =>
  document.documentElement.dataset.motion === 'reduce' || window.matchMedia('(prefers-reduced-motion: reduce)').matches

type Direction = 'forward' | 'back' | 'tab'
let committed: (() => void) | null = null
let running: ViewTransition | null = null

/** Runs a navigation inside a view transition: forward slides in, back slides out, tabs fade (phone.css). */
function transition(dir: Direction, navigate: () => void) {
  if (!canAnimate()) return navigate()
  const root = document.documentElement
  const before = shownPath
  root.dataset.vt = dir
  const vt = document.startViewTransition(async () => {
    navigate()
    // The router renders in a transition of its own: wait for the new page, not longer than a slow one may freeze this.
    if (window.location.pathname !== before)
      await new Promise<void>((done) => {
        committed = done
        window.setTimeout(done, 300)
      })
    committed = null
    if (shownPath === before) vt.skipTransition()
  })
  running = vt
  vt.ready.catch(() => undefined)
  void vt.finished.finally(() => {
    if (running !== vt) return
    running = null
    document.querySelector<HTMLElement>('.route')?.setAttribute('data-entered', '')
    delete root.dataset.vt
  })
}

const canAnimate = () => typeof document.startViewTransition === 'function' && !motionOff() && !document.hidden
/** Is a phone page on screen? Not in the player or on a wide window: then every event passes untouched. */
let mounted = false
/** The event sent again from inside the transition, for the router. */
let replay = false
const replayed = (send: () => void) => () => {
  replay = true
  try {
    send()
  } finally {
    replay = false
  }
}

/** Links go through `transition` without having to know about it. */
function onLinkClick(e: globalThis.MouseEvent) {
  if (replay || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.defaultPrevented) return
  const target = e.target as Element | null
  const a = target?.closest?.('a')
  if (!a?.href || a.target || a.origin !== window.location.origin || a.closest('.p-tabs')) return
  const control = target?.closest('button, input, label')
  if (control && a.contains(control)) return
  if (a.pathname === shownPath || a.pathname.startsWith('/play/') || a.pathname.startsWith('/api/') || !canAnimate()) return
  e.preventDefault()
  e.stopPropagation()
  transition(
    ROOTS[a.pathname] && ROOTS[shownPath] ? 'tab' : 'forward',
    replayed(() => a.click()),
  )
}

// Back. On window, listeners run in the order they were added: this one has to be there before the router's.
window.addEventListener('popstate', (e) => {
  const path = window.location.pathname
  // a sheet's own entry, the player, the browser's own swipe animation
  if (!mounted || replay || path === shownPath || path.startsWith('/play/') || e.hasUAVisualTransition || !canAnimate()) return
  e.stopImmediatePropagation()
  transition(
    ROOTS[path] && ROOTS[shownPath] ? 'tab' : historyIdx() < shownIdx ? 'back' : 'forward',
    replayed(() => window.dispatchEvent(new PopStateEvent('popstate', { state: window.history.state }))),
  )
})

function usePageTransitions() {
  useEffect(() => {
    mounted = true
    document.addEventListener('click', onLinkClick, true)
    return () => {
      mounted = false
      document.removeEventListener('click', onLinkClick, true)
      committed?.()
    }
  }, [])
}

// ---------------------------------------------------------------- the shell

/** After this long a scroll counts as the reader's again, not as the page restoring its position. */
const QUIET_MS = 300

export default function Shell() {
  const { pathname, search } = useLocation()
  const [solid, setSolid] = useState(false)
  const quiet = useRef(0)
  usePageTransitions()

  useLayoutEffect(() => {
    shownPath = pathname
    shownIdx = historyIdx()
    const own = tabOf(pathname)
    if (own) {
      lastTab = own
      memory.set(own, { url: pathname + search, y: restoreY ?? memory.get(own)?.y ?? 0 })
    } else if (pathname === '/suche') lastTab = 'discover'
    quiet.current = performance.now() + QUIET_MS
    delete document.documentElement.dataset.topHidden
    committed?.()
    if (restoreY === null) return
    // back on a tab: where it was left, as soon as the page is tall enough
    const y = restoreY
    restoreY = null
    let tries = 0
    let frame = 0
    const go = () => {
      window.scrollTo(0, y)
      if (Math.abs(window.scrollY - y) > 2 && tries++ < 60) frame = requestAnimationFrame(go)
    }
    const stop = () => cancelAnimationFrame(frame)
    go()
    window.addEventListener('touchstart', stop, { once: true, passive: true })
    return () => {
      stop()
      window.removeEventListener('touchstart', stop)
    }
  }, [pathname, search])

  // The bar leaves while reading down and is back with the first pull up.
  useEffect(() => {
    const root = document.documentElement
    let last = window.scrollY
    let from = last
    const onScroll = () => {
      const y = window.scrollY
      setSolid(y > 2)
      const own = tabOf(shownPath)
      const m = own && memory.get(own)
      if (m) m.y = y
      if (performance.now() < quiet.current) {
        last = from = y
        return
      }
      if (y > last !== last > from) from = last
      last = y
      if (y < 56 || from - y > 16) delete root.dataset.topHidden
      else if (y - from > 32) root.dataset.topHidden = ''
    }
    onScroll()
    window.addEventListener('scroll', onScroll, { passive: true })
    return () => {
      window.removeEventListener('scroll', onScroll)
      delete root.dataset.topHidden
    }
  }, [])

  return (
    <>
      {/* search and titles bring their own bar */}
      {pathname !== '/suche' && !pathname.startsWith('/titel/') && <PhoneTop pathname={pathname} solid={solid} />}
      <PhoneTabs pathname={pathname} />
    </>
  )
}

const TITLES: [prefix: string, key: Key][] = [
  ['/filme', 'handy.discover'],
  ['/serien', 'handy.discover'],
  ['/merkliste', 'handy.myList'],
  ['/listen', 'handy.myList'],
  ['/kalender', 'handy.myList'],
  ['/verlauf', 'handy.myList'],
  ['/downloads', 'nav.downloads'],
  ['/einstellungen', 'settings.title'],
  ['/geschmack', 'taste.adjust'],
  ['/hilfe', 'help.title'],
]

export function PhoneTop({ pathname, solid }: { pathname: string; solid: boolean }) {
  const { t } = useI18n()
  const navigate = useNavigate()
  const own = usePageTitle()
  const home = pathname === '/'
  const key = TITLES.find(([p]) => pathname.startsWith(p))?.[1]
  const concealed = useConcealed()
  const hub = tabOf(pathname) === 'hentais'
  const title = own ?? (hub ? (concealed ? '???' : 'Hentais') : key ? t(key) : '')
  return (
    <header className={`p-top${solid ? ' is-solid' : ''}${home ? ' is-over' : ''}`}>
      {!ROOTS[pathname] && (
        <button
          type="button"
          className="p-icon-btn"
          aria-label={t('m.back')}
          onClick={() => (historyIdx() > 0 ? navigate(-1) : transition('back', () => navigate(parentOf(pathname), { replace: true })))}
        >
          <Icon name="arrowLeft" size={24} />
        </button>
      )}
      {home ? <Logo /> : <span className="p-top-title">{title}</span>}
      <div className="p-top-tools">
        <span id={ACTIONS_ID} />
        {pathname !== '/hentais/search' && (
          <Link to={hub && !concealed ? '/hentais/search' : '/suche'} className="p-icon-btn" data-tour="search" aria-label={t('nav.search')}>
            <Icon name="search" size={24} />
          </Link>
        )}
        {!pathname.startsWith('/einstellungen') && (
          <Link to="/einstellungen" className="p-icon-btn" data-tour="settings" aria-label={t('settings.title')}>
            <Icon name="gear" size={24} />
            <UpdateDot />
            <SyncDot />
          </Link>
        )}
      </div>
    </header>
  )
}

/**
 * The tab lights up on touch-down and the page switches one frame later, before the finger lifts; the click that
 * follows is swallowed. A tab opens where it was left. A tap on the open tab: to the top, then to its first page,
 * on Discover to the search.
 */
export function PhoneTabs({ pathname }: { pathname: string }) {
  const { t } = useI18n()
  const navigate = useNavigate()
  const fresh = useNewEpisodes().data?.length ?? 0
  const loading = useTorrents().data?.torrents.filter(isActive).length ?? 0
  const pages = useHentaisPages()
  const on = useHentaisTab()
  const concealed = useConcealed()
  const tabs: TabItem[] =
    pages && on
      ? [...TABS, { id: 'hentais', root: concealed ? '/private' : '/hentais', label: concealed ? '???' : 'Hentais', icon: concealed ? 'shield' : 'layers' }]
      : TABS
  const [pressed, setPressed] = useState<Tab | null>(null)
  const handled = useRef(false)
  const own = tabOf(pathname)
  const current = own ?? (pathname === '/suche' ? 'discover' : lastTab)
  const lit = pressed ?? current
  useEffect(() => setPressed(null), [pathname])

  const open = (url: string, y: number) => {
    restoreY = y
    transition('tab', () => navigate(url))
  }
  /** The tab's answer to a tap; `false`: wait for the click (the search needs it to open the keyboard). */
  const press = (tab: TabItem, click: boolean) => {
    if (tab.id !== own) {
      const m = tab.id === 'hentais' && concealed ? undefined : memory.get(tab.id)
      setPressed(tab.id)
      requestAnimationFrame(() => window.setTimeout(() => open(m?.url ?? tab.root, m?.y ?? 0)))
    } else if (window.scrollY > 2) window.scrollTo({ top: 0, behavior: motionOff() ? 'auto' : 'smooth' })
    else if (tab.id === 'discover') {
      if (!click) return false
      transition('forward', () => navigate('/suche'))
    } else if (pathname !== tab.root) open(tab.root, 0)
    return true
  }

  return (
    <nav className="p-tabs" aria-label={t('nav.main')}>
      {tabs.map((tab) => {
        const n = tab.id === 'downloads' ? loading : tab.id === 'list' ? fresh : 0
        return (
          <Link
            key={tab.id}
            to={tab.root}
            className={`p-tab${lit === tab.id ? ' is-on' : ''}`}
            aria-current={current === tab.id ? 'page' : undefined}
            data-tour={tab.tour}
            draggable={false}
            onPointerDown={(e: PointerEvent) => {
              handled.current = e.pointerType !== 'mouse' && e.isPrimary && press(tab, false)
            }}
            onClick={(e: MouseEvent) => {
              if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return
              e.preventDefault()
              if (!handled.current) press(tab, true)
              handled.current = false
            }}
          >
            <span className="p-tab-icon">
              <Icon name={tab.icon} size={24} solid={lit === tab.id && (tab.id === 'home' || tab.id === 'list')} />
              {n > 0 && (
                <>
                  <span className="p-tab-badge" aria-hidden="true">
                    {n > 9 ? '9+' : n}
                  </span>
                  <span className="sr-only">{t(tab.id === 'list' ? 'nav.newBadge' : 'nav.loadingBadge', { n })}</span>
                </>
              )}
            </span>
            <span className="p-tab-label">{tab.label === 'Hentais' || tab.label === '???' ? tab.label : t(tab.label)}</span>
          </Link>
        )
      })}
    </nav>
  )
}
