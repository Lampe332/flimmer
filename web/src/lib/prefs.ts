import { useSyncExternalStore } from 'react'
import { hideAction, showAction } from '../components/Toasts'
import { LANGUAGES, getLang, subscribeLang, t, type Lang } from '../i18n'
import { request } from './api'

/**
 * UI preferences. The server keeps them (`/api/prefs`, part of export/import and safe across a port change);
 * localStorage holds a copy so the first paint already has the right accent and motion.
 */
export type Accent = 'amber' | 'rose' | 'mint' | 'sky' | 'violet' | 'red' | 'green' | 'white'
type StartPage = 'home' | 'continue' | 'watchlist'
/** "off" / "auto" | "ui" (the app language) | a language id. */
type TrackLang = string

interface Prefs {
  lang: Lang | null
  accent: Accent
  reduceMotion: boolean
  start: StartPage
  autoNext: boolean
  autoNextSeconds: number
  subLang: TrackLang
  audioLang: TrackLang
  /** 0..1, used when "remember volume" is off (and as the first volume). */
  volume: number
  rememberVolume: boolean
  autoFullscreen: boolean
  hideFailed: boolean
  tourDone: boolean
  /** Torrent filters, the same in the player and the torrent search; kept as the user's default. */
  torrentFilter: TorrentFilter
  /** Torrent order: "fast" = starts soonest, "quality" = best release. */
  torrentMode: TorrentMode
  /** Phone player: how the picture fills the screen, and the text subtitles' size and background. */
  videoFit: VideoFit
  subSize: SubSize
  subBg: SubBg
  /** Player: text subtitle colour and a hard black outline. */
  subColor: SubColor
  subEdge: boolean
  /** Player: stronger colours (a light saturate/contrast filter on the picture, like Seanime's "Increase saturation"). */
  vivid: boolean
  /** Subtitle language used at the start when the wanted one is missing ("off" = none). */
  subFallback: TrackLang
  /** Player: play/pause and seek from the media keys and the system's media overlay (Media Session). */
  mediaKeys: boolean
  /** Sources: on a tie, sites without ads come first. */
  preferNoAds: boolean
  /** Player: seconds an arrow key, a seek button or a double tap jumps. */
  seekStep: number
  /** Player: the picture quality picked last (its height in px; 0 = Auto). Every stream starts at the tallest variant up to it. */
  videoQuality: number
  /** Player: playback rate a new player session starts with. */
  speed: number
  /** Player: seconds a resumed title starts before the saved position. */
  resumeBack: number
  /** Player: which skip pills show up (intro, recap, credits). */
  skipIntro: boolean
  skipRecap: boolean
  skipCredits: boolean
  /** Player: ask "still watching?" after this many episodes in a row without input; 0 = never. */
  stillWatching: number
  /** Player: seconds until the controls hide; 0 = the built-in time (2.8 s mouse, 5 s touch). */
  hideControls: number
  /** Player: what the mouse wheel does over the picture. */
  wheel: WheelMode
  /** Look: cards lean towards the mouse, mood light on the home page, card size, app text size (%), hover preview. */
  tilt: boolean
  ambient: boolean
  cardSize: CardSize
  textSize: number
  preview: PreviewMode
  /** Home: the rows in the viewer's order (every id once) and the ones switched off. */
  homeRows: HomeRow[]
  homeHidden: HomeRow[]
  /** Episodes not seen yet show their still and text blurred. */
  spoiler: boolean
  /** Country for "where to watch" and release dates: two letters, or "auto" (from the system). */
  region: string
  /** Streaming services the viewer has (TMDB provider ids). */
  services: number[]
  /** Settings: show the expert options too. */
  advanced: boolean
}
/** Home rows in their built-in order; the end piece stays last and is not listed. */
export const HOME_ROWS = [
  'continue', 'newEpisodes', 'forYou', 'soon', 'likedUnwatched', 'topMoviesToday', 'topTvToday', 'popularMovies', 'inCinemas', 'spotA',
  'free', 'popularTv', 'whatNow', 'genres', 'because', 'sciFi', 'topMovies', 'spotB', 'onAir', 'animation', 'topTv', 'crime', 'comedy',
] as const
export type HomeRow = (typeof HOME_ROWS)[number]
const rowList = (v: unknown): HomeRow[] =>
  Array.isArray(v) ? [...new Set(v.filter((x): x is HomeRow => HOME_ROWS.includes(x as HomeRow)))] : []
