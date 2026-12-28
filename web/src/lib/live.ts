import { useEffect } from 'react'
import { useQueryClient, type QueryClient } from '@tanstack/react-query'
import { reloadHentaiLists } from './hentaiPrefs'
import { loadPrefs } from './prefs'
import { SYNC_KEY, refreshSynced } from './sync'

/** What changed on another device; the names come from `GET /api/events`. */
export type LiveArea = 'watchlist' | 'likes' | 'dismissed' | 'progress' | 'history' | 'lists' | 'prefs' | 'extensions' | 'hentais'

/** Query key of `GET /api/now-playing`; reloaded on every `playing` event. */
export const NOW_PLAYING_KEY = ['now-playing'] as const

const FIRST_PAUSE = 1000
const LONGEST_PAUSE = 30_000

const KEYS: Record<Exclude<LiveArea, 'prefs' | 'lists' | 'extensions' | 'hentais'>, string[]> = {
  watchlist: ['watchlist', 'new-episodes', 'recommendations', 'home', 'home-list'],
  likes: ['likes', 'recommendations', 'home', 'home-list'],
  dismissed: ['dismissed', 'likes', 'recommendations', 'home', 'home-list'],
  progress: ['progress', 'continue', 'history', 'new-episodes', 'home', 'home-list'],
  history: ['history', 'continue', 'new-episodes', 'recommendations'],
}

/** Whether a cached query shows something from one of the areas. */
function shows(key: string, areas: LiveArea[]): boolean {
  return areas.some((area) => {
    if (area === 'prefs' || area === 'hentais') return false
    if (area === 'lists') return key === 'lists' || key.startsWith('lists-') || key.startsWith('list-')
    if (area === 'extensions') return key.startsWith('ext') || key.startsWith('marketplace')
    return KEYS[area]?.includes(key) ?? false
  })
}

function reload(qc: QueryClient, areas: LiveArea[]) {
  void qc.invalidateQueries({ predicate: (q) => shows(String(q.queryKey[0]), areas) })
  void qc.invalidateQueries({ queryKey: SYNC_KEY })
  if (areas.includes('prefs')) void loadPrefs()
  if (areas.includes('hentais')) reloadHentaiLists()
}

/**
 * Shows changes from other devices right away. The connection is closed while the page is hidden (battery) and opened
 * again when it comes back; whatever was missed in between is loaded then. The PC (`keep`) stays connected: a device
 * that asks to connect has to show up while its window is minimized.
 */
export function useLiveUpdates(keep = false) {
  const qc = useQueryClient()
  useEffect(() => {
    let source: EventSource | null = null
    let timer: number | undefined
    let pause = FIRST_PAUSE
    let missed = false

    const close = () => {
      window.clearTimeout(timer)
      if (source) missed = true
      source?.close()
      source = null
    }
    const open = () => {
      close()
      if (document.hidden && !keep) return
      const es = new EventSource('/api/events')
      source = es
      es.onopen = () => {
        pause = FIRST_PAUSE
        if (!missed) return
        missed = false
        refreshSynced(qc)
        reload(qc, ['lists', 'extensions', 'prefs'])
        void qc.invalidateQueries({ queryKey: NOW_PLAYING_KEY })
        void qc.invalidateQueries({ queryKey: ['lan'] })
      }
      es.addEventListener('changed', (e) => {
        try {
          const { areas } = JSON.parse((e as MessageEvent<string>).data) as { areas?: LiveArea[] }
          if (Array.isArray(areas)) reload(qc, areas)
        } catch {
          /* not our event */
        }
      })
      es.addEventListener('playing', () => void qc.invalidateQueries({ queryKey: NOW_PLAYING_KEY }))
      es.addEventListener('lan', () => void qc.invalidateQueries({ queryKey: ['lan'] }))
      es.onerror = () => {
        close()
        timer = window.setTimeout(open, pause)
        pause = Math.min(pause * 2, LONGEST_PAUSE)
      }
    }
    const onVisibility = () => {
      pause = FIRST_PAUSE
      if (document.hidden && !keep) close()
      else if (!source) open()
    }

    open()
    document.addEventListener('visibilitychange', onVisibility)
    return () => {
      document.removeEventListener('visibilitychange', onVisibility)
      close()
    }
  }, [qc, keep])
}
