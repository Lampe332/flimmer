import { useEffect } from 'react'
import { useQuery, useQueryClient, type QueryClient } from '@tanstack/react-query'
import { api, request } from './api'
import { reloadHentaiLists } from './hentaiPrefs'

/** The app's link to Flimmer on the PC (`GET /api/sync/status`). */
export interface SyncStatus {
  connected: boolean
  hub_name: string | null
  hub_url: string | null
  /** Last good round in ms. */
  last_ok: number | null
  last_error: string | null
  /** The kind of `last_error` (English) for a text in the user's language: `unreachable`, `timeout`, `network`,
   *  `refused`, `gone` or `local`. Missing on older versions. */
  last_error_code?: string | null
  running: boolean
  /** The PC removed this device; the key is gone until it pairs again. Missing on older versions. */
  revoked?: boolean
  /** This device has a TMDB token (its own or the one the PC handed over at pairing). Missing on older versions. */
  tmdb?: boolean
  /** The PC's install id. */
  hub_id?: string | null
  /** Changes on the PC arrive at once (a waiting call is open). */
  live?: boolean
  /** Changes on this device the PC does not have yet. */
  pending?: number
  /** This device shares its settings; switch with `PUT /api/sync/prefs`. */
  sync_prefs?: boolean
}

/** A Flimmer PC the search found in the home network. */
export interface FoundPc {
  url: string
  name: string | null
  hub_id?: string | null
  /** The PC lets this device in with one click. Missing or false: an older version, only by PIN. */
  ask?: boolean
}

export interface Found {
  pcs: FoundPc[]
  /** `none`: this device is in no home network at all. */
  network: 'ok' | 'none'
}

/** What became of the request to connect (`GET /api/sync/ask`). */
export interface AskState {
  state: 'none' | 'waiting' | 'denied' | 'expired' | 'ok' | 'error'
  code?: string
  error?: { code?: string; message?: string }
}

const json = (method: string, body: unknown): RequestInit => ({
  method,
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify(body),
})

export const SYNC_KEY = ['sync-status'] as const

export const syncApi = {
  status: () => request<SyncStatus>('/sync/status'),
  now: () => request<SyncStatus>('/sync/now', { method: 'POST' }),
  connect: (url: string, pin: string, name?: string) => request<SyncStatus>('/sync/connect', json('POST', { url, pin, name })),
  disconnect: () => request<void>('/sync/connect', { method: 'DELETE' }),
  prefs: (prefs: boolean) => request<unknown>('/sync/prefs', json('PUT', { on: prefs })),
  discover: () => request<Found>('/sync/discover'),
  ask: (url: string, name?: string) => request<{ code: string; expires_in: number }>('/sync/ask', json('POST', { url, name })),
  askState: () => request<AskState>('/sync/ask'),
  askCancel: () => request<void>('/sync/ask', { method: 'DELETE' }),
}

/** Titles in the watchlist and the history of this device. */
async function titles(): Promise<Set<string>> {
  const [list, history] = await Promise.all([api.watchlist(), api.history()])
  return new Set([...list, ...history.map((h) => h.item)].map((x) => `${x.type}/${x.id}`))
}

/** The first round after pairing: how many titles are here now that were not before, or null if it takes too long. */
export async function firstRound(before: Set<string>): Promise<number | null> {
  const wait = new Promise<null>((done) => window.setTimeout(() => done(null), 15_000))
  const round = async () => {
    const s = await syncApi.now()
    if (s.last_error) return null
    const after = await titles()
    return [...after].filter((k) => !before.has(k)).length
  }
  return Promise.race([round(), wait]).catch(() => null)
}

export const knownTitles = () => titles().catch(() => new Set<string>())

/** `window.FlimmerLan` in the Android app: from Android 17 the home network needs the user's permission. */
interface LanBridge {
  allowed(): boolean
  ask(): void
}
const lanBridge = () => (window as unknown as { FlimmerLan?: LanBridge }).FlimmerLan

/** False only when Android blocks the home network for Flimmer. */
export const lanAllowed = (): boolean => lanBridge()?.allowed() ?? true

/** Shows Android's permission dialog if the home network is not allowed yet (a refused one stays quiet). */
export function askLan() {
  if (!lanAllowed()) lanBridge()?.ask()
}
/** The quiet round asks once per start: closing the dialog brings the app to the front again and would reopen it. */
let askedLan = false

export function useSyncStatus(enabled = true) {
  // While connected, look again now and then: rounds also run in the background, and their result should show.
  // A running round (or the first one, without a result yet) is watched until it ends.
  return useQuery({ queryKey: SYNC_KEY, queryFn: syncApi.status, enabled, staleTime: 5_000, refetchInterval: (q) => {
      const s = q.state.data
      if (!s?.connected) return false
      return s.running || (!s.last_ok && !s.last_error) ? 1500 : 15_000
    },
  })
}

/** Everything a round can change: reload it so synced rows show at once. */
export function refreshSynced(qc: QueryClient) {
  for (const key of ['watchlist', 'likes', 'recommendations', 'continue', 'history', 'progress', 'new-episodes', 'home', 'home-list']) {
    void qc.invalidateQueries({ queryKey: [key] })
  }
  reloadHentaiLists()
}

/** In the Android app: a quiet round at start and whenever the app comes back to the front. */
export function useAutoSync(enabled: boolean) {
  const qc = useQueryClient()
  useEffect(() => {
    if (!enabled) return
    let busy = false
    const run = async () => {
      if (busy || document.visibilityState !== 'visible') return
      busy = true
      try {
        const status = await qc.fetchQuery({ queryKey: SYNC_KEY, queryFn: syncApi.status, staleTime: 0 })
        if (!status.connected) return
        if (!askedLan) askLan()
        askedLan = true
        qc.setQueryData(SYNC_KEY, await syncApi.now())
        refreshSynced(qc)
      } catch {
        // Quiet: the status in the settings shows the last error.
      } finally {
        busy = false
      }
    }
    void run()
    document.addEventListener('visibilitychange', run)
    return () => document.removeEventListener('visibilitychange', run)
  }, [enabled, qc])
}
