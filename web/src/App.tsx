import { checkLock, lockScreen, privateRoute, useScreenLock } from './lib/hentaiLock'
import { openHentaiLists } from './lib/hentaiPrefs'
import { shareHentais, useHentaisPages, useHentaisTab } from './lib/localTab'
import { createElement, lazy, Suspense, type ComponentType, type ReactNode, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { Navigate, Outlet, Route, Routes, useLocation, useNavigate, useNavigationType } from 'react-router'
import { CardPreviewHost } from './components/CardPreview'
import ErrorBoundary, { loadTry } from './components/ErrorBoundary'
import Footer from './components/Footer'
import { IS_ANDROID_APP, isPlayerPath, PHONE_MQ, useIsPhone, useIsTablet, usePhonePlayer } from './lib/platform'
import Header from './components/Header'
import { PageLoader } from './components/States'
import Toasts, { clearPrivateToast } from './components/Toasts'
import ConnectPrompt from './components/ConnectPrompt'
import ConnectRequest from './components/ConnectRequest'
import Handoff from './components/Handoff'
import ScrollThumb from './components/ScrollThumb'
import Tour, { startTour } from './components/Tour'
import UpdateWindow from './components/UpdateWindow'
import { useI18n } from './i18n'
import { START_PAGES, getPrefs, loadPrefs } from './lib/prefs'
import { registerShellWorker, useSession } from './lib/session'
import { useLiveUpdates } from './lib/live'
import { useAutoSync } from './lib/sync'
import { useSetup } from './lib/setup'
import Home from './pages/Home'
import Pair, { SetupOnPc, isAndroidBrowser, scannedCode } from './pages/Pair'

/**
 * A lazy page that renders straight away once `preload` has fetched it. A plain `lazy` still suspends on its first
 * render even when the chunk is cached, and React holds that fallback for about 300 ms.
 */
function page<P extends object>(load: () => Promise<{ default: ComponentType<P> }>) {
  let loaded: ComponentType<P> | undefined
  let pending: Promise<{ default: ComponentType<P> }> | undefined
  // the "try again" round in which the file failed; -1 while nothing failed
  let failedAt = -1
  const preload = () =>
    (pending ??= load().then(
      (m) => {
        loaded = m.default
        return m
      },
      (e: unknown) => {
        // A failed load (offline) is not kept, but the error must reach the error page first: a fresh lazy right
        // away would suspend again and leave the loader up for good. "Try again" gets a fresh one (next round).
        pending = undefined
        failedAt = loadTry()
        throw e
      },
    ))
  let Lazy = lazy(preload)
  const Page = (props: P) => {
    if (loaded) return createElement(loaded, props)
    if (failedAt >= 0 && failedAt !== loadTry()) {
      failedAt = -1
      Lazy = lazy(preload)
    }
    return createElement(Lazy, props)
  }
  return Object.assign(Page, { preload })
}

const Browse = page(() => import('./pages/Browse'))
const Search = page(() => import('./pages/Search'))
const Detail = page(() => import('./pages/Detail'))
const Player = page(() => import('./pages/Player'))
const Watchlist = page(() => import('./pages/Watchlist'))
// Phones get pages of their own; `Adaptive` picks by width, like the phone block of the stylesheets.
const PhoneHome = page(() => import('./phone/Home'))
// A phone that opens on the start page asks for it right away, next to the first calls to the server.
if (location.pathname === '/' && matchMedia(PHONE_MQ).matches) PhoneHome.preload().catch(() => undefined)
const PhoneBrowse = page(() => import('./phone/Browse'))
const PhoneDetail = page(() => import('./phone/Detail'))
const PhoneWatchlist = page(() => import('./phone/Watchlist'))
const PhoneLists = page(() => import('./phone/Lists'))
const PhoneCalendar = page(() => import('./phone/Calendar'))
const PhoneHistory = page(() => import('./phone/History'))
const PhoneStats = page(() => import('./phone/Stats'))
const PhoneDownloads = page(() => import('./phone/Downloads'))
const Lists = page(() => import('./pages/Lists'))
const Calendar = page(() => import('./pages/Calendar'))
const Taste = page(() => import('./pages/Taste'))
const History = page(() => import('./pages/History'))
const Stats = page(() => import('./pages/Stats'))
const NotFound = page(() => import('./pages/NotFound'))
const HentaiGate = page(() => import('./components/HentaiGate'))
const HentaiHub = page(() => import('./pages/HentaiHub'))

/** The Hentais pages exist only while their tab is switched on. Checked before the PIN gate. */
function HentaisOn() {
  return useHentaisTab() ? <Outlet /> : <Navigate replace to="/" />
}

const Local = page(() => import('./pages/Local'))
const Downloads = page(() => import('./pages/Downloads'))
const TorrentPlay = page(() => import('./pages/TorrentPlay'))
const Settings = page(() => import('./pages/Settings'))
const Help = page(() => import('./pages/Help'))
const Onboarding = page(() => import('./pages/Onboarding'))

/**
 * The pages behind the tab bar, fetched while the app is idle so the first tap does not wait for a chunk. It waits
 * for the first contentful paint: before that the main thread is "idle" only because the start page awaits its data.
 */
function usePrefetchPages() {
  useEffect(() => {
    let id = 0
    let done = false
    const load = () => {
      for (const p of [Browse, Watchlist, History, Downloads, Search, Detail, Settings]) void p.preload()
    }
    // The timeout makes sure it runs even when the browser never reports idle time (background tab, busy phone).
    const idle = () => {
      if (done) return
      done = true
      id = window.requestIdleCallback ? window.requestIdleCallback(load, { timeout: 3000 }) : window.setTimeout(load, 3000)
    }
    let observer: PerformanceObserver | undefined
    if (performance.getEntriesByName('first-contentful-paint').length > 0) idle()
    else {
      try {
        observer = new PerformanceObserver((list) => {
          if (list.getEntriesByName('first-contentful-paint').length > 0) idle()
        })
        observer.observe({ type: 'paint', buffered: true })
      } catch {
        idle()
      }
    }
    // A start that never paints content (hidden window) still gets the pages.
    const fallback = window.setTimeout(idle, 10000)
    return () => {
      observer?.disconnect()
      window.clearTimeout(fallback)
      if (id) (window.cancelIdleCallback ?? window.clearTimeout)(id)
    }
  }, [])
}

/**
 * The page a path belongs to. The settings areas are one page: switching between them keeps the rail and the frame
 * mounted, only the area's content changes (a key per path would remount and fade in the whole page).
 */
const routeKey = (path: string) => path.startsWith('/einstellungen') ? '/einstellungen'
  : path

/** Scroll position per history entry, so "back" lands where you left the page. */
const positions = new Map<string, number>()

function ScrollManager() {
  const { key, pathname } = useLocation()
  const nav = useNavigationType()
  const current = useRef(key)
  const lastPath = useRef(pathname)
  const veil = useRef<HTMLDivElement>(null)

  useEffect(() => {
    window.history.scrollRestoration = 'manual'
    // While the page scrolls, cards do not take hover: a card sliding under a resting mouse restyled and repainted
    // every frame, half the frames at 4x CPU missed 16.7 ms. An empty veil above the page takes the mouse instead of
    // pointer-events on <main>: that is inherited, so every start and stop restyled the whole page.
    const cover = veil.current
    let idle = 0
    const onScroll = () => {
      positions.set(current.current, window.scrollY)
      if (!idle) cover?.classList.add('is-on')
      else clearTimeout(idle)
      idle = window.setTimeout(() => {
        idle = 0
        cover?.classList.remove('is-on')
      }, 150)
    }
    window.addEventListener('scroll', onScroll, { passive: true })
    return () => {
      window.removeEventListener('scroll', onScroll)
      clearTimeout(idle)
      cover?.classList.remove('is-on')
    }
  }, [])

  useLayoutEffect(() => {
    current.current = key
    const samePage = routeKey(lastPath.current) === routeKey(pathname)
    lastPath.current = pathname
    // REPLACE (season tab, typing in the search) keeps the position; a new page starts at the top.
    if (nav === 'REPLACE') return
    if (nav === 'PUSH') {
      // another settings area: the page stays where it is, only an area scrolled out of view comes back to its top
      const layout = samePage ? document.querySelector<HTMLElement>('.prefs-layout') : null
      if (layout) {
        // the rail is sticky: scroll exactly to where it starts sticking, so it does not move by a pixel
        const rail = layout.querySelector<HTMLElement>('.prefs-rail')
        const stick = rail ? parseFloat(getComputedStyle(rail).top) || 0 : 0
        const top = Math.max(0, layout.getBoundingClientRect().top + window.scrollY - stick)
        if (window.scrollY > top) {
          window.scrollTo(0, top)
          // the rail may sit a little lower in the layout than the layout's own top: close that gap too
          const gap = rail ? rail.getBoundingClientRect().top - stick : 0
          if (gap > 0) window.scrollBy(0, gap)
        }
        return
      }
      window.scrollTo(0, 0)
      return
    }
    // Back/forward: the page may still be loading, so keep trying until it is tall enough (about 1 s).
    // The first try waits for the frame (still before the first paint): scrollTo right here forced a layout of the
    // whole page just built, the effects after it dirtied it again, and a back to the start page paid layout twice.
    const y = positions.get(key) ?? 0
    let tries = 0
    let frame = 0
    const go = () => {
      window.scrollTo(0, y)
      if (Math.abs(window.scrollY - y) > 2 && tries++ < 60) frame = requestAnimationFrame(go)
    }
    frame = requestAnimationFrame(go)
    return () => cancelAnimationFrame(frame)
  }, [key, nav, pathname])
  return <div className="scroll-veil" aria-hidden="true" ref={veil} />
}

/**
 * First start (no TMDB token, or setup not finished) and `/einrichtung` show the setup flow instead of the app.
 * A TMDB call that answers `needs_setup` (token removed by a reset) brings it back.
 */
/**
 * Android app: Back on the start page leaves the app, like the start tab of any Android app. The WebView only hands
 * Back to Android when its history is empty, so opening "/" (tab, logo) folds the history back to its first entry
 * and shows "/" there. A page left behind (Statistik, a detail page) is then no longer one Back away.
 */
function AndroidHomeRoot() {
  const { pathname } = useLocation()
  const nav = useNavigationType()
  const navigate = useNavigate()
  useEffect(() => {
    if (!IS_ANDROID_APP || pathname !== '/' || nav !== 'PUSH') return
    const idx = (window.history.state as { idx?: number } | null)?.idx ?? 0
    if (idx <= 0) return
    const onPop = () => {
      // the first entry opens fresh at the top, not where it was left
      positions.delete((window.history.state as { key?: string } | null)?.key ?? '')
      navigate('/', { replace: true })
    }
    window.addEventListener('popstate', onPop, { once: true })
    window.history.go(-idx)
    return () => window.removeEventListener('popstate', onPop)
  }, [pathname, nav, navigate])
  return null
}

function useSetupGate() {
  const setup = useSetup()
  const qc = useQueryClient()
  const navigate = useNavigate()
  const { pathname } = useLocation()
  const [prefsReady, setPrefsReady] = useState(false)
  const startApplied = useRef(false)

  useEffect(() => {
    void loadPrefs().then(() => setPrefsReady(true))
    const onNeeds = () => void qc.invalidateQueries({ queryKey: ['setup'] })
    window.addEventListener('flimmer:needs-setup', onNeeds)
    return () => window.removeEventListener('flimmer:needs-setup', onNeeds)
  }, [qc])

  const needed = !!setup.data && (setup.data.tmdb === 'missing' || !setup.data.onboarded)

  // Start page from the settings, once per app start, only when the app opened on "/".
  useEffect(() => {
    if (startApplied.current || !prefsReady || !setup.data || needed) return
    startApplied.current = true
    const target = START_PAGES.find((p) => p.id === getPrefs().start)?.path ?? '/'
    if (pathname === '/' && target !== '/') navigate(target, { replace: true })
  }, [prefsReady, setup.data, needed, pathname, navigate])

  const finish = async () => {
    await loadPrefs()
    await qc.invalidateQueries()
    navigate('/', { replace: true })
    if (!getPrefs().tourDone) window.setTimeout(startTour, 400)
  }
  return { setup, show: needed || pathname === '/einrichtung', finish }
}

/**
 * In front of everything: who is this page to the server? The desktop window has its session, a paired phone
 * its device token; anybody else gets the pairing page and nothing of the app.
 */
export default function App() {
  // Subscribing here re-renders the whole tree on a language switch.
  useI18n()
  const session = useSession()
  const qc = useQueryClient()
  const role = session.data?.role
  // A scanned QR code (`/pair#…`): taken out of the address at once, it is only good for this visit.
  const navigate = useNavigate()
  const [scan, setScan] = useState(scannedCode)
  useEffect(() => {
    if (window.location.pathname === '/pair') void navigate('/', { replace: true })
  }, [navigate])
  useEffect(() => {
    const onUnpaired = () => void qc.invalidateQueries({ queryKey: ['session'] })
    window.addEventListener('flimmer:unpaired', onUnpaired)
    return () => window.removeEventListener('flimmer:unpaired', onUnpaired)
  }, [qc])
  useEffect(() => {
    if (role === 'device') registerShellWorker()
  }, [role])
  useAutoSync(role === 'pc' && IS_ANDROID_APP)
  if (session.isPending) return <PageLoader />
  // No answer at all (server gone): the app's own error pages say so.
  if (!session.data) return <Shell device={false} />
  // A phone that already watches in the browser can still hand the code to the app.
  if (session.data.role === 'none' || (session.data.role === 'device' && scan && 'pin' in scan && isAndroidBrowser()))
    return <Pair session={session.data} scan={scan} onDone={() => setScan(null)} />
  return <Shell device={session.data.role === 'device'} />
}

/** The phone's own page on a phone, the shared page everywhere else. */
function Adaptive({ phone, wide }: { phone: ReactNode; wide: ReactNode }) {
  return useIsPhone() ? phone : wide
}

function Shell({ device }: { device: boolean }) {
  const { pathname } = useLocation()
  const { t } = useI18n()
  const gate = useSetupGate()
  const local = useHentaisPages()
  const hentais = useHentaisTab() && local
  const lock = useScreenLock()
  const qc = useQueryClient()
  // Only "on" is told at the start: another browser on this PC may never have had the switch.
  useEffect(() => {
    if (hentais) void shareHentais(true)
  }, [hentais])
  useEffect(() => openHentaiLists(hentais && (lock === 'off' || lock === 'unlocked')), [hentais, lock])
  useLayoutEffect(() => {
    if (local) void checkLock(true)
  }, [local])
  useLayoutEffect(() => {
    if (!privateRoute(pathname)) lockScreen()
  }, [pathname, lock])
  useLayoutEffect(() => {
    if (!local || (lock !== 'locked' && lock !== 'unavailable')) return
    clearPrivateToast()
    for (const key of ['hentai', 'hentai-account', 'local-library']) qc.removeQueries({ queryKey: [key] })
  }, [local, lock, qc])
  const immersive = isPlayerPath(pathname) && (!privateRoute(pathname) || lock === 'off' || lock === 'unlocked')
  // Phone player: no header, footer or tab bar, the video owns the screen (like Seanime Mobile).
  const bare = usePhonePlayer() && immersive
  // Tablet: the tab bar becomes a rail on the left (tablet.css).
  const tablet = useIsTablet()
  usePrefetchPages()
  useLiveUpdates(!device && !IS_ANDROID_APP)
  // Nothing drawn yet: the outline from index.html stays until the first real page.
  if (gate.setup.isPending) return null
  // The first-run setup needs the PC: token, VPN file and folders are set there.
  if (gate.show && gate.setup.data && device) return <SetupOnPc />
  if (gate.show && gate.setup.data)
    return (
      <Suspense fallback={<PageLoader />}>
        <Onboarding state={gate.setup.data} onFinish={() => void gate.finish()} />
        <ConnectPrompt />
        <ConnectRequest />
      </Suspense>
    )
  return (
    <div className={`app${immersive ? ' is-immersive' : ''}${bare ? ' is-bare' : ''}${pathname === '/suche' || pathname === '/hentais/search' ? ' is-search' : ''}${tablet ? ' is-tablet' : ''}`}>
      <a href="#main" className="skip-link">
        {t('app.skip')}
      </a>
      <ScrollManager />
      <AndroidHomeRoot />
      {!bare && <Header />}
      <main id="main" className="main">
        <ErrorBoundary key={routeKey(pathname)}>
          <Suspense fallback={<PageLoader />}>
            <div className="route" key={routeKey(pathname)}>
              <Routes>
            <Route path="/" element={<Adaptive phone={<PhoneHome />} wide={<Home />} />} />
            <Route path="/filme" element={<Adaptive phone={<PhoneBrowse type="movie" />} wide={<Browse type="movie" />} />} />
            <Route path="/serien" element={<Adaptive phone={<PhoneBrowse type="tv" />} wide={<Browse type="tv" />} />} />
            <Route path="/suche" element={<Search />} />
            <Route path="/titel/:type/:id" element={<Adaptive phone={<PhoneDetail />} wide={<Detail />} />} />
            <Route path="/listen" element={<Adaptive phone={<PhoneLists />} wide={<Lists />} />} />
            <Route path="/listen/:id" element={<Adaptive phone={<PhoneLists />} wide={<Lists />} />} />
            <Route path="/kalender" element={<Adaptive phone={<PhoneCalendar />} wide={<Calendar />} />} />
            <Route path="/play/torrent/:hash" element={<TorrentPlay />} />
            <Route path="/play/:type/:id" element={<Player />} />
            {!device && !IS_ANDROID_APP && (
              <Route element={<HentaiGate />}>
                <Route path="/local/:id?" element={<Local />} />
                <Route path="/local/title/:titleId" element={<Local />} />
              </Route>
            )}
            {!device && (
              <Route element={<HentaisOn />}>
              <Route element={<HentaiGate />}>
                <Route path="/private" element={<Navigate replace to="/hentais" />} />
                <Route path="/hentais" element={<HentaiHub tab="home" />} />
                <Route path="/hentais/search" element={<HentaiHub tab="search" />} />
                <Route path="/hentais/local" element={<HentaiHub tab="local" />} />
                <Route path="/hentais/watchlist" element={<HentaiHub tab="watchlist" />} />
                <Route path="/hentais/history" element={<HentaiHub tab="history" />} />
                <Route path="/hentais/favorites" element={<HentaiHub tab="favorites" />} />
                <Route path="/hentais/likes" element={<HentaiHub tab="likes" />} />
                <Route path="/hentais/settings" element={<HentaiHub tab="settings" />} />
                <Route path="/hentais/online/:anilistId" element={<HentaiHub tab="details" />} />
                <Route path="/hentais/:id" element={IS_ANDROID_APP ? <Navigate replace to="/hentais" /> : <Local collection="hentais" />} />
                <Route path="/hentais/title/:titleId" element={<HentaiHub tab="local" />} />
              </Route>
              </Route>
            )}
            <Route path="/downloads" element={<Adaptive phone={<PhoneDownloads />} wide={<Downloads />} />} />
            <Route path="/merkliste" element={<Adaptive phone={<PhoneWatchlist />} wide={<Watchlist />} />} />
            <Route path="/geschmack" element={<Taste />} />
            <Route path="/verlauf" element={<Adaptive phone={<PhoneHistory />} wide={<History />} />} />
            <Route path="/verlauf/statistik" element={<Adaptive phone={<PhoneStats />} wide={<Stats />} />} />
            <Route path="/einstellungen" element={<Settings />} />
            <Route path="/einstellungen/:bereich" element={<Settings />} />
            <Route path="/hilfe" element={<Help />} />
            <Route path="*" element={<NotFound />} />
              </Routes>
            </div>
          </Suspense>
        </ErrorBoundary>
      </main>
      {!bare && <Footer />}
      <Tour />
      <Toasts />
      <ConnectPrompt />
      <ConnectRequest />
      {!immersive && <Handoff />}
      <UpdateWindow blocked={immersive} />
      <ScrollThumb />
      {!immersive && <CardPreviewHost />}
    </div>
  )
}
