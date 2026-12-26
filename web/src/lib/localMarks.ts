import { useSyncExternalStore } from 'react'
import { titleId, type Collection, type Entry } from './localLibrary'

/**
 * Playback state on this PC: how far, finished, favourite. The server drops settings it does not know,
 * so all of it lives in localStorage:
 *   local.position.<episode>  seconds      local.done.<episode>  finished
 *   local.last.<series>       episode      local.at.<series>     when (ms)       local.fav.<series>  favourite
 *   local.seen.<episode>      history: when (ms)               local.save.<series>  watchlist: since when (ms)
 */
const get = (key: string) => {
  try { return localStorage.getItem('local.' + key) } catch { return null }
}
let version = 0
const listeners = new Set<() => void>()
function write(values: Record<string, string | null>) {
  try {
    for (const [key, value] of Object.entries(values)) {
      if (value === null) localStorage.removeItem('local.' + key)
      else localStorage.setItem('local.' + key, value)
    }
  } catch { /* Playback also works without storage. */ }
  version++
  for (const tell of listeners) tell()
}
function syncMarks(event: StorageEvent) {
  if (event.key && !event.key.startsWith('local.')) return
  version++
  for (const tell of listeners) tell()
}
function subscribe(tell: () => void) {
  if (!listeners.size) window.addEventListener('storage', syncMarks)
  listeners.add(tell)
  return () => {
    listeners.delete(tell)
    if (!listeners.size) window.removeEventListener('storage', syncMarks)
  }
}
/** Draws the component again whenever a mark changes; the returned number is a key for useMemo. */
export const useMarks = () => useSyncExternalStore(subscribe, () => version)

// Let hub-specific actions share the existing cross-window subscription and reset.
export const readMark = get
export function changeMarks(values: Record<string, string | null>) {
  const before = Object.fromEntries(Object.keys(values).map(key => [key, get(key)]))
  write(values)
  return () => write(Object.fromEntries(Object.keys(values).filter(key => get(key) === values[key])
    .map(key => [key, before[key] ?? null])))
}

export function changeMark(key: string, value: string | null) {
  const before = get(key)
  write({ [key]: value })
  return () => { if (get(key) === value) write({ [key]: before }) }
}

export const position = (id: string) => Number(get('position.' + id)) || 0
export const isDone = (id: string) => get('done.' + id) !== null
export const isFav = (items: Entry[]) => get('fav.' + titleId(items[0]!)) !== null
export const allDone = (items: Entry[]) => items.every((item) => isDone(item.id))
/** When a series was last watched. Series from before this was stored come right after those that have a date. */
export const lastWatched = (items: Entry[]) => {
  const id = titleId(items[0]!)
  return Number(get('at.' + id)) || (get('last.' + id) || items.some((item) => position(item.id) > 0) ? 1 : 0)
}

export function toggleFav(items: Entry[]) {
  write({ ['fav.' + titleId(items[0]!)]: isFav(items) ? null : '1' })
}
/** Marks episodes as finished (their position goes) or as not watched. Returns the way back. */
export function setDone(items: Entry[], done: boolean) {
  const next = Object.fromEntries(items.flatMap((item) => [['done.' + item.id, done ? '1' : null], ['position.' + item.id, null]]))
  const before = Object.fromEntries(Object.keys(next).map((key) => [key, get(key)]))
  write(next)
  return () => write(before)
}
export const savedAt = (items: Entry[]) => Number(get('save.' + titleId(items[0]!))) || 0
/** Returns the way back to exactly what was there before. */
export function toggleSave(items: Entry[]) {
  const key = 'save.' + titleId(items[0]!)
  const before = get(key)
  write({ [key]: before ? null : String(Date.now()) })
  return () => write({ [key]: before })
}

/** Tags that stay out of a page until they are taken back. */
export const blockedTags = (page: Collection): string[] => {
  try { return JSON.parse(get('block.' + page) ?? '[]') } catch { return [] }
}
export const setBlockedTags = (page: Collection, tags: string[]) =>
  write({ ['block.' + page]: tags.length ? JSON.stringify(tags) : null })

export const seenAt = (item: Entry) => Number(get('seen.' + item.id)) || 0
export const keysOf = (kind: string) => {
  try { return Object.keys(localStorage).filter((key) => key.startsWith(`local.${kind}.`)).map((key) => key.slice(6)) } catch { return [] }
}
/** Remove the selected local history and its playback marks in one undoable change.
 * Explicit marks on other episodes and playback while history was paused are independent. */
