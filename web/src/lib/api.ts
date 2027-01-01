import { getLang, localeOf, t } from '../i18n'

export type MediaType = 'movie' | 'tv'

export interface Item {
  id: number
  type: MediaType
  title: string
  year: number | null
  poster: string | null
  backdrop: string | null
  rating: number | null
  overview: string
  /** Title logo (full TMDB image URL). Only on the first trending entries of `/api/home`. */
  logo_path?: string | null
}

export interface Season {
  season_number: number
  name: string
  episode_count: number
  poster: string | null
  air_date: string | null
}

export interface CastMember {
  /** TMDB person id; 0 (or missing on older servers) means no person page. */
  id?: number
  name: string
  character: string
  profile: string | null
}

export interface PersonCredit {
  id: number
  type: MediaType
  title: string
  year: number | null
  date: string | null
  poster: string | null
  backdrop: string | null
  rating: number | null
  votes: number
  popularity: number
  /** Character(s) played, or the job(s) behind the camera. */
  role: string
  acting: boolean
  episodes: number | null
}

export interface Person {
  id: number
  name: string
  profile: string | null
  biography: string
  birthday: string | null
  deathday: string | null
  place_of_birth: string | null
  known_for_department: string | null
  also_known_as: string[]
  imdb: string | null
  /** One entry per title, most known first. */
  credits: PersonCredit[]
}

export interface Details extends Item {
  original_title: string
  imdb_id: string | null
  genres: { id: number; name: string }[]
  runtime: number | null
  tagline: string | null
  trailer_youtube_key: string | null
  seasons: Season[]
  cast: CastMember[]
  recommendations: Item[]
  /** The About card's facts; every field is missing when TMDB has nothing (older servers send no `facts`). */
  facts?: TitleFacts
  /** age rating for the viewer's region ("12", "PG-13"), null when none is known */
  certification?: string | null
}

export interface TitleFacts {
  directors?: string[]
  writers?: string[]
  creators?: string[]
  networks?: string[]
  studios?: string[]
  /** ISO 3166-1 codes */
  countries?: string[]
  /** ISO 639-1 codes */
  original_language?: string
  spoken_languages?: string[]
  /** US dollars, only when known */
  budget?: number
  revenue?: number
  /** TMDB's English status, e.g. "Released", "Returning Series", "Ended" */
  status?: string
  /** Movie: release date; show: first air date (YYYY-MM-DD) */
  release_date?: string
  last_air_date?: string
  number_of_seasons?: number
  number_of_episodes?: number
  collection?: { id: number; name: string; poster: string | null; backdrop: string | null; parts?: Item[] }
}

interface Episode {
  episode_number: number
  name: string
  overview: string
  still: string | null
  air_date: string | null
  runtime: number | null
}

interface SeasonDetails {
  season_number: number
  name: string
  episodes: Episode[]
}

interface Caps {
  sniffer: boolean
  /** Files the built-in player cannot play can be handed to another app (the Android app). */
  external_player?: boolean
  /** A file manager can be opened on a download (not on Android). */
  open_folder?: boolean
  /** Most provider pages this device loads at once. */
  parallel_max?: number
  /** Fewest it can be set to, and what applies while nothing is stored. */
  parallel_min?: number
  parallel_default?: number
}

export interface Variant {
  width: number | null
  height: number | null
  bandwidth: number | null
  codecs: string | null
}

export interface Track {
  lang: string | null
  name: string | null
}

export type ScanStatus = 'pending' | 'running' | 'ok' | 'no_stream' | 'error'

