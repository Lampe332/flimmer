import { useSyncExternalStore } from 'react'
import { request } from './api'
import { IS_ANDROID_APP } from './platform'
import { useSession } from './session'

/** A switch that is at `fallback` unless `key` is stored. Kept in this browser only, like the positions of the local pages. */
function stored(key: string, fallback: boolean) {
  const listeners = new Set<() => void>()
  let on = (() => {
    try {
      return (localStorage.getItem(key) === '1') !== fallback
    } catch {
      return fallback
    }
  })()
  const subscribe = (fn: () => void) => {
    listeners.add(fn)
    return () => listeners.delete(fn)
  }
  return {
    set: (next: boolean) => {
      on = next
      try {
        if (on === fallback) localStorage.removeItem(key)
        else localStorage.setItem(key, '1')
      } catch {
        /* storage blocked: holds until the app closes */
      }
      listeners.forEach((fn) => fn())
    },
    use: () => useSyncExternalStore(subscribe, () => on),
  }
}

/** Whether AniList was connected here once. Before that the "Hentais" tab cannot be switched on. */
export const { set: setAniListLinked, use: useAniListLinked } = stored('local.anilist', false)
/** Whether the "Hentais" tab and its pages exist. Off until AniList is connected in the settings. */
const tab = stored('local.showHentais', false)
export const useHentaisTab = tab.use
/** Tells the server too: only while the tab is on do its lists travel between the PC and the app. */
export const shareHentais = (on: boolean) =>
  request<void>('/sync/hentais', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ on }) }).catch(() => {})
export function setHentaisTab(on: boolean) {
  tab.set(on)
  void shareHentais(on)
}
/** Whether that tab keeps names and pictures from Windows (media overlay, page title). */
export const { set: setDiscreet, use: useDiscreet } = stored('local.notDiscreet', true)

/** The Hentais pages exist where Flimmer itself runs: the window on this PC and the Android app, never on paired devices. */
export function useHentaisPages(): boolean {
  const session = useSession().data
  return session?.role === 'pc' && session.via === 'local'
}

/** Pages for own files. The Android app has no folder for them. */
export function useLocalPages(): boolean {
  return useHentaisPages() && !IS_ANDROID_APP
}
