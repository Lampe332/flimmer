import { useSyncExternalStore } from 'react'
import type { Media } from './hentaiApi'

type Prefs = {
  previews: boolean
  randomRow: boolean
  hideWatched: boolean
  online: boolean
  privateMode: boolean
  favorites: Media[]
  saved: Media[]
}
const key = 'flimmer.hentais.preferences.v1'
const defaults: Prefs = { previews: true, randomRow: true, hideWatched: false, online: true, privateMode: false, favorites: [], saved: [] }
function read(): Prefs {
  try {
    const values = JSON.parse(localStorage.getItem(key) ?? '{}')
    const media = (list: Media[]) => Array.isArray(list) ? list.filter(x => x?.isAdult && x.title && Number.isSafeInteger(x.id) && x.id > 0) : []
    return { previews: values.previews !== false, randomRow: values.randomRow !== false, hideWatched: values.hideWatched === true, online: values.online !== false, privateMode: values.privateMode === true,
      favorites: media(values.favorites), saved: media(values.saved) }
  } catch { return defaults }
}
let current = read()
const listeners = new Set<() => void>()
function sync(event: StorageEvent) {
  if (event.key && event.key !== key) return
  current = read()
  listeners.forEach(fn => fn())
}
function subscribe(fn: () => void) {
  if (!listeners.size) window.addEventListener('storage', sync)
  listeners.add(fn)
  return () => {
    listeners.delete(fn)
    if (!listeners.size) window.removeEventListener('storage', sync)
  }
}
export const getHentaiPrefs = () => current
export const useHentaiPrefs = () => useSyncExternalStore(subscribe, () => current)
export function setHentaiPrefs(patch: Partial<Prefs>) {
  current = { ...current, ...patch }
  try { localStorage.setItem(key, JSON.stringify(current)) } catch { /* session only */ }
  listeners.forEach(fn => fn())
}
export function resetHentaiPrefs() {
  setHentaiPrefs(defaults)
  try { localStorage.removeItem(key) } catch { /* session only */ }
}
function toggle(field: 'favorites' | 'saved', media: Media) {
  if (!media.isAdult || !Number.isSafeInteger(media.id)) return
  const list = current[field]
  const card = { ...media, description: media.description?.slice(0, 650) ?? null, addedAt: Date.now(), characters: undefined, staff: undefined, relations: undefined, airingSchedule: undefined }
  setHentaiPrefs({ [field]: list.some(x => x.id === media.id) ? list.filter(x => x.id !== media.id) : [card, ...list] })
}
export const toggleOnlineFavorite = (media: Media) => toggle('favorites', media)
export const toggleOnlineSave = (media: Media) => toggle('saved', media)