export interface ScanResult {
  film_page?: string
  watchly_servers?: string[]
  watchly_active?: string
  watchly_caption?: string
  provider_id: string
  name: string
  status: ScanStatus
  ms: number | null
  max_width: number | null
  max_height: number | null
  max_bandwidth: number | null
  variants: Variant[]
  audio: Track[]
  subtitles: Track[]
  stream_id: string | null
  /**
   * `scan_skipped`, `scan_cancelled`, `title_missing` (status `no_stream`: this provider did not have the title
   * within the last 24 h, so it was not opened), else none (`scan_failed`); "expired" is set by the player.
   * The English `error` is for the log.
   */
  error_code?: string | null
  /** Best height this provider ever delivered (any title); null or missing when none is on record. */
  known_height?: number | null
  /** Real picture quality in kbit/s: bitrate counted up to what the resolution can show; null when unknown. */
  quality?: number | null
  /** "mp4" streams are a single file: played natively, no prefetch. */
  kind?: 'hls' | 'mp4'
}

export interface Scan {
  /**
   * `cancelled`: stopped early; providers that were not through have `error_code: "scan_cancelled"`.
   * `paused`: halted with enough sources (`stopAt`); the providers not opened yet have status `pending`
   * and `scanMore` goes on with them.
   */
  state: 'idle' | 'running' | 'paused' | 'done' | 'cancelled' | 'unavailable'
  started_at: string | null
  finished_at: string | null
  /** No stream extension installed (or none switched on): the scan had nothing to ask. */
  no_sources?: boolean
  results: ScanResult[]
  /** Providers not scanned yet (status `pending`); above 0 in state `paused`. */
  pending_count?: number
  /** The height the scan was asked to halt at, else null. */
  target_height?: number | null
}

/** Target heights a scan can halt at. */
export type StopAt = 720 | 1080 | 2160

export type MinHeight = 0 | 480 | 720 | 1080 | 2160
export type AudioLang = 'any' | 'de' | 'en'
export type SortKey = 'quality' | 'bitrate' | 'speed'

export interface Filter {
  min_height: MinHeight
  audio_lang: AudioLang
  sort: SortKey
}

export interface Settings {
  filter: Filter
  prefetch_minutes: number
  /** Provider pages loading at the same time during a scan (4..12). */
  parallel: number
  /** Ids of the stream websites the scan leaves out (missing: every one is asked). */
  providers_off?: string[]
  /** Seconds one website gets during a scan (4, 6, 12 or 16; missing: 16). */
  source_seconds?: number
}

/** `GET/PUT /api/history/settings`. */
export interface HistorySettings {
  /** Nothing new in the history and statistics; the resume position is still saved. */
  paused: boolean
  /** "Weiterschauen" leaves out titles not played for this many days (0 = never; 30 or 90). */
  continue_days: number
}

/** `GET /api/history/stats`: the whole history (no 500 cap), newest first. */
export interface HistoryAll {
  total: number
  entries: HistoryEntry[]
}

declare module './torrents' {
  interface TorrentSettings {
    /** Download limit, KiB/s (0 or missing = no limit). */
    download_kbps?: number
  }
}

/** One stream website as the settings list it. */
export interface ProviderInfo {
  id: string
  name: string
  no_ads: boolean
  /** Has movies / shows. */
  movie: boolean
  tv: boolean
  on: boolean
}

/** The server's sliding preload window around the reported position. */
interface BufferState {
  variant: number
  position: number
  /** Stored stretch the position is in: `from_seconds` .. `until_seconds` (`ahead_seconds` long). */
  from_seconds: number
  ahead_seconds: number
  until_seconds: number
  window_end: number
  ranges: [number, number][]
  files: number
  bytes: number
  dropped: number
  done: boolean
}

interface Page {
  results: Item[]
  page: number
  total_pages: number
}

/** A search hit: ranked by fame and title fit; `minor` (no poster or hardly any votes) comes last. */
export interface SearchHit extends Item {
  votes: number
  minor?: boolean
}

/** One page of `/api/search` (five TMDB pages); `corrected_query` when a typo was fixed. */
export interface SearchPage {
  results: SearchHit[]
  page: number
  total_pages: number
  corrected_query?: string | null
  /** genres and themes read out of the words ("dark fantesy", "film über einen hai"); absent when none */
  concepts?: SearchConcept[]
  /** "title": a title fits, `concept_results` are a side shelf; "description": they are the main answer */
  concept_mode?: 'title' | 'description'
  /** works that match the concepts (page 1 only, at most 20) */
  concept_results?: SearchHit[]
  /** people whose name was typed (page 1 only, at most 5); absent when none */
  people?: SearchPerson[]
}