/** A full order: known ids as stored, rows the stored order lacks (new ones) at their built-in place. */
function rowOrder(v: unknown): HomeRow[] {
  const out = rowList(v)
  HOME_ROWS.forEach((id, n) => {
    if (!out.includes(id)) out.splice(Math.min(n, out.length), 0, id)
  })
  return out
}
export const SEEK_STEPS = [5, 10, 15, 30] as const
export const SPEEDS = [0.75, 1, 1.25, 1.5, 1.75, 2] as const
export const RESUME_BACKS = [0, 5, 10, 30] as const
export const STILL_WATCHING = [0, 2, 3, 5] as const
export const HIDE_CONTROLS = [2, 0, 5] as const
export const WHEEL_MODES = ['off', 'volume', 'seek'] as const
export type WheelMode = (typeof WHEEL_MODES)[number]
export const VIDEO_FITS = ['contain', 'cover', 'fill'] as const
export type VideoFit = (typeof VIDEO_FITS)[number]
export const SUB_SIZES = ['s', 'm', 'l', 'xl'] as const
export const SUB_COLORS = ['white', 'yellow'] as const
export type SubColor = (typeof SUB_COLORS)[number]
export type SubSize = (typeof SUB_SIZES)[number]
export const SUB_BGS = ['none', 'dim', 'solid'] as const
export type SubBg = (typeof SUB_BGS)[number]
export const CARD_SIZES = ['s', 'm', 'l'] as const
export type CardSize = (typeof CARD_SIZES)[number]
export const TEXT_SIZES = [90, 100, 110, 125] as const
export const PREVIEW_MODES = ['fast', 'normal', 'off'] as const
export type PreviewMode = (typeof PREVIEW_MODES)[number]

/** Facet dimensions of the torrent search (`docs/API.md`, Phase 6). */
export const FILTER_DIMS = ['language', 'sub', 'res', 'source', 'codec', 'hdr', 'audio', 'channels', 'group'] as const
export type FilterDim = (typeof FILTER_DIMS)[number]
export type TorrentMode = 'fast' | 'quality'

export interface TorrentFilter {
  values: Partial<Record<FilterDim, string[]>>
  minSeeders: number
  /** GB; 0 = no limit. */
  minSizeGb: number
  maxSizeGb: number
  /** Show CAM/TS/TC copies too. */
  cam: boolean
}

export const EMPTY_FILTER: TorrentFilter = { values: {}, minSeeders: 0, minSizeGb: 0, maxSizeGb: 0, cam: false }

function cleanFilter(raw: unknown): TorrentFilter {
  const r = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>
  const v = (r.values && typeof r.values === 'object' ? r.values : {}) as Record<string, unknown>
  const values: TorrentFilter['values'] = {}
  for (const dim of FILTER_DIMS) {
    const list = v[dim]
    if (Array.isArray(list)) {
      const clean = list.filter((x): x is string => typeof x === 'string' && x.length > 0 && x.length < 40).slice(0, 20)
      if (clean.length > 0) values[dim] = clean
    }
  }
  const n = (x: unknown, max: number) => (typeof x === 'number' && Number.isFinite(x) ? Math.min(max, Math.max(0, x)) : 0)
  return { values, minSeeders: Math.round(n(r.minSeeders, 10_000)), minSizeGb: n(r.minSizeGb, 500), maxSizeGb: n(r.maxSizeGb, 500), cam: r.cam === true }
}