export function forgetSeen(ids?: string[]) {
  const history = keysOf('seen').map(key => key.slice('seen.'.length))
  const removed = new Set(ids ?? history)
  const seriesOf = (id: string) => id.replace(/-s\d+e\d+$/i, '')
  const next: Record<string, string | null> = {}
  for (const id of removed) {
    for (const prefix of ['seen.', 'position.', 'done.']) next[prefix + id] = null
  }
  for (const series of new Set([...removed].map(seriesOf))) {
    const last = get('last.' + series)
    if (last && !removed.has(last)) continue
    const previous = history
      .filter(id => !removed.has(id) && seriesOf(id) === series)
      .sort((a, b) => Number(get('seen.' + b)) - Number(get('seen.' + a)))[0]
    if (!previous) next['stopped.' + series] = null
    next['last.' + series] = previous ?? null
    next['at.' + series] = previous ? get('seen.' + previous) : null
  }
  const before = Object.fromEntries(Object.keys(next).map(key => [key, get(key)]))
  write(next)
  return () => write(before)
}
/** "Reset app": everything of these pages goes, only the videos stay. */
export const clearMarks = () =>
  write(Object.fromEntries(['position', 'done', 'last', 'at', 'fav', 'save', 'seen', 'block', 'like', 'stopped', 'onlineDone', 'catalogLike'].flatMap(keysOf).map((key) => [key, null])))

// Episodes started before there was a history here get their entry once.
if (get('seen') === null) {
  const ids = keysOf('position').map((key) => key.slice(9))
  write({ seen: '1', ...Object.fromEntries(ids.map((id) => ['seen.' + id, get('at.' + id.replace(/-s\d+e\d+$/i, '')) ?? String(Date.now())])) })
}

/** `log`: off while the history is paused. The player reports every few seconds. The last bit of an episode is its credits: from there on it counts as finished. */
export function remember(item: Entry, seconds: number, duration: number, log: boolean) {
  const over = duration - seconds < Math.max(4, Math.min(60, duration * 0.04))
  write({
    ['stopped.' + titleId(item)]: null,
    ['last.' + titleId(item)]: item.id,
    ['at.' + titleId(item)]: String(Date.now()),
    ['position.' + item.id]: over ? null : String(Math.floor(seconds)),
    ...(over ? { ['done.' + item.id]: '1' } : {}),
    ...(log ? { ['seen.' + item.id]: String(Date.now()) } : {}),
  })
}

/** The episode in progress, the last one watched first. */
export function resume(items: Entry[]) {
  const last = get('last.' + titleId(items[0]!))
  return items.find((item) => item.id === last && position(item.id) > 0) ?? items.find((item) => position(item.id) > 0)
}
/** What the play button offers: go on, else the first episode not watched yet, else all over again. */
export function upNext(items: Entry[]): { item: Entry; mode: 'resume' | 'play' | 'again' } {
  const started = resume(items)
  if (started) return { item: started, mode: 'resume' }
  const open = items.find((item) => !isDone(item.id))
  return open ? { item: open, mode: 'play' } : { item: items[0]!, mode: 'again' }
}
/** Watched share of a series, 0 to 1. */
export const share = (items: Entry[]) =>
  items.reduce((sum, item) => sum + (isDone(item.id) ? 1 : Math.min(1, position(item.id) / item.duration)), 0) / items.length

export type Progress = 'new' | 'started' | 'done'
export const progressOf = (items: Entry[]): Progress => (allDone(items) ? 'done' : share(items) > 0 ? 'started' : 'new')

export function forgetFiles(items: Entry[], gone: boolean) {
  const key = titleId(items[0]!)
  const last = get('last.' + key)
  const updates: Record<string, null> = {}
  for (const item of items) {
    for (const prefix of ['position.', 'done.', 'seen.', 'like.']) updates[prefix + item.id] = null
  }
  if (gone || items.some(item => item.id === last)) {
    updates['last.' + key] = null
    updates['at.' + key] = null
  }
  if (gone) {
    updates['save.' + key] = null
    updates['fav.' + key] = null
    updates['stopped.' + key] = null
  }
  write(updates)
}