export interface SearchPerson {
  id: number
  name: string
  photo: string | null
  known_for: string
}

/** A genre or theme the search understood, named in the UI language. */
export interface SearchConcept {
  id: string
  kind: 'genre' | 'theme'
  name: string
  names: Partial<Record<'de' | 'en' | 'es' | 'fr' | 'it', string>>
  matched: string[]
  movie_genres?: number[]
  tv_genres?: number[]
}

export interface Home {
  trending: Item[]
  popular_movies: Item[]
  popular_tv: Item[]
  top_rated_movies: Item[]
  top_rated_tv: Item[]
}

/** "for_you": best matches overall; "because": recommendations for one liked or watched title. */
export type RecommendationRow =
  | { kind: 'for_you'; items: Item[] }
  /** liked titles that are not watched yet, newest like first */
  | { kind: 'liked_unwatched'; items: Item[] }
  | { kind: 'because'; seed: { type: MediaType; id: number; title: string; liked: boolean }; items: Item[] }

export interface Recommendations {
  /** Nothing liked or watched yet: ask for a few likes first. `rows` is empty then. */
  needs_onboarding: boolean
  rows: RecommendationRow[]
  /** The server is building a fuller answer: ask again shortly. */
  updating?: boolean
}

interface Genre {
  id: number
  name: string
}

/** Saved position of a movie or one episode. Times in seconds. */
export interface Progress {
  type: MediaType
  id: number
  season: number | null
  episode: number | null
  position: number
  duration: number
  finished: boolean
  updated_at: string
}

/** What a progress save / "watched" mark carries along so lists render without TMDB calls. */
export interface WatchMeta {
  item: Item
  episode_name?: string | null
  still?: string | null
}

export interface ContinueEntry {
  item: Item
  season: number | null
  episode: number | null
  episode_name: string | null
  still: string | null
  position: number
  duration: number
  /** Previous episode finished: this one is next and not started yet. */
  up_next: boolean
  updated_at: string
}

export interface HistoryEntry {
  entry: number
  item: Item
  season: number | null
  episode: number | null
  episode_name: string | null
  still: string | null
  position: number
  duration: number
  finished: boolean
  /** Marked as watched by hand: counts as watched, never as watch time. */
  manual?: boolean
  watched_at: string
}

export interface NewEpisode {
  item: Item
  season: number
  episode: number
  name: string
  still: string | null
  air_date: string
  count: number
}

export type ListKind = 'popular' | 'top_rated' | 'trending' | 'now_playing' | 'on_the_air'
export type DiscoverSort = 'popular' | 'top' | 'new'

/** Error with HTTP status; status 0 = backend unreachable. */
export class ApiError extends Error {
  readonly status: number
  /** Machine-readable reason from the server, e.g. "needs_setup". */
  readonly code?: string
  constructor(status: number, message: string, code?: string) {
    super(message)
    this.status = status
    this.code = code
  }
}

/**
 * Answers the server made from expired film data (`x-flimmer-stale`), while it fetches the new data. `main.tsx`
 * looks here and asks once more a little later.
 */
export const staleAnswers = new WeakSet<object>()