export const ACCENTS: Accent[] = ['amber', 'rose', 'mint', 'sky', 'violet', 'red', 'green', 'white']
export const START_PAGES: { id: StartPage; path: string }[] = [
  { id: 'home', path: '/' },
  { id: 'continue', path: '/verlauf' },
  { id: 'watchlist', path: '/merkliste' },
]
export const COUNTDOWNS = [5, 8, 10, 15, 20, 30]

const DEFAULT_PREFS: Prefs = {
  lang: null,
  accent: 'amber',
  reduceMotion: false,
  start: 'home',
  autoNext: true,
  autoNextSeconds: 8,
  subLang: 'off',
  // The app's language where the source has it ("Deutsch" for a German UI), else the source's own pick.
  audioLang: 'ui',
  volume: 1,
  rememberVolume: true,
  autoFullscreen: false,
  hideFailed: false,
  tourDone: false,
  torrentFilter: EMPTY_FILTER,
  torrentMode: 'fast',
  videoFit: 'contain',
  subSize: 'm',
  subBg: 'dim',
  subColor: 'white',
  subEdge: false,
  vivid: false,
  subFallback: 'off',
  mediaKeys: true,
  preferNoAds: false,
  seekStep: 10,
  videoQuality: 0,
  speed: 1,
  resumeBack: 0,
  skipIntro: true,
  skipRecap: true,
  skipCredits: true,
  stillWatching: 0,
  hideControls: 0,
  wheel: 'off',
  tilt: true,
  ambient: true,
  cardSize: 'm',
  textSize: 100,
  preview: 'normal',
  homeRows: [...HOME_ROWS],
  homeHidden: [],
  spoiler: false,
  region: 'auto',
  services: [],
  advanced: false,
}

const STORE_KEY = 'flimmer.prefs'
const LANG_IDS = new Set<string>(LANGUAGES.map((l) => l.id))

const bool = (v: unknown, d: boolean) => (typeof v === 'boolean' ? v : d)
const oneOf = <T extends string>(v: unknown, list: readonly T[], d: T): T => (list.includes(v as T) ? (v as T) : d)
const pick = (v: unknown, list: readonly number[], d: number) => (typeof v === 'number' && list.includes(v) ? v : d)
const trackLang = (v: unknown, base: string, d: string) =>
  typeof v === 'string' && (v === base || v === 'ui' || LANG_IDS.has(v)) ? v : d

