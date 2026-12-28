import { useSyncExternalStore } from 'react'
import type { Media } from './hentaiApi'
import { ApiError, request } from './api'
import { changeMark, changeMarks, keysOf, readMark } from './localMarks'

type Switches = {
  previews: boolean
  randomRow: boolean
  hideWatched: boolean
  online: boolean
  privateMode: boolean
}
type Prefs = Switches & { favorites: Media[]; saved: Media[] }
type List = 'saved' | 'favorites' | 'seen'
type Entry = { at: number; card?: Media }
type Lists = Record<List, Map<number, Entry>>
type Change = { list: List; id: number; entry: Entry | null }

const key = 'flimmer.hentais.preferences.v1'
const LISTS: List[] = ['saved', 'favorites', 'seen']
const empty = (): Lists => ({ saved: new Map(), favorites: new Map(), seen: new Map() })
const rows = (cards: unknown) => new Map((Array.isArray(cards) ? cards as Media[] : [])
  .filter(x => x?.isAdult && x.title && Number.isSafeInteger(x.id) && x.id > 0).map(card => [card.id, { at: card.addedAt ?? 0, card }]))
const defaults: Switches = { previews: true, randomRow: true, hideWatched: false, online: true, privateMode: false }

/** The switches stay on this device. Lists from versions before the shared ones wait here until the server has them. */
function read() {
  let values: Partial<Prefs> = {}
  try { values = JSON.parse(localStorage.getItem(key) ?? '{}') ?? {} } catch { /* defaults */ }
  switches = { previews: values.previews !== false, randomRow: values.randomRow !== false, hideWatched: values.hideWatched === true,
    online: values.online !== false, privateMode: values.privateMode === true }
  old = { saved: rows(values.saved), favorites: rows(values.favorites) }
}
let switches = defaults
let old: Pick<Lists, 'saved' | 'favorites'> = empty()
/** What the server has; null while the area is closed. */
let server: Lists | null = null
/** Shown at once, sent one after the other. */
const pending = new Map<string, Change>()
const refused = new Set<string>()
let open = false
read()
let view = merged()
let current = prefs()