/** Every call carries the UI language, so TMDB titles, overviews, episodes and genres come back in it. */
export async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const lang = `lang=${localeOf(getLang())}`
  let res: Response
  try {
    res = await fetch(`/api${path}${path.includes('?') ? '&' : '?'}${lang}`, init)
  } catch {
    throw new ApiError(0, t(navigator.onLine ? 'api.offline' : 'api.noNetwork'))
  }
  if (!res.ok) {
    let message = t('api.status', { status: res.status })
    let code: string | undefined
    try {
      const body = (await res.json()) as { error?: string; code?: string }
      if (body.error) message = body.error
      code = body.code
    } catch {
      /* body was not JSON, keep status message */
    }
    if (code === 'needs_setup') window.dispatchEvent(new Event('flimmer:needs-setup'))
    // The device was removed on the PC (or Flimmer restarted): back to the pairing page.
    if (res.status === 401 && code === 'pairing_required') window.dispatchEvent(new Event('flimmer:unpaired'))
    if (code === 'pc_only') message = t('lan.pcOnly')
    throw new ApiError(res.status, message, code)
  }
  if (res.status === 204) return undefined as T
  const data = (await res.json()) as T
  if (res.headers.has('x-flimmer-stale') && typeof data === 'object' && data !== null) staleAnswers.add(data)
  return data
}

/*
 * Outbox: watchlist, likes, "watched" marks and playback positions that could not reach the server (offline or
 * server gone) are kept in localStorage and sent again on reconnect, every few seconds and at start. One entry per
 * key, the last action wins; order is kept.
 */
type Pending = { key: string; path: string; method: string; body?: string; at: number }
const OUTBOX_KEY = 'flimmer.outbox'
const OUTBOX_NOTE = 'outbox'
const OUTBOX_RETRY_MS = 4000

function readOutbox(): Pending[] {
  try {
    return JSON.parse(localStorage.getItem(OUTBOX_KEY) ?? '[]') as Pending[]
  } catch {
    return []
  }
}
function writeOutbox(list: Pending[]) {
  try {
    if (list.length) localStorage.setItem(OUTBOX_KEY, JSON.stringify(list))
    else localStorage.removeItem(OUTBOX_KEY)
  } catch {
    /* storage full or blocked: the entry is lost, as before */
  }
}
const sentSubs = new Set<() => void>()
/** Called after queued changes reached the server, so lists can be fetched again. */
export function onOutboxSent(f: () => void): () => void {
  sentSubs.add(f)
  return () => sentSubs.delete(f)
}
// Toasts imports this module through lib/torrents: loaded on demand to keep the import graph acyclic.
const note = (show: boolean) =>
  void import('../components/Toasts').then((m) =>
    show ? m.showAction(OUTBOX_NOTE, t('sync.queued'), t('pref.saveAgain'), () => void flushOutbox()) : m.hideAction(OUTBOX_NOTE),
  )
let retry: ReturnType<typeof setTimeout> | undefined
function retrySoon() {
  if (retry === undefined) retry = setTimeout(() => ((retry = undefined), void flushOutbox()), OUTBOX_RETRY_MS)
}
let flushing: Promise<void> | null = null
/** Sends what is queued; resolves when the queue is empty or the server is still unreachable. */
export function flushOutbox(): Promise<void> {
  if (flushing) return flushing
  if (!readOutbox().length) return Promise.resolve()
  flushing = (async () => {
    let sent = false
    try {
      for (const p of readOutbox()) {
        try {
          await request<void>(p.path, { method: p.method, headers: p.body ? { 'Content-Type': 'application/json' } : undefined, body: p.body })
        } catch (e) {
          if (e instanceof ApiError && e.status === 0) return retrySoon()
          // the server refused it: sending it again would not help
        }
        writeOutbox(readOutbox().filter((x) => !(x.key === p.key && x.at === p.at)))
        sent = true
      }
      note(false)
    } finally {
      flushing = null
      if (sent) sentSubs.forEach((f) => f())
    }
  })()
  return flushing
}
/** A change the user made: sent now, or kept and sent later when the server cannot be reached. */
async function queued(key: string, path: string, init: RequestInit): Promise<void> {
  const keep = () => {
    writeOutbox([...readOutbox().filter((x) => x.key !== key), { key, path, method: init.method ?? 'GET', body: typeof init.body === 'string' ? init.body : undefined, at: Date.now() }])
    note(true)
    retrySoon()
  }
  // older changes go first, or a later answer could be overwritten by an earlier one
  if (readOutbox().length) {
    keep()
    return flushOutbox()
  }
  try {
    await request<void>(path, init)
  } catch (e) {
    if (!(e instanceof ApiError && e.status === 0)) throw e
    keep()
  }
}
if (typeof window !== 'undefined') {
  window.addEventListener('online', () => void flushOutbox())
  setTimeout(() => void flushOutbox(), 0)
}