/** Unknown or broken values fall back to the default, field by field. */
function cleanPrefs(raw: unknown): Prefs {
  const r = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>
  const d = DEFAULT_PREFS
  const num = (v: unknown, min: number, max: number, def: number) =>
    typeof v === 'number' && Number.isFinite(v) ? Math.min(max, Math.max(min, v)) : def
  return {
    lang: typeof r.lang === 'string' && LANG_IDS.has(r.lang) ? (r.lang as Lang) : null,
    accent: oneOf(r.accent, ACCENTS, d.accent),
    reduceMotion: bool(r.reduceMotion, d.reduceMotion),
    start: oneOf(r.start, START_PAGES.map((p) => p.id), d.start),
    autoNext: bool(r.autoNext, d.autoNext),
    autoNextSeconds: Math.round(num(r.autoNextSeconds, 3, 30, d.autoNextSeconds)),
    subLang: trackLang(r.subLang, 'off', d.subLang),
    audioLang: trackLang(r.audioLang, 'auto', d.audioLang),
    volume: num(r.volume, 0, 1, d.volume),
    rememberVolume: bool(r.rememberVolume, d.rememberVolume),
    autoFullscreen: bool(r.autoFullscreen, d.autoFullscreen),
    hideFailed: bool(r.hideFailed, d.hideFailed),
    tourDone: bool(r.tourDone, d.tourDone),
    torrentFilter: cleanFilter(r.torrentFilter),
    torrentMode: oneOf(r.torrentMode, ['fast', 'quality'] as const, d.torrentMode),
    videoFit: oneOf(r.videoFit, VIDEO_FITS, d.videoFit),
    subSize: oneOf(r.subSize, SUB_SIZES, d.subSize),
    subBg: oneOf(r.subBg, SUB_BGS, d.subBg),
    subColor: oneOf(r.subColor, SUB_COLORS, d.subColor),
    subEdge: bool(r.subEdge, d.subEdge),
    vivid: bool(r.vivid, d.vivid),
    subFallback: trackLang(r.subFallback, 'off', d.subFallback),
    mediaKeys: bool(r.mediaKeys, d.mediaKeys),
    preferNoAds: bool(r.preferNoAds, d.preferNoAds),
    seekStep: pick(r.seekStep, SEEK_STEPS, d.seekStep),
    videoQuality: typeof r.videoQuality === 'number' && r.videoQuality >= 0 ? Math.round(r.videoQuality) : d.videoQuality,
    speed: pick(r.speed, SPEEDS, d.speed),
    resumeBack: pick(r.resumeBack, RESUME_BACKS, d.resumeBack),
    skipIntro: bool(r.skipIntro, d.skipIntro),
    skipRecap: bool(r.skipRecap, d.skipRecap),
    skipCredits: bool(r.skipCredits, d.skipCredits),
    stillWatching: pick(r.stillWatching, STILL_WATCHING, d.stillWatching),
    hideControls: pick(r.hideControls, HIDE_CONTROLS, d.hideControls),
    wheel: oneOf(r.wheel, WHEEL_MODES, d.wheel),
    tilt: bool(r.tilt, d.tilt),
    ambient: bool(r.ambient, d.ambient),
    cardSize: oneOf(r.cardSize, CARD_SIZES, d.cardSize),
    textSize: pick(r.textSize, TEXT_SIZES, d.textSize),
    preview: oneOf(r.preview, PREVIEW_MODES, d.preview),
    homeRows: rowOrder(r.homeRows),
    homeHidden: rowList(r.homeHidden),
    spoiler: bool(r.spoiler, d.spoiler),
    region: typeof r.region === 'string' && /^[A-Z]{2}$/.test(r.region) ? r.region : 'auto',
    services: Array.isArray(r.services) ? [...new Set(r.services.filter((x): x is number => Number.isInteger(x) && x > 0))].slice(0, 60) : [],
    advanced: bool(r.advanced, d.advanced),
  }
}

function readLocal(): Prefs {
  try {
    const raw = localStorage.getItem(STORE_KEY)
    return cleanPrefs(raw ? JSON.parse(raw) : {})
  } catch {
    return DEFAULT_PREFS
  }
}

function writeLocal(p: Prefs) {
  try {
    localStorage.setItem(STORE_KEY, JSON.stringify(p))
  } catch {
    /* storage blocked: the server copy still has them */
  }
}

let current: Prefs = readLocal()
const listeners = new Set<() => void>()

/** Accent and motion live on <html>, so plain CSS follows them. */
function apply(p: Prefs) {
  const html = document.documentElement
  html.dataset.accent = p.accent
  if (p.reduceMotion) html.dataset.motion = 'reduce'
  else delete html.dataset.motion
  // look: only a non-default value sets an attribute, so the default page is exactly the plain CSS
  const flag = (k: string, v: string | null) => {
    if (v === null) delete html.dataset[k]
    else html.dataset[k] = v
  }
  flag('tilt', p.tilt ? null : 'off')
  flag('ambient', p.ambient ? null : 'off')
  flag('cards', p.cardSize === 'm' ? null : p.cardSize)
  flag('text', p.textSize === 100 ? null : String(p.textSize))
  flag('preview', p.preview === 'normal' ? null : p.preview)
}
apply(current)

function emit() {
  listeners.forEach((fn) => fn())
}

export function getPrefs(): Prefs {
  return current
}

/** Set while a change has not reached the server; kept across reloads so the next start sends it instead of
 * taking the older server copy. */