function oldRows(list: List): Map<number, Entry> {
  return list === 'seen' ? new Map(keysOf('onlineDone').map(k => [Number(k.slice(11)), { at: Number(readMark(k)) || 0 }])) : old[list]
}
function merged(): Lists {
  const all = empty()
  for (const list of LISTS) all[list] = new Map([...oldRows(list), ...(server?.[list] ?? [])])
  for (const { list, id, entry } of pending.values()) {
    if (entry) all[list].set(id, entry)
    else all[list].delete(id)
  }
  return all
}
function prefs(): Prefs {
  const cards = (list: List) => [...view[list].values()].sort((a, b) => b.at - a.at).flatMap(e => e.card ?? [])
  return { ...switches, saved: cards('saved'), favorites: cards('favorites') }
}
const listeners = new Set<() => void>()
function draw() {
  view = merged()
  current = prefs()
  listeners.forEach(fn => fn())
  // The seen ticks are read next to the marks of the own files.
  changeMarks({})
}
function store() {
  const waiting = (list: Map<number, Entry>) => list.size ? [...list.values()].map(e => e.card) : undefined
  try { localStorage.setItem(key, JSON.stringify({ ...switches, saved: waiting(old.saved), favorites: waiting(old.favorites) })) } catch { /* session only */ }
}
function sync(event: StorageEvent) {
  if (event.key && event.key !== key) return
  read()
  draw()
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
export function setHentaiPrefs(patch: Partial<Switches>) {
  switches = { ...switches, ...patch }
  store()
  draw()
}
export function resetHentaiPrefs() {
  switches = defaults
  old = empty()
  server = null
  pending.clear()
  try { localStorage.removeItem(key) } catch { /* session only */ }
  draw()
}

let queue: Promise<unknown> = Promise.resolve()
const inTurn = (step: () => Promise<void>) => { queue = queue.then(step).catch(() => {}) }
const nameOf = (list: List, id: number) => `${list}/${id}`

function put({ list, id, entry }: Change, moved = false) {
  return request<void>('/hentai/lists/' + nameOf(list, id), {
    method: entry ? 'PUT' : 'DELETE',
    headers: entry ? { 'Content-Type': 'application/json' } : undefined,
    body: entry ? JSON.stringify({ card: entry.card, added_at: entry.at || undefined, moved }) : undefined,
    signal: AbortSignal.timeout(15_000),
  })
}
/** The server has this row now: the old copy on this device goes. */
function done({ list, id, entry }: Change) {
  if (entry) server?.[list].set(id, entry)
  else server?.[list].delete(id)
  if (list === 'seen') {
    if (readMark('onlineDone.' + id)) changeMark('onlineDone.' + id, null)
  } else if (old[list].delete(id)) store()
}
async function send(change: Change) {
  const name = nameOf(change.list, change.id)
  if (pending.get(name) !== change) return
  try {
    await put(change)
    done(change)
  } catch (e) {
    // Locked in between: goes out after the next unlock. Anything else is taken back.
    if (e instanceof ApiError && e.status === 423) return
  }
  if (pending.get(name) === change) pending.delete(name)
  draw()
}
function edit(list: List, id: number, entry: Entry | null) {
  const change = { list, id, entry }
  pending.set(nameOf(list, id), change)
  draw()
  inTurn(() => send(change))
}

async function fetchLists() {
  const got = await request<{ saved: Media[]; favorites: Media[]; seen: Record<string, number> }>('/hentai/lists', { cache: 'no-store', signal: AbortSignal.timeout(15_000) })
  if (!open) return
  server = { saved: rows(got.saved), favorites: rows(got.favorites), seen: new Map(Object.entries(got.seen).map(([id, at]) => [Number(id), { at }])) }
  draw()
}
/** Moves the lists of older versions over, each one kept here until the server confirmed it. */
async function moveOld() {
  let moved = false
  for (const list of LISTS) {
    for (const [id, entry] of [...oldRows(list)]) {
      const name = nameOf(list, id)
      if (!open) return
      if (pending.has(name) || refused.has(name)) continue
      try {
        await put({ list, id, entry }, true)
      } catch (e) {
        if (!(e instanceof ApiError) || e.status !== 400) throw e
        refused.add(name)
        continue
      }
      done({ list, id, entry })
      moved = true
    }
  }
  if (moved) await fetchLists()
}
let queued = false
/** Reads the lists again, e.g. after another device changed them. Nothing happens while the area is off or locked. */
export function reloadHentaiLists() {
  if (!open || queued) return
  queued = true
  inTurn(async () => {
    queued = false
    if (!open) return
    for (const change of [...pending.values()]) await send(change)
    await fetchLists()
    await moveOld()
  })
}
/** The area is on and not locked, or closed: then nothing stays in memory. */
export function openHentaiLists(on: boolean) {
  if (open === on) return
  open = on
  if (on) return reloadHentaiLists()
  server = null
  draw()
}

function toggle(list: 'favorites' | 'saved', media: Media) {
  if (!media.isAdult || !Number.isSafeInteger(media.id)) return
  if (view[list].has(media.id)) return edit(list, media.id, null)
  const at = Date.now()
  edit(list, media.id, { at, card: { ...media, description: media.description?.slice(0, 650) ?? null, addedAt: at, characters: undefined, staff: undefined, relations: undefined, airingSchedule: undefined } })
}
export const toggleOnlineFavorite = (media: Media) => toggle('favorites', media)
export const toggleOnlineSave = (media: Media) => toggle('saved', media)
/** Puts a removed title back with its date, unless it was added again since. */
export function restoreOnline(list: 'favorites' | 'saved', card: Media) {
  if (!view[list].has(card.id)) edit(list, card.id, { at: card.addedAt ?? 0, card })
}
export const isOnlineDone = (id: number) => view.seen.has(id)
/** Returns the way back. */
export function toggleOnlineDone(id: number) {
  const before = view.seen.get(id) ?? null
  edit('seen', id, before ? null : { at: Date.now() })
  return () => { if (view.seen.has(id) === !before) edit('seen', id, before) }
}