export type SegmentKind = 'intro' | 'recap' | 'credits'
/** Seconds into the video. */
export type Segment = { kind: SegmentKind; start: number; end: number }
export type SegmentMedia = { type: MediaType; id: number; s?: number; e?: number }
/** Where a subtitle file comes from; "translated" is made from another track when the wanted language is missing. */
export type SubtitleSource = 'embedded' | 'hls' | 'stremio' | 'opensubtitles' | 'translated'
/** One subtitle file the server can hand out as WebVTT (`url`); `lang` is ISO 639-1. */
export type SubtitleTrack = {
  id: string
  source: SubtitleSource
  lang: string
  label: string
  forced: boolean
  hi: boolean
  score: number
  release?: string | null
  url: string
}
export type SpeechModel = { id: 'small' | 'turbo' | 'full'; size: number; installed: boolean }
export type SpeechStatus = {
  supported: boolean
  /** The model in use; none yet = nothing to write subtitles with. */
  active: SpeechModel['id'] | null
  models: SpeechModel[]
  job: { model: SpeechModel['id']; done: number; total: number; error: 'network' | 'checksum' | 'disk' | null } | null
}
export type SubtitleSettings = {
  engine: string
  lmstudio_url: string
  lmstudio_model: string
  opensubtitles_key_set: boolean
  deepl_key_set: boolean
}
export type SubtitleSettingsPut = Partial<{ engine: string; lmstudio_url: string; lmstudio_model: string; opensubtitles_key: string; deepl_key: string }>
/** An intro Flimmer found itself by comparing two episodes' sound; `partner` is the other episode. */
export type LearnedIntro = { start: number; end: number; confidence: number; partner: number }
export type IntroLearnSettings = { enabled: boolean; supported: boolean }
export type IntroLearnStatus = {
  running: boolean
  key: string | null
  state: string
  intro: LearnedIntro | null
  fetched: { downloaded: number; reused: number } | null
  seconds: number
  error: string | null
  /** The credits step of the same job. */
  credits_state?: '' | 'running' | 'found' | 'none' | 'failed'
  credits?: LearnedCredits | null
  credits_fetched?: { downloaded: number; reused: number } | null
  credits_seconds?: number
}

/** Credits Flimmer found from the picture of a title's end (PC only). */
export type LearnedCredits = { start: number; end: number; confidence: number }

