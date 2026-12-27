import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { BrowserRouter } from 'react-router'
import { QueryCache, QueryClient, QueryClientProvider, type Query } from '@tanstack/react-query'
import '@fontsource-variable/bricolage-grotesque/wdth.css'
import '@fontsource-variable/instrument-sans'
import './styles.css'
import './home.css'
import './detail.css'
import './pages.css'
import './player-deck.css'
import './source-card.css'
import './prefs.css'
import './mobile.css'
import './tablet.css'
import './tablet-pages.css'
import './tablet-detail.css'
import './tablet-player.css'
import './tablet-prefs.css'
import './tablet-sheets.css'
import './landscape.css'
import './rework/shell.css'
import './rework/start.css'
import './rework/titel.css'
import './rework/stoebern.css'
import './rework/einst.css'
import './rework/player.css'
import './rework/liste.css'
import './rework/laden.css'
import './rework/handy.css'
import './rework/sync.css'
import './rework/extra.css'
import './rework/update.css'
import './phone/phone.css'
import './rework/tablet-a.css'
import './rework/tablet-b.css'
import { loadInitialLang, subscribeLang } from './i18n'
import { ApiError, staleAnswers } from './lib/api'
import App from './App'
import { installTouchPress } from './lib/press'

// The server shows expired film data at once and renews it meanwhile: such a query is asked once more after RENEW_MS.
// `renewing` holds it until that second answer, which never starts a third.
const RENEW_MS = 3000
const renewing = new WeakSet<Query<unknown, unknown, unknown>>()
const isStale = (data: unknown): boolean => {
  if (typeof data !== 'object' || data === null) return false
  if (staleAnswers.has(data)) return true
  return 'pages' in data && Array.isArray(data.pages) && data.pages.some((p) => typeof p === 'object' && p !== null && staleAnswers.has(p))
}
const renewStale = (data: unknown, query: Query<unknown, unknown, unknown>) => {
  if (renewing.delete(query) || !isStale(data)) return
  renewing.add(query)
  // Not on screen any more: marked only, the next visit asks.
  window.setTimeout(() => void queryClient.invalidateQueries({ predicate: (q) => q === query }), RENEW_MS)
}

const queryClient: QueryClient = new QueryClient({
  queryCache: new QueryCache({ onSuccess: renewStale }),
  defaultOptions: {
    queries: {
      staleTime: 5 * 60_000,
      gcTime: 30 * 60_000,
      refetchOnWindowFocus: false,
      retry: (count, err) => !(err instanceof ApiError && err.status >= 400 && err.status < 500) && count < 1,
    },
  },
})

// gcTime keeps unused page data 30 min, so going back to a page is instant (warm route changes are cache hits).
// Time alone does not bound it, though: a long session that opens many titles kept every one of them. At most
// MAX_IDLE unused queries stay; beyond that the oldest unused ones go first (queries in use are never touched).
const MAX_IDLE = 100
let trimQueued = false
const trimIdle = () => {
  trimQueued = false
  const cache = queryClient.getQueryCache()
  // a query without data yet may be one a page is just mounting: it stays
  const idle = cache
    .getAll()
    .filter((q) => q.getObserversCount() === 0 && q.state.fetchStatus === 'idle' && q.state.dataUpdatedAt > 0)
  if (idle.length <= MAX_IDLE) return
  idle.sort((a, b) => a.state.dataUpdatedAt - b.state.dataUpdatedAt)
  for (const q of idle.slice(0, idle.length - MAX_IDLE)) cache.remove(q)
}
queryClient.getQueryCache().subscribe((ev) => {
  if (ev.type !== 'added' || trimQueued) return
  trimQueued = true
  window.setTimeout(trimIdle, 0)
})

/** Data that depends on the UI language (TMDB texts) is fetched again after a switch; the old text stays until the new one arrives. */
const LANG_FREE = new Set(['scan', 'buffer', 'caps', 'settings', 'progress'])
installTouchPress()

subscribeLang(() => {
  void queryClient.invalidateQueries({ predicate: (q) => !LANG_FREE.has(String(q.queryKey[0])) })
})

const root = document.getElementById('root')
if (!root) throw new Error('#root is missing')

// The UI texts of the saved language come first; nothing is shown without them.
void loadInitialLang().finally(() =>
  createRoot(root).render(
    <StrictMode>
      <QueryClientProvider client={queryClient}>
        <BrowserRouter>
          <App />
        </BrowserRouter>
      </QueryClientProvider>
    </StrictMode>,
  ),
)
