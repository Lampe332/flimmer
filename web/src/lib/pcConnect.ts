import { useSyncExternalStore } from 'react'
import type { QueryClient } from '@tanstack/react-query'
import { SYNC_KEY, firstRound, knownTitles, refreshSynced, syncApi, type SyncStatus } from './sync'
import { deviceName } from './syncText'

/** Where connecting to the PC stands. Outside of React: the page changes around it once the PC answers. */
export type Connecting =
  | { phase: 'idle' | 'connecting' | 'pulling' }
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

/** Pair with the PC, then fetch its titles and count what is new here. Null if it failed. */
export async function connectToPc(qc: QueryClient, url: string, pin: string): Promise<SyncStatus | null> {
  if (state.phase === 'connecting') return null
  set({ phase: 'connecting' })
  const before = await knownTitles()
  let status: SyncStatus
  try {
    status = await syncApi.connect(url, pin, deviceName())
  } catch (error) {
    set({ phase: 'error', error })
    return null
  }
  set({ phase: 'pulling' })
  qc.setQueryData(SYNC_KEY, status)
  void qc.invalidateQueries({ queryKey: ['setup'] })
  void firstRound(before).then((count) => {
    set({ phase: 'done', count })
    refreshSynced(qc)
    void qc.invalidateQueries({ queryKey: SYNC_KEY })
  })
  return status
}