export const api = {
  home: () => request<Home>('/home'),
  /**
   * `genre`: one id or several (a title must have all of them); `sort` orders across all of discover;
   * `years`: release years to keep, both ends included.
   */
  list: (type: MediaType, list: ListKind, page: number, genre: number | number[] | null, sort?: DiscoverSort, years?: [number, number]) => {
    const params = new URLSearchParams({ page: String(page) })
    if (years) params.set('years', `${years[0]}-${years[1]}`)
    const ids = genre === null ? [] : ([] as number[]).concat(genre)
    if (ids.length) params.set('genre', ids.join(','))
    if (sort && sort !== 'popular') params.set('sort', sort)
    return request<Page>(`/list/${type}/${list}?${params}`)
  },
  genres: (type: MediaType) => request<Genre[]>(`/genres/${type}`),
  search: (q: string, page: number) =>
    request<SearchPage>(`/search?${new URLSearchParams({ q, page: String(page) })}`),
  title: (type: MediaType, id: number) => request<Details>(`/title/${type}/${id}`),
  season: (id: number, n: number) => request<SeasonDetails>(`/title/tv/${id}/season/${n}`),
  person: (id: number) => request<Person>(`/person/${id}`),
  /** Intro, recap and credits from public skip databases; empty when nothing is known (never guessed). */
  segments: (m: SegmentMedia, duration: number) => {
    const params = new URLSearchParams({ duration: String(Math.round(duration)) })
    if (m.s !== undefined) params.set('season', String(m.s))
    if (m.e !== undefined) params.set('episode', String(m.e))
    return request<{ segments: Segment[]; sources: string[]; learned?: LearnedIntro | null; learned_credits?: LearnedCredits | null }>(`/segments/${m.type}/${m.id}?${params}`)
  },
  /** Subtitles for a movie or an episode, best first: the wanted language, then the fallback (plus a translated one
   * when the wanted language is missing). `torrent`/`file` add the text tracks inside that torrent's video file. */
  subtitles: (m: SegmentMedia, o: { lang: string; fallback?: string; torrent?: string; file?: number }) => {
    const params = new URLSearchParams({ lang: o.lang })
    if (m.s !== undefined) params.set('s', String(m.s))
    if (m.e !== undefined) params.set('e', String(m.e))
    if (o.fallback) params.set('fallback', o.fallback)
    if (o.torrent) params.set('torrent', o.torrent)
    if (o.file !== undefined) params.set('file', String(o.file))
    // not through request(): its own "lang" (the UI locale) would replace the wanted subtitle language
    return fetch(`/api/subtitles/${m.type}/${m.id}?${params}`).then((r) => {
      if (!r.ok) throw new ApiError(r.status, r.statusText)
      return r.json() as Promise<{ tracks: SubtitleTrack[] }>
    })
  },
  /** The local speech model that writes subtitles from the sound (Windows app). */
  speechStatus: () => request<SpeechStatus>('/speech/status'),
  /** Uses a model; what is missing for it is downloaded first. */
  speechUse: (model: SpeechModel['id']) =>
    request<SpeechStatus>('/speech/model', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ model }) }),
  speechRemove: (model: SpeechModel['id']) => request<SpeechStatus>(`/speech/model/${model}`, { method: 'DELETE' }),
  speechCancel: () => request<SpeechStatus>('/speech/download', { method: 'DELETE' }),
  subtitleSettings: () => request<SubtitleSettings>('/subtitles/settings'),
  subtitleSettingsPut: (s: SubtitleSettingsPut) =>
    request<SubtitleSettings>('/subtitles/settings', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(s) }),
  /** Learn this episode's intro from its sound in the background (PC only; nothing is sent anywhere). */
  introLearn: (m: { type: MediaType; id: number; season: number; episode: number; stream?: string; torrent?: string; file?: number; duration?: number; known_intro?: boolean; known_credits?: boolean }) =>
    request<{ state: 'off' | 'known' | 'printed' | 'unavailable' | 'running' | 'started' }>('/intro/learn', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(m),
    }),
  introStatus: () => request<IntroLearnStatus>('/intro/learn'),
  /** The player left: stops the job of this episode. */
  introStop: (type: MediaType, id: number, season: number, episode: number) =>
    request<void>(`/intro/learn?${new URLSearchParams({ type, id: String(id), season: String(season), episode: String(episode) })}`, {
      method: 'DELETE',
      keepalive: true,
    }),
  introSettings: () => request<IntroLearnSettings>('/intro/settings'),
  introSettingsPut: (s: { enabled: boolean }) =>
    request<IntroLearnSettings>('/intro/settings', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(s),
    }),
  caps: () => request<Caps>('/caps'),
  scan: (type: MediaType, id: number, s: number, e: number) =>
    request<Scan>(`/scan/${type}/${id}${episodeQuery(type, s, e)}`),
  /**
   * Starts a scan (or returns the running / still fresh one). `provider` re-scans a single provider.
   * `stopAt`: halt (state `paused`) once two sources are found and the best reaches this height.
   */
  scanStart: (
    type: MediaType,
    id: number,
    s: number,
    e: number,
    opts: { force?: boolean; provider?: string; watchlyServer?: string; stopAt?: StopAt } = {},
  ) => {
    const params = new URLSearchParams(episodeQuery(type, s, e))
    if (opts.force) params.set('force', '1')
    if (opts.force && opts.provider) params.set('provider', opts.provider)
    if (opts.watchlyServer) params.set('watchly_server', opts.watchlyServer)
    if (opts.stopAt) params.set('stop_at', String(opts.stopAt))
    const qs = params.toString()
    return request<Scan>(`/scan/${type}/${id}${qs ? `?${qs}` : ''}`, { method: 'POST' })
  },
  /**
   * Goes on with a `paused` or `cancelled` scan: the next wave of providers, or with `all` every one left
   * (`pending`, or `scan_cancelled` after a cancel). Finished ones stay.
   */
  scanMore: (type: MediaType, id: number, s: number, e: number, all = false) => {
    const params = new URLSearchParams(episodeQuery(type, s, e))
    params.set('more', all ? 'all' : '1')
    return request<Scan>(`/scan/${type}/${id}?${params}`, { method: 'POST' })
  },
  /** Stops the running scan (its pages close) and returns it as it stands: `cancelled`, never reused by `scanStart`. */
  scanCancel: (type: MediaType, id: number, s: number, e: number) =>
    request<Scan>(`/scan/${type}/${id}${episodeQuery(type, s, e)}`, { method: 'DELETE', keepalive: true }),
  settings: () => request<Settings>('/settings'),
  settingsPut: (settings: Settings) =>
    request<void>('/settings', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(settings),
    }),
  providers: () => request<ProviderInfo[]>('/providers'),
  prefetch: (streamId: string, variant: number, from: number) =>
    request<void>(
      `/stream/${encodeURIComponent(streamId)}/prefetch?variant=${variant}&from=${Math.max(0, Math.floor(from))}`,
      { method: 'POST' },
    ),
  buffer: (streamId: string) => request<BufferState>(`/stream/${encodeURIComponent(streamId)}/buffer`),
  /** Stops the prefetch of a stream and frees its cache; the stream itself stays playable. */
  streamRelease: (streamId: string) =>
    request<void>(`/stream/${encodeURIComponent(streamId)}`, { method: 'DELETE', keepalive: true }),
  progress: (type: MediaType, id: number) => request<Progress[]>(`/progress/${type}/${id}`),
  /** keepalive: also delivered when the page is being closed. */
  progressPut: (type: MediaType, id: number, s: number, e: number, body: WatchMeta & { position: number; duration: number }) =>
    queued(`progress:${type}:${id}:${s}:${e}`, `/progress/${type}/${id}${episodeQuery(type, s, e)}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...body, item: toItem(body.item) }),
      keepalive: true,
    }),
  markWatched: (type: MediaType, id: number, s: number, e: number, meta: WatchMeta) =>
    queued(`watched:${type}:${id}:${s}:${e}`, `/watched/${type}/${id}${episodeQuery(type, s, e)}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...meta, item: toItem(meta.item) }),
    }),
  markUnwatched: (type: MediaType, id: number, s: number, e: number) =>
    queued(`watched:${type}:${id}:${s}:${e}`, `/watched/${type}/${id}${episodeQuery(type, s, e)}`, { method: 'DELETE' }),
  /** A movie, a whole season (`s`) or a whole series (no `s`), watched / not watched. */
  markScope: (type: MediaType, id: number, s: number | undefined, watched: boolean, meta: WatchMeta) =>
    queued(`watched:${type}:${id}:${s ?? 'all'}`, `/watched/${type}/${id}${type === 'tv' && s !== undefined ? `?s=${s}` : ''}`, {
      method: watched ? 'PUT' : 'DELETE',
      headers: { 'Content-Type': 'application/json' },
      body: watched ? JSON.stringify({ ...meta, item: toItem(meta.item) }) : undefined,
    }),
  continueList: () => request<ContinueEntry[]>('/continue'),
  continueHide: (type: MediaType, id: number) => request<void>(`/continue/${type}/${id}`, { method: 'DELETE' }),
  history: () => request<HistoryEntry[]>('/history'),
  historyDelete: (entry: number) => request<void>(`/history/${entry}`, { method: 'DELETE' }),
  historyClear: () => request<void>('/history', { method: 'DELETE' }),
  /** Every history entry; `since` = unix ms. */
  historyStats: (since?: number) => request<HistoryAll>(`/history/stats${since ? `?since=${since}` : ''}`),
  historySettings: () => request<HistorySettings>('/history/settings'),
  historySettingsSave: (s: HistorySettings) =>
    request<void>('/history/settings', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(s),
    }),
  newEpisodes: () => request<NewEpisode[]>('/new-episodes'),
  watchlist: () => request<Item[]>('/watchlist'),
  watchlistAdd: (item: Item) =>
    queued(`wl:${item.type}:${item.id}`, `/watchlist/${item.type}/${item.id}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(toItem(item)),
    }),
  watchlistRemove: (type: MediaType, id: number) =>
    queued(`wl:${type}:${id}`, `/watchlist/${type}/${id}`, { method: 'DELETE' }),
  likes: () => request<Item[]>('/likes'),
  likeAdd: (item: Item) =>
    queued(`like:${item.type}:${item.id}`, `/likes/${item.type}/${item.id}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(toItem(item)),
    }),
  likeRemove: (type: MediaType, id: number) => queued(`like:${type}:${id}`, `/likes/${type}/${id}`, { method: 'DELETE' }),
  /** "Kein Interesse": titles never recommended again (similar ones rank lower), newest first; synced like likes. */
  dismissed: () => request<Item[]>('/dismissed'),
  dismiss: (item: Item) =>
    queued(`dismiss:${item.type}:${item.id}`, `/dismissed/${item.type}/${item.id}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(toItem(item)),
    }),
  undismiss: (type: MediaType, id: number) =>
    queued(`dismiss:${type}:${id}`, `/dismissed/${type}/${id}`, { method: 'DELETE' }),
  /** `refresh`: a new draw of "For you" (any number but 0); the server keeps it for later requests without one. */
  recommendations: (type?: MediaType, refresh?: number) => {
    const q = new URLSearchParams()
    if (type) q.set('type', type)
    if (refresh) q.set('refresh', String(refresh))
    const s = q.toString()
    return request<Recommendations>(`/recommendations${s ? `?${s}` : ''}`)
  },
}

function episodeQuery(type: MediaType, s: number, e: number): string {
  return type === 'tv' ? `?s=${s}&e=${e}` : ''
}

/** A single file must not be named `.m3u8`: Chromium goes by the name and fails to parse it. */
export function streamUrl(streamId: string, kind: 'hls' | 'mp4' = 'hls'): string {
  return `/api/stream/${encodeURIComponent(streamId)}/${kind === 'mp4' ? 'file' : 'master.m3u8'}`
}

/** Strip Details down to the plain Item shape the watchlist stores. */
export function toItem(x: Item): Item {
  return {
    id: x.id,
    type: x.type,
    title: x.title,
    year: x.year,
    poster: x.poster,
    backdrop: x.backdrop,
    rating: x.rating,
    overview: x.overview,
  }
}

export function isMediaType(v: string | undefined): v is MediaType {
  return v === 'movie' || v === 'tv'
}

export function titlePath(item: Pick<Item, 'type' | 'id'>): string {
  return `/titel/${item.type}/${item.id}`
}

/** "Play" without choosing an episode: a series continues where you left off (the player resolves it). */
export function playStartPath(item: Pick<Item, 'type' | 'id'>): string {
  return `/play/${item.type}/${item.id}`
}

export function playPath(type: MediaType, id: number, s?: number, e?: number): string {
  return type === 'tv' ? `/play/tv/${id}?s=${s ?? 1}&e=${e ?? 1}` : `/play/movie/${id}`
}