const UNSAVED_KEY = 'flimmer.prefs.unsaved'
const NOTICE = 'prefs-unsaved'
let unsaved = (() => {
  try {
    return localStorage.getItem(UNSAVED_KEY) !== null
  } catch {
    return false
  }
})()
function markUnsaved(on: boolean) {
  unsaved = on
  try {
    if (on) localStorage.setItem(UNSAVED_KEY, '1')
    else localStorage.removeItem(UNSAVED_KEY)
  } catch {
    /* storage blocked: only this session knows */
  }
}

let saveTimer: number | undefined
let version = 0
/** Sends the preferences now. A failed save says so ("Nicht gespeichert", "Nochmal") and is sent again when the
 * network is back or on the next start. `keepalive`: the page is going away, the request still goes out. */
function saveNow(keepalive = false): void {
  window.clearTimeout(saveTimer)
  saveTimer = undefined
  if (!unsaved) return
  const sent = version
  const body = JSON.stringify(current)
  void request<void>('/prefs', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body, keepalive }).then(
    () => {
      if (version !== sent) return
      markUnsaved(false)
      hideAction(NOTICE)
    },
    () => {
      if (!keepalive && version === sent) showAction(NOTICE, t('pref.notSaved'), t('pref.saveAgain'), () => saveNow())
    },
  )
}

function saveSoon() {
  version++
  markUnsaved(true)
  window.clearTimeout(saveTimer)
  saveTimer = window.setTimeout(() => saveNow(), 250)
}

// Back, reload or closing the app right after a switch: the pending save still goes out.
window.addEventListener('pagehide', () => saveNow(true))
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'hidden') saveNow(true)
})
window.addEventListener('online', () => saveNow())

export function setPrefs(patch: Partial<Prefs>): void {
  current = cleanPrefs({ ...current, ...patch })
  writeLocal(current)
  apply(current)
  emit()
  saveSoon()
}

/** Replaces everything with the server's copy (start, import, reset), except the language, which belongs to this
 * device, and changes this device has not sent yet, which go out now instead. */
export async function loadPrefs(): Promise<Prefs> {
  try {
    const remote = await request<unknown>('/prefs')
    const empty = !remote || (typeof remote === 'object' && Object.keys(remote).length === 0)
    // Nothing on the server yet (first start after an update): keep what this browser had and store it.
    if (!empty && !unsaved) current = cleanPrefs(remote)
    if (empty || unsaved) saveSoon()
  } catch {
    /* server unreachable: the local copy stays */
  }
  current = { ...current, lang: getLang() }
  writeLocal(current)
  apply(current)
  emit()
  return current
}

/** Forget the local copy (after a reset), back to defaults. */
export function resetLocalPrefs(): void {
  window.clearTimeout(saveTimer)
  markUnsaved(false)
  hideAction(NOTICE)
  current = DEFAULT_PREFS
  writeLocal(current)
  apply(current)
  emit()
}

// A language switch is a preference too.
subscribeLang(() => {
  if (current.lang !== getLang()) setPrefs({ lang: getLang() })
})

function subscribe(fn: () => void) {
  listeners.add(fn)
  return () => listeners.delete(fn)
}

export function usePrefs(): Prefs {
  return useSyncExternalStore(subscribe, getPrefs)
}

/** Track language from hls.js ("de", "deu", "ger", "en-US" …) against a preference ("ui" or a language id). */
export function matchesLang(trackLang: string | null, want: TrackLang): boolean {
  if (!trackLang) return false
  const id = want === 'ui' ? getLang() : want
  const l = trackLang.toLowerCase().split(/[-_]/)[0] ?? ''
  const three: Record<string, string[]> = {
    de: ['deu', 'ger'],
    en: ['eng'],
    fr: ['fra', 'fre'],
    es: ['spa'],
    it: ['ita'],
    pt: ['por'],
    ru: ['rus'],
    pl: ['pol'],
    tr: ['tur'],
    ja: ['jpn'],
    zh: ['zho', 'chi'],
    ko: ['kor'],
  }
  return l === id || (three[id] ?? []).includes(l)
}
