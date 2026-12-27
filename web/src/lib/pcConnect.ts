import { useSyncExternalStore } from 'react'
import type { QueryClient } from '@tanstack/react-query'
import { ApiError } from './api'
import { SYNC_KEY, firstRound, knownTitles, refreshSynced, syncApi, type SyncStatus } from './sync'
import { deviceName } from './syncText'

/** Where connecting to the PC stands. Outside of React: the page changes around it once the PC answers. */
export type Connecting =
  | { phase: 'idle' | 'connecting' | 'pulling' }
  /** Waiting for "Erlauben" on the PC; both screens show the code. */
  | { phase: 'asking'; code: string | null }
  | { phase: 'done'; count: number | null }
  | { phase: 'error'; error: unknown }

let state: Connecting = { phase: 'idle' }
const listeners = new Set<() => void>()
const set = (next: Connecting) => {
  state = next
  listeners.forEach((l) => l())
}

export const useConnecting = () =>
  useSyncExternalStore(
    (on) => {
      listeners.add(on)
      return () => listeners.delete(on)
    },
    () => state,
  )

/** Forget the last result; a running attempt keeps going. */
export function resetConnecting() {
  if (state.phase === 'error' || state.phase === 'done') set({ phase: 'idle' })
}

const POLL_MS = 1000
/** Each request has its own number, so a cancelled one cannot change anything any more. */
let run = 0

const asking = () => state.phase === 'asking'

/** Give up the open request, on the PC too. */
export function cancelAsk() {
  if (!asking()) return
  run++
  set({ phase: 'idle' })
  void syncApi.askCancel().catch(() => {})
}

/** Ask the PC to let this device in and wait for the click there. Null if it failed or was cancelled. */
export async function askPc(qc: QueryClient, url: string): Promise<SyncStatus | null> {
  if (asking() || state.phase === 'connecting') return null
  const mine = ++run
  set({ phase: 'asking', code: null })
  const before = await knownTitles()
  try {
    if (mine !== run) return null
    const { code, expires_in } = await syncApi.ask(url, deviceName())
    if (mine !== run) {
      // Cancelled before the PC had answered. A newer request keeps going.
      if (!asking()) void syncApi.askCancel().catch(() => {})
      return null
    }
    set({ phase: 'asking', code })
    const end = Date.now() + (expires_in + 10) * 1000
    for (;;) {
      await new Promise((done) => window.setTimeout(done, POLL_MS))
      if (mine !== run) return null
      const a = await syncApi.askState()
      if (mine !== run) return null
      if (a.state === 'ok') break
      if (a.state === 'error') throw new ApiError(502, a.error?.message ?? '', a.error?.code)
      if (a.state === 'denied') throw new ApiError(409, '', 'denied')
      if (a.state !== 'waiting' || Date.now() > end) throw new ApiError(409, '', 'expired')
    }
    const status = await syncApi.status()
    pull(qc, status, before)
    return status
  } catch (error) {
    if (mine === run) set({ phase: 'error', error })
    return null
  }
}

/** Pair with the PC by PIN, then fetch its titles and count what is new here. Null if it failed. */
export async function connectToPc(qc: QueryClient, url: string, pin: string): Promise<SyncStatus | null> {
  if (state.phase === 'connecting') return null
  cancelAsk()
  set({ phase: 'connecting' })
  const before = await knownTitles()
  let status: SyncStatus
  try {
    status = await syncApi.connect(url, pin, deviceName())
  } catch (error) {
    set({ phase: 'error', error })
    return null
  }
  pull(qc, status, before)
  return status
}

/** Connected: fetch the PC's titles and count what is new here. */
function pull(qc: QueryClient, status: SyncStatus, before: Set<string>) {
  set({ phase: 'pulling' })
  qc.setQueryData(SYNC_KEY, status)
  void qc.invalidateQueries({ queryKey: ['setup'] })
  void firstRound(before).then((count) => {
    set({ phase: 'done', count })
    refreshSynced(qc)
    void qc.invalidateQueries({ queryKey: SYNC_KEY })
  })
}
