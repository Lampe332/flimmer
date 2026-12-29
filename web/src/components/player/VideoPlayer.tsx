import Hls from 'hls.js'
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
} from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { useNavigate } from 'react-router'
import { api, streamUrl, type Segment, type SegmentKind, type SegmentMedia, type Variant } from '../../lib/api'
import { getLang, t as i18nT, useI18n, type Key, type T } from '../../i18n'
import { formatBitrate, formatClock, formatHeight, langCode, trackLabel, uniqueLabels } from '../../lib/format'
import { variantIndex } from '../../lib/pick'
import { playUrl, subtitleUrl, torrentApi, type AudioInfo, type SubtitleInfo } from '../../lib/torrents'
import { getVolume, recallAudioDelay, rememberAudioDelay, setVolume, type VolumePref } from '../../lib/storage'
import { PLAYER_KEYS } from '../../lib/keys'
import { getPrefs, matchesLang, setPrefs, usePrefs } from '../../lib/prefs'
import { IS_ANDROID_APP, TABLET_MQ, useCoarse, useIsPhone } from '../../lib/platform'
import Icon from '../Icon'
import { Flicker } from '../States'
import TouchControls, { TOUCH_HIDE_MS } from './TouchControls'
import type { MenuId } from './TouchControls'
import SubtitleLayer from './SubtitleLayer'
import EpisodeDrawer, { type EpisodeChoice } from './EpisodeDrawer'
import SeekPicture, { useSeekPreview } from './SeekPreview'
import { chooseSubtitle, cuesToVtt, parseSubtitleFile, countSubtitleBlocks, parseVtt, readRejected, readSubMemory, rememberSub, saveRejected, type Cue, type SubCandidate } from './subtitles'
import type { SubMenu } from './PlayerSettings'
import { useMediaSession } from './mediaSession'
import { askStillWatching, autoChain, noteAutoNext, resetAutoChain } from './stillWatching'
import './skip.css'
import { rememberSpeech, runSpeech, speechWanted, type SpeechFault, type SpeechStore } from './speechSubs'
import TracksPanel, { groupByLanguage } from './TracksPanel'
import PlayerSettings, { audioDelayLabel, clampSpeed, speedLabel } from './PlayerSettings'
import { AUDIO_DELAY_MIN, AUDIO_DELAY_STEP, getTuning, setTitleKey, setTuning, usePlayerTuning, useTuning } from './tuning'

/** A subtitle pick (also "off") holds for all episodes. Videos on this PC have no title id, their file name carries the episode. */
const pickKey = (title: string) => (title.startsWith('local:') ? title.replace(/-s\d+e\d+$/i, '') : title)

type Props = {
  streamId: string
  /** "mp4" = single file, played natively without hls.js and without prefetch. */
  kind?: 'hls' | 'mp4'
  /** Variants as the server lists them (best first); needed to address the prefetch. */
  variants: Variant[]
  title: string
  /** Poster or backdrop for the system's media overlay. */
  artwork?: string | null
  subtitle?: string
  /** Second to start from, e.g. after switching the source mid-film. */
  startAt: number
  onTime: (seconds: number) => void
  /** A seek started: the spot the user wants, also before any picture plays there (a source switch goes on from it). */
  onSeek?: (seconds: number) => void
  /** The upstream stopped serving this stream (HTTP 410). */
  onExpired: () => void
  /** Told when the source stalls for a while ("slow source") and again when that is over. */
  onSlow?: (slow: boolean) => void
  next?: { label: string; name?: string; still?: string | null; go: () => void }
  /** Where the back button goes without app history (the title page). */
  backTo?: string
  /** Called with the position to remember: every 10 s while playing, on pause, seek, end and when leaving. */
  onSave?: (seconds: number, duration: number, paused: boolean) => void
  /** Saved position this playback resumed from; shows "Fortgesetzt bei …" with a restart button. */
  resumeHint?: number
  onHintDone?: () => void
  /** One-click way out when this source fails, e.g. "Andere Quelle". */
  fallback?: { label: string; run: () => void }
  /** Plays a torrent file instead of a provider stream (`streamId` is then only the component's identity). */
  torrent?: TorrentSource
  /** An MP4 in the PC library has no provider session to prefetch or release. */
  localFile?: { url: string; englishVtt?: string; burnedInSubtitles?: boolean }
  /** The system's media overlay shows only "Flimmer"; the media keys keep working. */
  discreet?: boolean
  /** Provider id of the running source: the sound shift is remembered per title and source. Without it nothing is kept. */
  sourceKey?: string
  watchlyCaption?: string
  /** Film or episode for the skip buttons (intro, recap, credits); without it none are shown. */
  media?: SegmentMedia
  /** Series: the episode drawer in the picture. */
  episodes?: EpisodeChoice
}

/** Film or episode as the address names it (the same in every language), for the remembered sound shift. */
function titleId(): string {
  const q = new URLSearchParams(window.location.search)
  return `${window.location.pathname}|${q.get('s') ?? ''}|${q.get('e') ?? ''}`
}

/**
 * A torrent file as /playinfo describes it. "direct": the file itself, seekable natively. "transcode": ffmpeg fMP4,
 * not seekable; the player reloads `play?t=` on a seek and adds that offset to the element's clock.
 */
type TorrentSource = {
  id: string
  file: number
  mode: 'direct' | 'transcode'
  duration: number | null
  copyVideo: boolean
  audio: AudioInfo[]
  /** Track to start with (saved audio language, else the file's default). */
  defaultAudio: number
  /** Text tracks are served as WebVTT (`/subtitle`); image subtitles are left out. */
  subtitles: SubtitleInfo[]
  /** Calm state line for the bar, e.g. "Lädt von 34 Quellen · 12 MB/s". */
  status?: string
}

type Option = { id: number; label: string; hint?: string }
/** Key steps for the speed, and how long the card in the middle of the picture stays (longer with a sentence to read). */
const SPEED_KEY_STEP = 0.25
const HUD_MS = 600
const HUD_NOTE_MS = 2200
/** Volume card (wheel and arrow keys): gone about a second after the last step. */
const HUD_VOL_MS = 1000
/** A playlist track; its label is built at render time so it follows the UI language. */
type TrackRef = { id: number; lang: string | null; name: string | null; source?: string; forced?: boolean; hi?: boolean; release?: string | null; url?: string }
/** Subtitles from the server list get ids from here up; lower ids are the stream's own (hls.js index, torrent track). */
const EXT_SUB = 1000
/** Tracks added while watching: a translation of the chosen track, a file from this device. */
const TRANS_SUB = 4000
const LOCAL_SUB = 6000
/** Subtitles the local speech model writes while the video plays. */
const WATCHLY_SUB = 7999
const SPEECH_SUB = 8000
const SPEECH_FAULT = { audio: 'sub.liveAudio', translate: 'sub.liveTranslate', model: 'sub.liveModel' } as const
/** What a "does not fit" is remembered by: the file's address, else the stream's own index. */
const subKey = (t: TrackRef) => t.url ?? `own:${t.id}`
const SOURCE_NAMES: Record<string, string> = { opensubtitles: 'OpenSubtitles', podnapisi: 'Podnapisi', subdl: 'SubDL', addic7ed: 'Addic7ed' }
const toCandidate = (t: TrackRef): SubCandidate => ({ id: t.id, lang: langCode(t.lang)?.toLowerCase() ?? null, source: t.source ?? 'hls', forced: t.forced, hi: t.hi })

/** Start guess for Auto before the first segment is measured (hls.js default: 500 kbit/s = the smallest variant). */
const AUTO_START_BPS = 8_000_000

/** The variant to start at for a remembered quality: the tallest up to that height, else the smallest; -1 = Auto. */
function levelFor(levels: { height: number; bitrate: number }[], height: number): number {
  if (height <= 0) return -1
  const known = levels.map((l, i) => ({ h: l.height, b: l.bitrate, i })).filter((l) => l.h > 0)
  const fit = known.filter((l) => l.h <= height)
  // the tallest that fits (best bitrate first); nothing fits: the smallest there is
  const pool = fit.length > 0 ? fit.sort((a, z) => z.h - a.h || z.b - a.b) : known.sort((a, z) => a.h - z.h || z.b - a.b)
  return pool[0]?.i ?? -1
}

/** iOS Safari ignores video.volume (only muting works); everything Chromium-based honours it. */
const CAN_SET_VOLUME = (() => {
  try {
    const probe = document.createElement('video')
    probe.volume = 0.5
    return probe.volume === 0.5
  } catch {
    return true
  }
})()
const NARROW = '(max-width: 760px)'

/** True while the viewport is phone-sized: the speaker then opens the slider instead of muting. */
function useNarrow(): boolean {
  const [narrow, setNarrow] = useState(() => window.matchMedia(NARROW).matches)
  useEffect(() => {
    const mq = window.matchMedia(NARROW)
    const on = () => setNarrow(mq.matches)
    mq.addEventListener('change', on)
    return () => mq.removeEventListener('change', on)
  }, [])
  return narrow
}

/** Slim slider: a 3px line in the bar, with a hit area as tall as the buttons. */
function VolumeRange({ value, onChange, t }: { value: number; onChange: (v: number) => void; t: T }) {
  return (
    <input
      type="range"
      className="vp-range"
      min={0}
      max={1}
      step={0.05}
      value={value}
      onChange={(e) => onChange(Number(e.target.value))}
      aria-label={t('vp.volume')}
      aria-valuetext={t('vp.percent', { n: Math.round(value * 100) })}
      style={{ '--fill': `${value * 100}%` } as CSSProperties}
    />
  )
}

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v))
const IDLE_MS = 2800
/** How long the controls stay after the last move: the setting, else 2.8 s with a mouse and 5 s by touch. */
const hideAfter = (touch: boolean) => {
  const s = getPrefs().hideControls
  return s > 0 ? s * 1000 : touch ? TOUCH_HIDE_MS : IDLE_MS
}
/** The mouse outlives a player (the next episode mounts a new one under it): where it is, the spot its next move is
 *  measured from, and whether it has rested long enough to be hidden. Only a real move brings the cursor back, not a
 *  key, a pause, a menu or the bar. */
const mouse = { at: { x: -99, y: -99 }, spot: { x: -99, y: -99 }, still: false }
/** The Windows app hides the cursor itself too (desktop/src/cursor.rs): Chromium ignores `cursor: none` under a resting
 *  mouse while the window is not the active one. Text, not an object: that would fail in Tauri's own listener. */
let told = false
const tellApp = (hide: boolean) => {
  if (hide === told) return
  told = hide
  ;(window as { chrome?: { webview?: { postMessage: (m: string) => void } } }).chrome?.webview?.postMessage(hide ? 'cursor:hide' : 'cursor:show')
}
/** Mouse wheel: one step per notch at most this often (a trackpad sends many small events). */
const WHEEL_MS = 180
const SAVE_EVERY_MS = 10_000
/** How often a playing film tells the server where it is (the preload window follows). */
const PREFETCH_REPORT_MS = 8000
/** Credits shortcut: offer the next episode this many seconds before the end. */
const UP_NEXT_S = 30
/** Phone player: the countdown starts this many seconds before the end (Seanime Mobile AUTO_NEXT_SECONDS). */
const PHONE_NEXT_S = 5
const HINT_MS = 8000
/** Seconds a provider stream may stand still while it should play before the error card comes. */
const STALL_S = 15
/** Seconds of spinner without progress before the player says so and offers another source. */
const SLOW_S = 5
/** The box that goes fullscreen: it stays in place when the next episode or another source replaces this player. */
const fullHost = (el: HTMLElement | null) => el?.closest<HTMLElement>('.player-shell') ?? el

/** A second click within this time is a double click (fullscreen), so the first one must not toggle playback. */
const DBL_MS = 240

/** Shortcut overview (shared with the help page). */
const KEYS = [
  ...PLAYER_KEYS.slice(0, -1),
  { id: 'episodes', keys: 'E', what: 'player.keyEpisodes' as Key },
  { id: 'skip', keys: 'S', what: 'vp.keySkip' as Key },
  { id: 'pip', keys: 'P', what: 'player.pip' as Key },
  { id: 'vivid', keys: 'V', what: 'vp.keyVivid' as Key },
  ...PLAYER_KEYS.slice(-1),
]

/** A stack of episodes with a play mark. */
function EpisodesIcon() {
  return (
    <svg width={24} height={24} viewBox="0 0 24 24" aria-hidden="true" focusable="false" fill="none" stroke="currentColor" strokeWidth={1.9} strokeLinecap="round" strokeLinejoin="round">
      <path d="M7 4h12a2 2 0 0 1 2 2v9" />
      <rect x="3" y="8" width="14" height="12" rx="2" />
      <path d="M8.6 11.6v4.8l4-2.4Z" fill="currentColor" stroke="none" />
    </svg>
  )
}

function PipIcon() {
  return (
    <svg width={24} height={24} viewBox="0 0 24 24" aria-hidden="true" focusable="false" fill="none" stroke="currentColor" strokeWidth={1.9} strokeLinecap="round" strokeLinejoin="round">
      <path d="M21 11V7a2 2 0 0 0-2-2H5a2 2 0 0 0-2 2v10a2 2 0 0 0 2 2h5" />
      <rect x="13" y="14" width="8" height="6" rx="1.2" fill="currentColor" stroke="none" />
    </svg>
  )
}
const SKIP_LABEL: Record<SegmentKind, Key> = { intro: 'vp.skipIntro', recap: 'vp.skipRecap', credits: 'vp.skipCredits' }
type Fatal = 'vp.streamLoad' | 'api.offline' | 'vp.noData' | 'vp.cantPlay' | 'vp.browserCant'

export default function VideoPlayer({
  streamId,
  kind,
  variants,
  title,
  artwork,
  subtitle,
  startAt,
  onTime,
  onSeek,
  onExpired,
  onSlow,
  next,
  backTo,
  episodes,
  onSave,
  resumeHint,
  onHintDone,
  fallback,
  torrent,
  localFile,
  discreet,
  sourceKey,
  watchlyCaption,
  media,
}: Props) {
  const wrap = useRef<HTMLDivElement>(null)
  const video = useRef<HTMLVideoElement>(null)
  const bar = useRef<HTMLDivElement>(null)
  const hlsRef = useRef<Hls | null>(null)
  const pokeRef = useRef<() => void>(() => undefined)
  const qc = useQueryClient()
  const skipRef = useRef<(() => void) | null>(null)

  const [playing, setPlaying] = useState(false)
  const [waiting, setWaiting] = useState(true)
  const [started, setStarted] = useState(false)
  const [ended, setEnded] = useState(false)
  const endedRef = useRef(false)
  endedRef.current = ended
  const [fatal, setFatal] = useState<Fatal | null>(null)
  const [time, setTime] = useState(startAt)
  const [duration, setDuration] = useState(0)
  const [buffered, setBuffered] = useState<[number, number][]>([])
  // Clock and buffer live in refs; the state follows them only while the bar is shown (caught up when it comes back).
  const timeRef = useRef(startAt)
  const bufRef = useRef<[number, number][]>([])
  const hiddenRef = useRef(false)
  // the second the clock shows right now, so `timeupdate` only sets state when that second changes
  const shownRef = useRef(startAt)
  shownRef.current = time
  // skip segments shown as a pill: while the bar is hidden the clock re-renders only when it crosses one's edge
  const segListRef = useRef<{ start: number; end: number }[]>([])
  const segIdxRef = useRef(-1)
  const setTimeNow = useCallback((at: number) => {
    timeRef.current = at
    setTime(at)
    const d = pos.current.duration
    setTail(d > 0 && d - at <= (coarseRef.current ? PHONE_NEXT_S : UP_NEXT_S))
  }, [])
  /** Inside the "Nächste Folge" window: kept apart from the clock, which does not render while the bar is hidden. */
  const [tail, setTailState] = useState(false)
  // timeupdate fires four times a second: only a real change of `tail` may queue a render
  const tailRef = useRef(false)
  const setTail = (v: boolean) => {
    if (tailRef.current === v) return
    tailRef.current = v
    setTailState(v)
  }
  const [slow, setSlow] = useState(false)
  useEffect(() => {
    if (!slow) return
    onSlow?.(true)
    return () => onSlow?.(false)
  }, [slow, onSlow])
  const [vol, setVol] = useState<VolumePref>(getVolume)
  const [fullscreen, setFullscreen] = useState(false)
  const [levels, setLevels] = useState<Option[]>([])
  const [level, setLevel] = useState(-1)
  const [activeLevel, setActiveLevel] = useState(-1)
  const [audios, setAudios] = useState<TrackRef[]>([])
  const [audio, setAudio] = useState(-1)
  const [ownSubs, setOwnSubs] = useState<TrackRef[]>(() =>
    localFile?.englishVtt ? [{ id: 0, lang: 'en', name: null, source: 'file', url: localFile.englishVtt }] : [],
  )
  const [sub, setSub] = useState(-1)
  const [menu, setMenu] = useState<MenuId | null>(null)
  const [hintGone, setHintGone] = useState(false)
  /** Phones: the slider is folded into the speaker until a tap opens it. */
  const [volOpen, setVolOpen] = useState(false)
  const volBox = useRef<HTMLDivElement>(null)
  const { t } = useI18n()
  const [idle, setIdle] = useState(false)
  const [hover, setHover] = useState<number | null>(null)
  const [epsOpen, setEpsOpen] = useState(false)
  const navigate = useNavigate()
  const hasEpisodes = useRef(false)
  hasEpisodes.current = !!episodes
  const [scrub, setScrub] = useState<number | null>(null)
  const [prefetching, setPrefetching] = useState(false)
  const [help, setHelp] = useState(false)
  // sound delay and speed keys: a short card in the middle of the picture with the new value
  const tuning = useTuning()
  const [hud, setHud] = useState<{ kind: 'audio' | 'speed' | 'volume'; blocked: boolean } | null>(null)
  const hudTimer = useRef(0)
  const flashHud = useCallback((kind: 'audio' | 'speed' | 'volume', blocked = false, long = blocked) => {
    setHud({ kind, blocked })
    window.clearTimeout(hudTimer.current)
    hudTimer.current = window.setTimeout(() => setHud(null), long ? HUD_NOTE_MS : kind === 'volume' ? HUD_VOL_MS : HUD_MS)
  }, [])
  useEffect(() => () => window.clearTimeout(hudTimer.current), [])
  const narrow = useNarrow()
  /** A finger is the pointer: TouchControls replace the bars (desktop with a mouse keeps its own). */
  // the phone layout gets them too, so a narrow window behaves like the phone
  const fingerPointer = useCoarse()
  const phoneLayout = useIsPhone()
  const coarse = fingerPointer || phoneLayout
  const coarseRef = useRef(coarse)
  coarseRef.current = coarse

  // Latest callbacks/props for the long-lived listeners below.
  const live = useRef({ onTime, onSeek, onExpired, onSave, variants, startAt })
  live.current = { onTime, onSeek, onExpired, onSave, variants, startAt: live.current.startAt }

  // ---- torrent playback: absolute time = start of the current ffmpeg stream + the element's own clock ----
  const tor = useRef(torrent)
  tor.current = torrent
  const offset = useRef(0)
  /** `adelay`: negative sound shift (ms) the current stream was loaded with; it needs ffmpeg. */
  const tState = useRef<{ mode: 'direct' | 'transcode'; audio: number | null; h264: boolean; adelay: number }>({
    mode: torrent?.mode ?? 'direct',
    audio: null,
    h264: false,
    adelay: 0,
  })
  const pendingSeek = useRef<number | null>(null)
  const seekTimer = useRef<number | undefined>(undefined)
  /** Position in the whole video, also while a transcoded seek is still loading. */
  const nowAt = useCallback(() => pendingSeek.current ?? Math.max(0, offset.current + (video.current?.currentTime ?? 0)), [])
  const isTranscode = () => !!tor.current && (tState.current.mode === 'transcode' || tState.current.adelay < 0)
  /** File time of the current ffmpeg stream's first frame (subtitle cues are moved by it). */
  const [tStart, setTStart] = useState(0)
  const loadSeq = useRef(0)
  /**
   * (Re)loads the torrent stream at `at` seconds; keeps playing if it was playing. A transcoded stream asks
   * `/seek` first: a copied video starts at the keyframe before `at`, and that real start becomes the offset.
   * `exact` (a skip): a keyframe more than a second early is not taken, this load re-encodes from `at` instead.
   */
  const loadTorrent = useCallback((at: number, autoplay?: boolean, exact?: boolean) => {
    const el = video.current
    const src = tor.current
    if (!el || !src) return
    const s = tState.current
    s.adelay = Math.min(0, getTuning().audioDelay)
    const direct = s.mode === 'direct' && s.adelay === 0
    const play = autoplay ?? (!el.paused && !el.ended)
    const seq = ++loadSeq.current
    const open = (t: number, start: number, h264 = s.h264) => {
      if (seq !== loadSeq.current) return
      offset.current = direct ? 0 : Math.max(0, start)
      setTStart(offset.current)
      el.src = playUrl(src.id, src.file, direct ? {} : { t, audio: s.audio, h264, adelay: s.adelay })
      if (direct && at > 0) el.addEventListener('loadedmetadata', () => (el.currentTime = at), { once: true })
      if (play) void el.play().catch(() => undefined)
    }
    setTimeNow(at)
    if (direct || at <= 0) return open(at, at)
    pendingSeek.current = at
    const done = () => {
      if (seq === loadSeq.current) pendingSeek.current = null
    }
    // A failed /seek is asked once more instead of guessing the offset; only a second failure falls back to `at`.
    const ask = (h264 = s.h264) => torrentApi.seek(src.id, src.file, at, h264)
    ask()
      .catch(() => (seq === loadSeq.current ? ask() : Promise.reject(new Error('stale'))))
      .then((r) =>
        exact && !s.h264 && r.start < at - 1 ? ask(true).then((x) => (done(), open(x.t, x.start, true))) : (done(), open(r.t, r.start)),
      )
      .catch(() => (done(), open(at, at)))
  }, [])

  // Sound earlier: the server does it, so the stream reloads at the spot 400 ms after the last change; sound later
  // stays on the DelayNode. Torrents and local files: ffmpeg trims the audio. Online HLS: the proxy puts the picture
  // later (`?ad=`), when `/shift` says this stream can; else the value goes back to 0.
  const earlyTimer = useRef<number | undefined>(undefined)
  const hasTorrent = !!torrent
  const hlsOnline = !hasTorrent && !localFile && kind !== 'mp4' && Hls.isSupported()
  const shiftProbe = useQuery({
    queryKey: ['shift', streamId],
    queryFn: async () => {
      const res = await fetch(streamUrl(streamId).replace(/master\.m3u8$/, 'shift'))
      return res.ok ? ((await res.json()) as { audio_early?: boolean }).audio_early === true : false
    },
    enabled: hlsOnline,
    staleTime: Infinity,
    retry: false,
  })
  /** Online source: can the sound come earlier? `undefined` while the server is still asked. */
  const shiftOk = !hlsOnline || shiftProbe.isError ? false : shiftProbe.data
  const canEarlier = hasTorrent || shiftOk === true
  const canEarlierRef = useRef(canEarlier)
  canEarlierRef.current = canEarlier
  /** Online HLS: the shift (ms, 0 or below) the running stream was loaded with. */
  const applied = useRef(0)
  /** Set right before the same stream is loaded again (other shift): where it picks up. */
  const reloadAt = useRef<{ at: number; play: boolean } | null>(null)
  const [reloads, setReloads] = useState(0)
  /** Title and source the current sound shift belongs to (null: it is not remembered). */
  const bound = useRef<{ title: string; source: string; key: string } | null>(null)
  /** A remembered shift was set at the start: shown once playback runs. */
  const announce = useRef(false)
  // the address names the title (film or episode) from the first render on; the shown title text arrives later
  const titleKey = titleId()
  useEffect(() => {
    window.clearTimeout(earlyTimer.current)
    if (!hasTorrent) {
      if (shiftOk === undefined) return
      if (!shiftOk && getTuning().audioDelay < 0) setTuning({ audioDelay: 0 })
      const want = () => (shiftOk ? Math.min(0, getTuning().audioDelay) : 0)
      if (want() === applied.current) return
      earlyTimer.current = window.setTimeout(() => {
        const el = video.current
        if (!el || want() === applied.current) return
        reloadAt.current = { at: nowAt(), play: !el.ended && (!el.paused || !pos.current.played) }
        setReloads((n) => n + 1)
      }, 400)
      return () => window.clearTimeout(earlyTimer.current)
    }
    if (Math.min(0, tuning.audioDelay) === tState.current.adelay) return
    earlyTimer.current = window.setTimeout(() => {
      if (Math.min(0, getTuning().audioDelay) !== tState.current.adelay) loadTorrent(nowAt())
    }, 400)
    return () => window.clearTimeout(earlyTimer.current)
  }, [tuning.audioDelay, hasTorrent, shiftOk, loadTorrent, nowAt])

  /** Early `ended` events reloaded at the spot (at most 2 before the error card). */
  const endRetries = useRef({ n: 0, at: 0 })

  // ---- progress saving: only once playback really ran, from the last known position ----
  const pos = useRef({ time: startAt, duration: 0, played: false })
  const isPlaying = useRef(playing)
  isPlaying.current = playing
  const save = useCallback(() => {
    const p = pos.current
    if (p.played && p.duration > 0) live.current.onSave?.(p.time, p.duration, !isPlaying.current)
  }, [])
  useEffect(() => {
    const onHide = () => {
      if (document.visibilityState === 'hidden') save()
    }
    window.addEventListener('pagehide', save)
    // Sent by the desktop app right before it closes the window (WebView2 does not fire pagehide then).
    window.addEventListener('flimmer:beforeclose', save)
    document.addEventListener('visibilitychange', onHide)
    return () => {
      window.removeEventListener('pagehide', save)
      window.removeEventListener('flimmer:beforeclose', save)
      document.removeEventListener('visibilitychange', onHide)
      save()
    }
  }, [save])
  useEffect(() => {
    // Pausing saves at once: the other devices can go on from here.
    if (!playing) return save()
    const t = window.setInterval(save, SAVE_EVERY_MS)
    return () => window.clearInterval(t)
  }, [playing, save])

  // ---- prefetch: ask the server to load ahead from the current position (debounced) ----
  const prefetchTimer = useRef<number | undefined>(undefined)
  const requestPrefetch = useCallback(() => {
    window.clearTimeout(prefetchTimer.current)
    prefetchTimer.current = window.setTimeout(() => {
      const el = video.current
      if (!el || localFile || kind === 'mp4') return
      const hls = hlsRef.current
      const lv = hls ? hls.levels[hls.currentLevel >= 0 ? hls.currentLevel : hls.loadLevel] : undefined
      const index = lv ? variantIndex(live.current.variants, lv.height, lv.bitrate) : 0
      api
        .prefetch(streamId, index, el.currentTime)
        .then(() => {
          setPrefetching(true)
          void qc.invalidateQueries({ queryKey: ['buffer', streamId] })
        })
        .catch(() => setPrefetching(false))
    }, 600)
  }, [streamId, kind, qc, localFile?.url])
  const prefetchRef = useRef(requestPrefetch)
  prefetchRef.current = requestPrefetch
  // while it plays, the server's window follows the position (it deletes what was watched)
  useEffect(() => {
    if (!playing || !prefetching) return
    const t = window.setInterval(() => prefetchRef.current(), PREFETCH_REPORT_MS)
    return () => window.clearInterval(t)
  }, [playing, prefetching])

  const buffer = useQuery({
    queryKey: ['buffer', streamId],
    queryFn: () => api.buffer(streamId),
    enabled: prefetching,
    refetchInterval: (q) => (playing || !q.state.data?.done ? 3000 : false),
    staleTime: 0,
    gcTime: 0,
    retry: false,
  })

  // ---- media pipeline ----
  useEffect(() => {
    const el = video.current
    if (!el) return
    const re = reloadAt.current
    reloadAt.current = null
    const from = re?.at ?? live.current.startAt
    const src = tor.current
    setTuning({ pictureLate: 0 })
    if (src) {
      bound.current = null
      tState.current = { mode: src.mode, audio: null, h264: false, adelay: 0 }
      // The audio language from the settings when the file has it, else the server's pick (the file's default).
      // A direct file plays its first track; another track needs ffmpeg from the start.
      const first = src.audio[0]?.index ?? -1
      const wantAudio = getPrefs().audioLang
      const preferred = wantAudio === 'auto' ? undefined : src.audio.find((a) => matchesLang(a.lang, wantAudio))?.index
      const startAudio = preferred ?? (src.audio.some((a) => a.index === src.defaultAudio) ? src.defaultAudio : first)
      if (src.mode === 'direct' && src.audio.length > 1 && startAudio !== first) {
        tState.current = { mode: 'transcode', audio: startAudio, h264: false, adelay: 0 }
      }
      setAudios(src.audio.map((a) => ({ id: a.index, lang: a.lang, name: a.title })))
      setAudio(startAudio)
      const texts = src.subtitles.filter((x) => x.text)
      // the start pick (settings, remembered choice, server list) is made by the subtitle chooser below
      setOwnSubs(texts.map((x) => ({ id: x.index, lang: x.lang, name: x.title, source: 'embedded', forced: !!x.forced })))
      const onTorrentError = () => {
        const s = tState.current
        const code = el.error?.code
        // Video the browser cannot decode (e.g. HEVC without the system extension): let ffmpeg make H.264 of it.
        if (!s.h264 && src.copyVideo && (code === MediaError.MEDIA_ERR_DECODE || code === MediaError.MEDIA_ERR_SRC_NOT_SUPPORTED)) {
          s.h264 = true
          s.mode = 'transcode'
          loadTorrent(nowAt(), true)
          return
        }
        setFatal('vp.cantPlay')
      }
      el.addEventListener('error', onTorrentError)
      loadTorrent(from, true)
      return () => {
        el.removeEventListener('error', onTorrentError)
        window.clearTimeout(seekTimer.current)
        el.removeAttribute('src')
        el.load()
      }
    }
    // A new stream (not this one loaded again): the sound shift remembered for this title on this source.
    if (!re) {
      setTitleKey(titleKey)
      bound.current = sourceKey ? { title: titleId(), source: sourceKey, key: titleKey } : null
      if (sourceKey) {
        const saved = recallAudioDelay(titleId(), sourceKey)
        setTuning({ audioDelay: saved ?? 0 })
        announce.current = saved !== null
      }
    }
    // Sound earlier = the proxy puts the picture `late` seconds later. hls.js lines a segment up on the track that
    // starts first (fMP4: PassThroughRemuxer syncOnAudio, MPEG-TS: the smaller initPTS), here the sound: the sound
    // keeps the playlist time and the picture of film second T plays at T + late. The offset turns the element's
    // clock back into film time for clock, progress, seeking and (tuning.ts) the subtitle cues.
    const ad = kind !== 'mp4' && Hls.isSupported() ? Math.min(0, getTuning().audioDelay) : 0
    const late = -ad / 1000
    applied.current = ad
    offset.current = -late
    setTuning({ pictureLate: late })
    const url = localFile?.url ?? streamUrl(streamId, kind)
    const keep = re ? { level, audio, sub } : null
    let hls: Hls | null = null
    let mediaRecoveries = 0
    let networkRetries = 0
    let disposed = false
    const playNative = () => {
      applied.current = 0
      offset.current = 0
      setTuning({ pictureLate: 0 })
      el.src = url
      if (from > 0) el.addEventListener('loadedmetadata', () => (el.currentTime = from), { once: true })
      void el.play().catch(() => undefined)
    }
    const onNativeError = () => {
      if (hlsRef.current) return
      if (localFile) return setFatal('vp.cantPlay')
      // A plain <video> cannot tell why loading failed, so ask the server once.
      fetch(url, { method: 'GET', headers: { Range: 'bytes=0-0' } })
        .then((res) => {
          if (disposed) return
          if (res.status === 410) live.current.onExpired()
          else setFatal('vp.streamLoad')
        })
        .catch(() => !disposed && setFatal('api.offline'))
    }

    if (kind === 'mp4') {
      playNative()
    } else if (Hls.isSupported()) {
      // loading starts in MANIFEST_PARSED, once it is known where the picture lands
      // Auto: hls.js guesses 500 kbit/s before the first segment and so starts at the smallest variant; the stream comes
      // through Flimmer's own server (this PC or the home network), so it starts from a realistic guess instead
      const h = new Hls({ autoStartLoad: false, maxBufferLength: 30, backBufferLength: 60, abrEwmaDefaultEstimate: AUTO_START_BPS })
      // Where the picture really lands shows on the first buffered segment: its picture's start against its start in the
      // playlist. hls.js anchors some streams on the picture (the sound then sits earlier and the clock is film time).
      const planned = new Map<number, number>()
      let measured = false
      h.on(Hls.Events.FRAG_LOADING, (_e, data) => {
        if (!measured && data.frag.type === 'main' && typeof data.frag.sn === 'number') planned.set(data.frag.sn, data.frag.start)
      })
      h.on(Hls.Events.FRAG_BUFFERED, (_e, data) => {
        if (measured || data.frag.type !== 'main') return
        measured = true
        const v = (data.frag.elementaryStreams as Record<string, { startPTS: number } | null>).video
        const at = typeof data.frag.sn === 'number' ? planned.get(data.frag.sn) : undefined
        planned.clear()
        if (late <= 0 || !v || at === undefined) return
        const lateNow = v.startPTS - at > late / 2 ? late : 0
        if (offset.current === -lateNow) return
        offset.current = -lateNow
        setTuning({ pictureLate: lateNow })
      })
      hls = h
      hlsRef.current = h
      h.on(Hls.Events.MANIFEST_PARSED, (_e, data) => {
        // Sound in a playlist of its own: the picture segments hold no sound, hls.js lines them up on the picture and
        // puts the sound earlier instead, so the element's clock stays film time. Sound in the same segments: late.
        const split = data.audioTracks.length > 0 && data.audioTracks.every((x) => !!x.url)
        const lateNow = split ? 0 : late
        offset.current = -lateNow
        setTuning({ pictureLate: lateNow })
        // a reload keeps its variant; a new stream starts at the quality picked last (Auto stays Auto)
        const want = keep && keep.level >= 0 && keep.level < h.levels.length ? keep.level : levelFor(h.levels, getPrefs().videoQuality)
        if (want >= 0) {
          h.startLevel = want
          h.loadLevel = want
          setLevel(want)
        }
        // with a late picture the stream starts where the picture starts (no wait for it at second 0)
        h.startLoad(from + lateNow > 0 ? from + lateNow : -1)
        setLevels(
          h.levels
            .map((l, id) => ({ id, height: l.height, bitrate: l.bitrate }))
            .sort((a, z) => z.height - a.height || z.bitrate - a.bitrate)
            .map((l) => ({
              id: l.id,
              label: formatHeight(l.height) ?? formatBitrate(l.bitrate) ?? i18nT('vp.variant', { n: l.id + 1 }),
              hint: l.height ? (formatBitrate(l.bitrate) ?? undefined) : undefined,
            })),
        )
        if (re?.play !== false) void el.play().catch(() => undefined)
      })
      h.on(Hls.Events.LEVEL_SWITCHED, (_e, data) => {
        setActiveLevel(data.level)
        if (el.currentTime > 0 && !el.paused) prefetchRef.current()
      })
      const syncAudio = () => {
        setAudios(h.audioTracks.map((x, id) => ({ id, lang: x.lang ?? null, name: x.name ?? null })))
        setAudio(h.audioTrack)
      }
      const syncSubs = () => {
        setOwnSubs(
          h.subtitleTracks.map((x, id) => ({
            id,
            lang: x.lang ?? null,
            name: x.name ?? null,
            source: 'hls',
            forced: !!x.forced,
            hi: !!x.characteristics?.includes('public.accessibility.describes-music-and-sound'),
          })),
        )
      }
      // State mirrors hls.js itself (no optimistic update), so the menu shows what really plays.
      // Preferred languages from the settings, once per stream; the user's own pick afterwards wins.
      let audioChosen = false
      let subsChosen = false
      h.on(Hls.Events.AUDIO_TRACKS_UPDATED, () => {
        const want = getPrefs().audioLang
        if (!audioChosen && keep) {
          // loaded again: the track that was playing
          if (keep.audio >= 0 && keep.audio < h.audioTracks.length && keep.audio !== h.audioTrack) h.audioTrack = keep.audio
        } else if (!audioChosen && want !== 'auto') {
          const i = h.audioTracks.findIndex((x) => matchesLang(x.lang ?? null, want))
          if (i >= 0 && i !== h.audioTrack) h.audioTrack = i
        }
        audioChosen = true
        syncAudio()
      })
      h.on(Hls.Events.SUBTITLE_TRACKS_UPDATED, () => {
        if (!subsChosen && h.subtitleTracks.length > 0) {
          // A playlist may mark a track as default: the subtitle chooser decides; reloaded, the track that was on.
          // The cues stay "hidden" (SubtitleLayer draws them).
          h.subtitleDisplay = false
          h.subtitleTrack = keep && keep.sub < Math.min(EXT_SUB, h.subtitleTracks.length) ? keep.sub : -1
          subsChosen = true
        }
        syncSubs()
      })
      h.on(Hls.Events.AUDIO_TRACK_SWITCHING, syncAudio)
      h.on(Hls.Events.AUDIO_TRACK_SWITCHED, syncAudio)
      h.on(Hls.Events.SUBTITLE_TRACK_SWITCH, syncSubs)
      h.on(Hls.Events.ERROR, (_e, data) => {
        if (
          data.details === Hls.ErrorDetails.SUBTITLE_LOAD_ERROR ||
          data.details === Hls.ErrorDetails.SUBTITLE_TRACK_LOAD_TIMEOUT
        ) {
          if (h.subtitleTrack >= 0) failSubRef.current(h.subtitleTrack)
          return
        }
        if (data.response?.code === 410) {
          live.current.onExpired()
          return
        }
        if (!data.fatal) return
        if (data.details === Hls.ErrorDetails.MANIFEST_PARSING_ERROR) {
          // Not a playlist: the server points plain files at the same address.
          h.destroy()
          hlsRef.current = null
          hls = null
          playNative()
        } else if (data.type === Hls.ErrorTypes.MEDIA_ERROR && mediaRecoveries < 2) {
          mediaRecoveries += 1
          // second try: often the audio codec was guessed wrong (hls.js recommends swapping before recovering)
          if (mediaRecoveries === 2) h.swapAudioCodec()
          h.recoverMediaError()
        } else if (data.type === Hls.ErrorTypes.NETWORK_ERROR && networkRetries < 2) {
          networkRetries += 1
          // startLoad() needs a playlist: without one the player would wait forever, so ask for it again
          if (h.levels.length > 0) h.startLoad()
          else window.setTimeout(() => !disposed && h.loadSource(url), 800 * networkRetries)
        } else {
          setFatal(data.type === Hls.ErrorTypes.NETWORK_ERROR ? 'vp.noData' : 'vp.cantPlay')
        }
      })
      h.loadSource(ad < 0 ? `${url}?ad=${ad}` : url)
      h.attachMedia(el)
    } else if (el.canPlayType('application/vnd.apple.mpegurl')) {
      playNative()
    } else {
      setFatal('vp.browserCant')
    }
    el.addEventListener('error', onNativeError)

    return () => {
      disposed = true
      el.removeEventListener('error', onNativeError)
      hls?.destroy()
      hlsRef.current = null
      el.removeAttribute('src')
      el.load()
      window.clearTimeout(prefetchTimer.current)
    }
  }, [streamId, localFile?.url, reloads])
  // the server lets go of the stream when the player leaves it, not when it only loads it again
  useEffect(() => {
    if (hasTorrent || localFile) return
    return () => void api.streamRelease(streamId).catch(() => undefined)
  }, [streamId, hasTorrent, localFile?.url])
  // the sound shift is kept for this title on this source (0 forgets it)
  useEffect(() => {
    const b = bound.current
    const now = getTuning()
    if (b && now.titleKey === b.key) rememberAudioDelay(b.title, b.source, now.audioDelay)
  }, [tuning.audioDelay, streamId])

  // ---- <video> state mirror ----
  useEffect(() => {
    const el = video.current
    if (!el) return
    const ranges = () => {
      const out: [number, number][] = []
      const o = offset.current
      for (let i = 0; i < el.buffered.length; i += 1) out.push([o + el.buffered.start(i), o + el.buffered.end(i)])
      // only a change of half a second or more counts
      const was = bufRef.current
      if (out.length === was.length && out.every(([a, z], i) => Math.abs(a - (was[i]?.[0] ?? 0)) < 0.5 && Math.abs(z - (was[i]?.[1] ?? 0)) < 0.5)) return
      bufRef.current = out
      if (!hiddenRef.current) setBuffered(out)
    }
    const on: [keyof HTMLMediaElementEventMap, () => void][] = [
      // Resuming shows the controls for the usual moment instead of hiding them at once.
      ['play', () => (setPlaying(true), setEnded(false), pokeRef.current())],
      ['pause', () => (setPlaying(false), save())],
      ['waiting', () => setWaiting(true)],
      ['canplay', () => setWaiting(false)],
      [
        'playing',
        () => {
          pos.current.played = true
          if (announce.current) {
            announce.current = false
            flashHud('audio', false, true)
          }
          setWaiting(false)
          setStarted((was) => {
            if (!was) prefetchRef.current()
            return true
          })
        },
      ],
      ['seeking', () => pendingSeek.current === null && live.current.onSeek?.(Math.max(0, offset.current + el.currentTime))],
      ['seeked', () => (prefetchRef.current(), (pos.current.time = Math.max(0, offset.current + el.currentTime)), save())],
      [
        'timeupdate',
        () => {
          if (pendingSeek.current !== null) return
          const now = Math.max(0, offset.current + el.currentTime)
          // the clock shows whole seconds: re-render once a second instead of four times, and not while the bar is hidden
          timeRef.current = now
          const seg = segListRef.current.findIndex((g) => now >= g.start && now < g.end - 0.5)
          const crossed = seg !== segIdxRef.current
          segIdxRef.current = seg
          // compared here, not in an updater: an updater is a queued update, and React then runs the whole player again
          // four times a second just to find that nothing changed
          if (!hiddenRef.current ? Math.floor(shownRef.current) !== Math.floor(now) : crossed) {
            shownRef.current = now
            setTime(now)
          }
          const d = pos.current.duration
          setTail(d > 0 && d - now <= (coarseRef.current ? PHONE_NEXT_S : UP_NEXT_S))
          live.current.onTime(now)
          if (pos.current.played) pos.current.time = now
          // a minute of clean playback past the last early end: the retry budget is full again
          if (endRetries.current.n > 0 && now > endRetries.current.at + 60) endRetries.current = { n: 0, at: 0 }
        },
      ],
      [
        'durationchange',
        () => {
          // A transcoded torrent is a live-like fMP4 without a length: the timeline comes from ffprobe.
          const known = tor.current?.duration ?? 0
          const d = isTranscode() ? known : Number.isFinite(el.duration) ? el.duration : known
          setDuration(d)
          pos.current.duration = d
        },
      ],
      ['progress', ranges],
      [
        'ended',
        () => {
          // An ffmpeg stream also "ends" when ffmpeg stops early: only near the real end it counts as the end.
          const d = pos.current.duration
          const at = nowAt()
          if (d > 0 && at < d - 15) {
            if (endRetries.current.n >= 2) {
              setPlaying(false)
              setFatal('vp.noData')
              return
            }
            endRetries.current = { n: endRetries.current.n + 1, at }
            if (tor.current) loadTorrent(at, true)
            else {
              el.currentTime = Math.max(0, at - offset.current)
              void el.play().catch(() => undefined)
            }
            return
          }
          setEnded(true)
          setPlaying(false)
          pos.current.time = pos.current.duration
          save()
        },
      ],
    ]
    on.forEach(([name, fn]) => el.addEventListener(name, fn))
    return () => on.forEach(([name, fn]) => el.removeEventListener(name, fn))
  }, [save, nowAt, loadTorrent, flashHud])

  // ---- a stream that hangs: hls.js retries a lost network for a minute and longer without a fatal error, so the
  // player counts itself. STALL_S seconds without progress while it should play (not paused, not at the end; a jump
  // moves the position and so starts the count again) end in the error card with its fallback button. A torrent may
  // wait longer for its pieces and has its own states. Counted in ticks, so a sleeping PC does not trip it.
  useEffect(() => {
    const el = video.current
    if (!el || hasTorrent || fatal) return
    let last = el.currentTime
    let still = 0
    const timer = window.setInterval(() => {
      const moved = el.currentTime !== last
      last = el.currentTime
      if (moved || el.paused || el.ended || !pos.current.played) {
        still = 0
        return
      }
      still += 1
      if (still < STALL_S) return
      el.pause()
      setPlaying(false)
      setFatal('vp.noData')
    }, 1000)
    return () => window.clearInterval(timer)
  }, [hasTorrent, fatal, streamId, reloads])

  // ---- a slow source: SLOW_S seconds of spinner without progress (at the start or later) add a line and the
  // fallback button under the spinner; the error card still comes at STALL_S. Gone as soon as the picture moves.
  const spin = (waiting || !started) && !fatal && !ended
  useEffect(() => {
    const el = video.current
    if (!spin || !el || hasTorrent) return
    let last = el.currentTime
    let still = 0
    const timer = window.setInterval(() => {
      const moved = el.currentTime !== last
      last = el.currentTime
      if (moved || (started && el.paused)) {
        still = 0
        setSlow(false)
        return
      }
      still += 1
      if (still >= SLOW_S) setSlow(true)
    }, 1000)
    return () => {
      window.clearInterval(timer)
      setSlow(false)
    }
  }, [spin, started, hasTorrent, streamId, reloads])

  useEffect(() => {
    const el = video.current
    if (!el) return
    el.volume = vol.volume
    el.muted = vol.muted
    setVolume(vol)
  }, [vol])

  // ---- controls visibility ----
  // Shows the controls and hides them IDLE_MS later, also under a resting mouse: after a click on the fullscreen button
  // it still lies on the bar, and waiting for it to leave kept the bar and the cursor up for the whole film.
  const idleTimer = useRef<number | undefined>(undefined)
  const poke = useCallback(() => {
    setIdle(false)
    window.clearTimeout(idleTimer.current)
    // touch: the bars stay while paused, and hide 5 s after the last touch while playing
    if (coarseRef.current && video.current?.paused) return
    idleTimer.current = window.setTimeout(() => {
      // paused after the timer started: keep the bars (touch)
      if (coarseRef.current && video.current?.paused) return
      setIdle(true)
    }, hideAfter(coarseRef.current))
  }, [])
  pokeRef.current = poke
  const hideNow = useCallback(() => {
    window.clearTimeout(idleTimer.current)
    setIdle(true)
  }, [])
  useEffect(() => () => window.clearTimeout(idleTimer.current), [])

  useEffect(() => {
    // The whole page counts too: "Vollbild beim Abspielen" puts the page in fullscreen on the click that opened it.
    const onChange = () => {
      setFullscreen(!!document.fullscreenElement && [fullHost(wrap.current), document.documentElement].includes(document.fullscreenElement as HTMLElement))
      poke()
    }
    onChange()
    document.addEventListener('fullscreenchange', onChange)
    return () => document.removeEventListener('fullscreenchange', onChange)
  }, [poke])

  // Pointer and key activity is watched on the document (capture phase), not only on the player box:
  // in WebView2 fullscreen the box's own pointer events do not reliably arrive, so the bar never came back.
  useEffect(() => {
    let last = 0
    let rest: number | undefined
    const showMouse = (still: boolean) => {
      mouse.still = still
      wrap.current?.toggleAttribute('data-still', still)
      tellApp(still)
      window.clearTimeout(rest)
      if (!still)
        rest = window.setTimeout(() => {
          mouse.spot = mouse.at
          showMouse(true)
        }, hideAfter(false))
    }
    showMouse(mouse.still)
    const onMove = (e: Event) => {
      // touch controls decide themselves (a tap on the picture hides the bars, it must not show them first)
      if (coarseRef.current) return
      if (e instanceof MouseEvent) mouse.at = { x: e.screenX, y: e.screenY }
      // then the clock: a 240 Hz pointer sends this hundreds of times a second (pointermove and mousemove), and
      // all but eight of them a second end here
      const now = e.timeStamp
      if (e.type !== 'pointerdown' && now - last < 120) return
      const inside = !!document.fullscreenElement || (e.target instanceof Node && !!wrap.current?.contains(e.target))
      if (!inside) return
      // Chromium sends synthetic moves at the same spot when the content under a resting cursor changes
      // (e.g. the bar fading in); counting those would keep the bar up forever. The same goes for a sensor that
      // trembles by a pixel on the desk; a slow real move adds up, because the last counted spot stays.
      if (e instanceof MouseEvent && e.type !== 'pointerdown') {
        if (Math.abs(e.screenX - mouse.spot.x) + Math.abs(e.screenY - mouse.spot.y) < 3) return
        mouse.spot = mouse.at
        showMouse(false)
      }
      last = now
      poke()
    }
    const onKey = () => {
      if (document.fullscreenElement || wrap.current?.contains(document.activeElement)) poke()
    }
    const opts = { capture: true, passive: true }
    document.addEventListener('pointermove', onMove, opts)
    document.addEventListener('mousemove', onMove, opts)
    document.addEventListener('pointerdown', onMove, opts)
    document.addEventListener('keydown', onKey, opts)
    return () => {
      window.clearTimeout(rest)
      tellApp(false)
      document.removeEventListener('pointermove', onMove, opts)
      document.removeEventListener('mousemove', onMove, opts)
      document.removeEventListener('pointerdown', onMove, opts)
      document.removeEventListener('keydown', onKey, opts)
    }
  }, [poke])
  const hidden = idle && (playing || coarse) && menu === null && scrub === null && !help && !epsOpen && !volOpen && !(coarse && !!resumeHint && started && !hintGone)
  hiddenRef.current = hidden
  // before paint, so the bar never shows a stale clock for a frame
  useLayoutEffect(() => {
    if (hidden) return
    setTime(timeRef.current)
    setBuffered(bufRef.current)
  }, [hidden])

  // ---- actions ----
  /** A transcoded film skipped to its end: playing again starts it over, like a finished file. */
  const finished = useRef(false)
  const toggle = useCallback(() => {
    const el = video.current
    if (!el) return
    if (finished.current && tor.current) {
      finished.current = false
      pendingSeek.current = null
      return loadTorrent(0, true)
    }
    if (el.paused || el.ended) void el.play().catch(() => undefined)
    else el.pause()
  }, [loadTorrent])
  const seekTo = useCallback(
    (seconds: number, exact?: boolean) => {
      const el = video.current
      if (!el) return
      if (isTranscode()) {
        // Not seekable in place: restart ffmpeg at the new spot (debounced, so held arrow keys load once).
        // Unknown length (ffprobe gave none): seek relative to the current spot, only the start bounds it.
        const d = tor.current?.duration ?? 0
        window.clearTimeout(seekTimer.current)
        // back from the end screen: the screen goes and the film plays on from there
        const wasOver = finished.current || endedRef.current
        finished.current = false
        if (exact && d > 0 && seconds >= d - 1.5) {
          // a skip to the very end: the film is over (a reload would start at the keyframe before it)
          // the clock stays at the end (pendingSeek) while the old stream's last events come in
          loadSeq.current += 1
          pendingSeek.current = d
          finished.current = true
          el.pause()
          setTimeNow(d)
          setEnded(true)
          setPlaying(false)
          pos.current.time = d
          save()
          return
        }
        const at = d > 0 ? clamp(seconds, 0, Math.max(0, d - 1)) : Math.max(0, seconds)
        pendingSeek.current = at
        pos.current.time = at
        setTimeNow(at)
        if (wasOver) setEnded(false)
        seekTimer.current = window.setTimeout(() => {
          pendingSeek.current = null
          loadTorrent(at, wasOver ? true : undefined, exact)
        }, 250)
        return
      }
      if (!Number.isFinite(el.duration)) return
      // online stream with a late picture: film second T plays at T + late on the element's clock
      const late = tor.current ? 0 : -offset.current
      let to = clamp(seconds + late, late, Math.max(late, el.duration - 0.5))
      if (late > 0) {
        // A segment's picture starts `late` after its sound: the picture of that first stretch is in the segment
        // before, so the seek lands at the end of that one (a moment earlier) and both get loaded.
        const hls = hlsRef.current
        const lv = hls ? hls.levels[hls.currentLevel >= 0 ? hls.currentLevel : hls.loadLevel] : undefined
        const frag = lv?.details?.fragments.find((f) => to >= f.start && to < f.start + f.duration)
        let have = false
        for (let i = 0; i < el.buffered.length; i += 1) have ||= to >= el.buffered.start(i) && to < el.buffered.end(i)
        if (frag && !have && to < frag.start + late + 0.05) to = Math.max(late, frag.start - 0.05)
      }
      const wasOver = endedRef.current || el.ended
      el.currentTime = to
      setTimeNow(Math.max(0, to - late))
      if (wasOver && to < el.duration - 1) {
        setEnded(false)
        void el.play().catch(() => undefined)
      }
    },
    [loadTorrent, save],
  )
  const toggleMute = useCallback(() => setVol((v) => ({ ...v, muted: !v.muted && v.volume > 0 })), [])
  const nudgeVolume = useCallback(
    (delta: number) => setVol((v) => ({ volume: clamp(Math.round((v.volume + delta) * 20) / 20, 0, 1), muted: false })),
    [],
  )
  const toggleFullscreen = useCallback(() => {
    if (document.fullscreenElement) {
      void document.exitFullscreen().catch(() => undefined)
      if (coarseRef.current) screen.orientation?.unlock?.()
    } else
      // with a finger the whole page goes fullscreen, not this box: it stays so when the next episode mounts a new one
      void (coarseRef.current ? document.documentElement : fullHost(wrap.current))
        ?.requestFullscreen?.()
        // phone browsers turn to landscape (the Android app does this itself in MainActivity);
        // a tablet is never locked: its player plays upright and landscape
        .then(() => {
          if (coarseRef.current && !window.matchMedia(TABLET_MQ).matches) return (screen.orientation as ScreenOrientation & { lock?: (o: string) => Promise<void> }).lock?.('landscape')
        })
        .catch(() => undefined)
  }, [])

  // ---- subtitles: one list (the stream's own tracks + the server's), one chooser, drawn by SubtitleLayer ----
  const { subLang, subFallback } = usePrefs()
  // Avoid showing two sets of captions on local videos. An explicit track choice still wins.
  const defaultSub = localFile?.burnedInSubtitles ? 'off' : localFile?.englishVtt ? 'en' : subLang
  const subTitle = media ? `${media.type}:${media.id}` : streamId
  const resolveLang = (l: string) => (l === 'ui' ? getLang() : l).slice(0, 2).toLowerCase()
  const wantCode = resolveLang(subLang === 'off' ? 'ui' : subLang)
  const fallbackCode = subFallback === 'off' ? '' : resolveLang(subFallback)
  const extQuery = useQuery({
    queryKey: ['subtitles', media?.type, media?.id, media?.s, media?.e, wantCode, fallbackCode, torrent?.id, torrent?.file],
    queryFn: () => api.subtitles(media!, { lang: wantCode, fallback: fallbackCode || undefined, torrent: torrent?.id, file: torrent?.file }),
    enabled: !!media,
    staleTime: Infinity,
    retry: 1,
  })
  const [addedSubs, setAddedSubs] = useState<TrackRef[]>([])
  // the PC's own speech model can write what no file has (torrents bring theirs along)
  const speechUrl = torrent ? undefined : (localFile?.url ?? streamUrl(streamId, kind))
  const speech = useQuery({ queryKey: ['speech'], queryFn: api.speechStatus, enabled: !!speechUrl, staleTime: 60_000, retry: 1 }).data
  const canSpeech = !!speech?.active
  const [speechWait, setSpeechWait] = useState(false)
  const [speechFault, setSpeechFault] = useState<SpeechFault | null>(null)
  const [speechNote, setSpeechNote] = useState(false)
  const speechStores = useRef(new Map<string, SpeechStore>())
  useEffect(() => {
    if (!speechFault) return
    setSpeechNote(true)
    const id = window.setTimeout(() => setSpeechNote(false), 6000)
    return () => window.clearTimeout(id)
  }, [speechFault])
  const [rejected, setRejected] = useState<readonly string[]>(() => readRejected(subTitle))
  const [subBusy, setSubBusy] = useState(false)
  const [subError, setSubError] = useState<'file' | 'trans' | null>(null)
  /** The last own file: only n of its m cues were readable. */
  const [subPart, setSubPart] = useState<{ n: number; m: number } | null>(null)
  // the track a translation started from: a failed translation goes back to it
  const transFrom = useRef<number | null>(null)
  const [transFail, setTransFail] = useState(false)
  useEffect(() => {
    if (subError !== 'trans') return
    setTransFail(true)
    const id = window.setTimeout(() => setTransFail(false), 4000)
    return () => window.clearTimeout(id)
  }, [subError])
  const subs = useMemo(() => {
    // the file's own tracks are listed already (torrent, playlist); at most five per language from the server
    const seen = new Map<string, number>()
    const ext: TrackRef[] = []
    if (watchlyCaption) {
      ext.push({ id: WATCHLY_SUB, lang: watchlyCaption, name: 'Watchly', source: 'watchly', url: `/api/subtitles/file/watchly-${streamId}` })
    }
    for (const [i, x] of (extQuery.data?.tracks ?? []).entries()) {
      if (x.source === 'embedded') continue
      const group = `${x.lang}.${x.source === 'translated'}`
      const n = seen.get(group) ?? 0
      if (n >= 5) continue
      seen.set(group, n + 1)
      // the server's label is German; language and flags are named in the viewer's language instead
      const name = [x.forced && 'forced', x.hi && 'SDH'].filter(Boolean).join(' ') || null
      ext.push({ id: EXT_SUB + i, lang: x.lang, name, source: x.source, forced: x.forced, hi: x.hi, release: x.release ?? null, url: x.url })
    }
    const live: TrackRef[] = canSpeech && speechUrl ? [{ id: SPEECH_SUB, lang: wantCode, name: null, source: 'speech', url: `speech:${wantCode}:${speechUrl}` }] : []
    return [...ownSubs, ...ext, ...addedSubs, ...live]
  }, [ownSubs, extQuery.data, addedSubs, canSpeech, speechUrl, wantCode, watchlyCaption, streamId])
  const subPicked = useRef(false)
  const [subFailed, setSubFailed] = useState<ReadonlySet<number>>(() => new Set())
  const subTitleRef = useRef(subTitle)
  useEffect(() => {
    if (subTitleRef.current === subTitle) return
    subTitleRef.current = subTitle
    subPicked.current = false
    setSubFailed(new Set())
    setAddedSubs((was) => {
      for (const x of was) if (x.url?.startsWith('blob:')) URL.revokeObjectURL(x.url)
      return []
    })
    setRejected(readRejected(subTitle))
    setSubError(null)
  }, [subTitle])
  // a failed file and a track marked "does not fit" are both left out by the chooser
  const subSkip = useMemo(() => {
    const out = new Set(subFailed)
    for (const x of subs) if (rejected.includes(subKey(x))) out.add(x.id)
    return out
  }, [subs, subFailed, rejected])
  // a file that does not load or is empty: the next fitting track
  const failSubRef = useRef((id: number) => {
    subPicked.current = false
    setSubFailed((was) => new Set(was).add(id))
    if (id >= TRANS_SUB && id < LOCAL_SUB) {
      setSubError('trans')
      const back = transFrom.current
      if (back !== null) {
        subPicked.current = true
        setSub(back)
      }
    }
  })
  const audioCode = langCode(audios.find((a) => a.id === audio)?.lang ?? null)?.toLowerCase() ?? getLang()
  useEffect(() => {
    if (subPicked.current) return
    const memory = readSubMemory(pickKey(subTitle))
    const pick = chooseSubtitle(subs.map(toCandidate), { want: defaultSub, fallback: subFallback, audioLang: audioCode, memory, skip: subSkip }, matchesLang)
    // switched on once, they stay on for videos without any others; the list from the server is waited for
    const live = pick < 0 && !memory?.off && !extQuery.isLoading && !localFile?.burnedInSubtitles && speechWanted() && subs.some((x) => x.id === SPEECH_SUB)
    setSub(live ? SPEECH_SUB : pick)
  }, [subs, subSkip, subTitle, defaultSub, subFallback, audioCode, extQuery.isLoading, localFile?.burnedInSubtitles])

  const pickSub = useCallback((id: number) => {
    subPicked.current = true
    setSub(id)
    const track = subsRef.current.find((x) => x.id === id)
    rememberSub(pickKey(subTitleRef.current), id >= 0 && track ? toCandidate(track) : null)
    if (subsRef.current.some((x) => x.id === SPEECH_SUB)) rememberSpeech(id === SPEECH_SUB)
    setSpeechFault(null)
    setSubError(null)
    // picked on purpose: no longer "does not fit"
    if (track) {
      const key = subKey(track)
      setRejected((was) => {
        if (!was.includes(key)) return was
        const next = was.filter((x) => x !== key)
        saveRejected(subTitleRef.current, next)
        return next
      })
    }
    setMenu(null)
  }, [])
  /** A track made while watching joins the list and is shown at once. */
  const addSub = useCallback((track: TrackRef, remember: boolean) => {
    setAddedSubs((was) => [...was.filter((x) => x.url !== track.url), track])
    subPicked.current = true
    setSub(track.id)
    setSubError(null)
    if (remember) rememberSub(pickKey(subTitleRef.current), toCandidate(track))
    setMenu(null)
  }, [])

  // the chosen track's cues load "hidden": hls.js for its own, a <track> for a torrent's, one script track for the server's
  const extTrack = useRef(new WeakMap<HTMLVideoElement, TextTrack>())
  const vttCache = useRef(new Map<string, Cue[]>())
  useEffect(() => {
    const el = video.current
    if (!el) return
    const chosen = subs.find((x) => x.id === sub)
    const hls = hlsRef.current
    if (hls) {
      hls.subtitleDisplay = false
      const own = chosen && !chosen.url ? sub : -1
      if (hls.subtitleTrack !== own) hls.subtitleTrack = own
    }
    const ext = extTrack.current.get(el)
    for (const t of Array.from(el.textTracks)) {
      if (t === ext) continue
      // a torrent's own <track> (only the chosen one is mounted); nothing is drawn by the browser itself
      if (tor.current) t.mode = chosen && !chosen.url ? 'hidden' : 'disabled'
      else if (t.mode === 'showing') t.mode = 'hidden'
    }
    if (!chosen?.url) {
      if (ext) ext.mode = 'disabled'
      return
    }
    const url = chosen.url
    const track = ext ?? el.addTextTrack('subtitles', 'flimmer', '')
    extTrack.current.set(el, track)
    track.mode = 'hidden'
    for (const c of Array.from(track.cues ?? [])) track.removeCue(c)
    // a torrent stream made by ffmpeg starts at tStart of the file
    const fill = (cues: Cue[]) => {
      for (const c of cues) {
        const end = c.end - tStart
        if (end > 0) track.addCue(new VTTCue(Math.max(0, c.start - tStart), end, c.text))
      }
    }
    if (chosen.source === 'speech') {
      let store = speechStores.current.get(url)
      if (!store) speechStores.current.set(url, (store = { done: [], cues: [] }))
      fill(store.cues)
      return runSpeech({
        el, store, media: speechUrl!, hls: kind !== 'mp4', to: wantCode, add: fill, onWait: setSpeechWait,
        onFault: (fault) => {
          setSpeechFault(fault)
          subPicked.current = true
          setSub(-1)
        },
      })
    }
    const cached = vttCache.current.get(url)
    if (cached) {
      fill(cached)
      return
    }
    const ac = new AbortController()
    setSubBusy(true)
    fetch(url, { signal: ac.signal })
      .then((r) => (r.ok ? r.text() : Promise.reject(new Error(String(r.status)))))
      .then((text) => {
        const cues = parseVtt(text)
        if (cues.length === 0) throw new Error('empty')
        vttCache.current.set(url, cues)
        if (!ac.signal.aborted) fill(cues)
      })
      .catch(() => {
        if (ac.signal.aborted) return
        if (chosen.source === 'file') setSubError('file')
        failSubRef.current(chosen.id)
      })
      .finally(() => {
        if (!ac.signal.aborted) setSubBusy(false)
      })
    return () => {
      ac.abort()
      setSubBusy(false)
    }
  }, [sub, subs, tStart, speechUrl, kind, wantCode])
  // "c": subtitles on (the last chosen track, else the first in the UI language, else the first) or off.
  const lastSub = useRef(-1)
  if (sub >= 0) lastSub.current = sub
  const getVideo = useCallback(() => video.current, [])
  const subsRef = useRef(subs)
  subsRef.current = subs
  const subRef = useRef(sub)
  subRef.current = sub
  const toggleSubs = useCallback(() => {
    const list = subsRef.current
    if (list.length === 0) return
    if (subRef.current >= 0) return pickSub(-1)
    const want = getLang().slice(0, 2).toUpperCase()
    const mine = list.find((s) => langCode(s.lang) === want)
    pickSub(lastSub.current >= 0 ? lastSub.current : (mine?.id ?? list[0]?.id ?? 0))
  }, [pickSub])
  const nextRef = useRef(next)
  nextRef.current = next

  const togglePip = () => {
    if (document.pictureInPictureElement) void document.exitPictureInPicture().catch(() => undefined)
    else void video.current?.requestPictureInPicture().catch(() => undefined)
  }
  // a wide film gets a wide stage: the page around it (player-deck.css) takes the shape of the picture
  useEffect(() => {
    const el = video.current
    const page = wrap.current?.closest<HTMLElement>('.pdeck')
    if (!el || !page) return
    const fit = () => {
      if (el.videoWidth > 0 && el.videoHeight > 0) page.style.setProperty('--pic', clamp(el.videoWidth / el.videoHeight, 16 / 9, 2.4).toFixed(4))
    }
    fit()
    el.addEventListener('loadedmetadata', fit)
    el.addEventListener('resize', fit)
    return () => {
      el.removeEventListener('loadedmetadata', fit)
      el.removeEventListener('resize', fit)
    }
  }, [])

  // a mouse click leaves the focus on the button: Space still means play/pause then (Tab brings the button's own Space back)
  const byMouse = useRef(false)
  useEffect(() => {
    const onPointer = () => {
      byMouse.current = true
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Tab') byMouse.current = false
      if (e.ctrlKey || e.metaKey || e.altKey) return
      const t = e.target instanceof HTMLElement ? e.target : null
      // Only text fields swallow the shortcuts; the volume slider keeps them (its own arrow keys stay native).
      const range = t instanceof HTMLInputElement && t.type === 'range'
      if (t && (t.isContentEditable || ['TEXTAREA', 'SELECT'].includes(t.tagName) || (t.tagName === 'INPUT' && !range))) return
      if (range && e.key.startsWith('Arrow')) return
      const inside = !!t && !!wrap.current?.contains(t)
      const pageFocus = !!t && t !== document.body && !inside && !document.fullscreenElement
      const onControl = !!t?.closest('button, a, [role="menuitemradio"]')
      const inMenu = !!t?.closest('.vp-pop, .vp-eps')
      // volume keys: focus in the player or on the bare page (a click on the video leaves it on BODY), never in a
      // menu, dialog, sheet or list that owns its arrow keys, nor on the trigger of an open menu
      const volKeys = !pageFocus && !t?.closest('[role="menu"], [role="dialog"], [role="listbox"], .vp-pop, .vp-eps, .sheet, [aria-expanded="true"]')
      const el = video.current
      if (e.key === '?') {
        e.preventDefault()
        setMenu(null)
        setHelp((h) => !h)
        return
      }
      if (inMenu && ['ArrowUp', 'ArrowDown', ' ', 'Enter'].includes(e.key)) return
      switch (e.key.length === 1 ? e.key.toLowerCase() : e.key) {
        case ' ':
          if (onControl && !(inside && byMouse.current)) return
          e.preventDefault()
          toggle()
          break
        case 'k':
          toggle()
          break
        case 'ArrowLeft':
          // focus in the page's tabs, lists or filters keeps its own arrow keys (same rule as up/down, the bare page still seeks)
          if (pageFocus) return
          e.preventDefault()
          if (el) seekTo(nowAt() - getPrefs().seekStep)
          break
        case 'ArrowRight':
          if (pageFocus) return
          e.preventDefault()
          if (el) seekTo(nowAt() + getPrefs().seekStep)
          break
        case 'ArrowUp':
          if (!volKeys) return
          e.preventDefault()
          nudgeVolume(0.05)
          if (!coarseRef.current) flashHud('volume')
          break
        case 'ArrowDown':
          if (!volKeys) return
          e.preventDefault()
          nudgeVolume(-0.05)
          if (!coarseRef.current) flashHud('volume')
          break
        case 'f':
          toggleFullscreen()
          break
        case 'm':
          toggleMute()
          break
        case 'c':
          toggleSubs()
          break
        case ',':
        case '.': {
          const cur = getTuning()
          const by = e.key === ',' ? -AUDIO_DELAY_STEP : AUDIO_DELAY_STEP
          const blocked = by < 0 ? cur.audioDelay + by < (canEarlierRef.current ? AUDIO_DELAY_MIN : 0) : cur.audioUnsupported
          if (!blocked) setTuning({ audioDelay: cur.audioDelay + by })
          flashHud('audio', blocked)
          break
        }
        case '-':
        case '+':
        case '=':
          setTuning({ speed: clampSpeed(getTuning().speed + (e.key === '-' ? -SPEED_KEY_STEP : SPEED_KEY_STEP)) })
          flashHud('speed')
          break
        case 'e':
          if (!hasEpisodes.current) return
          setMenu(null)
          setHelp(false)
          setEpsOpen((o) => !o)
          break
        case 'n':
          if (!nextRef.current) return
          nextRef.current.go()
          break
        case 'p':
          if (coarseRef.current || !document.pictureInPictureEnabled) return
          togglePip()
          break
        case 'v':
          setPrefs({ vivid: !getPrefs().vivid })
          break
        case 's':
          if (!skipRef.current) return
          e.preventDefault()
          skipRef.current()
          break
        case 'Escape':
          setMenu(null)
          setHelp(false)
          setEpsOpen(false)
          return
        default:
          return
      }
      poke()
    }
    window.addEventListener('keydown', onKey)
    window.addEventListener('pointerdown', onPointer, true)
    return () => {
      window.removeEventListener('keydown', onKey)
      window.removeEventListener('pointerdown', onPointer, true)
    }
  }, [toggle, seekTo, nowAt, nudgeVolume, toggleFullscreen, toggleMute, toggleSubs, poke, flashHud])

  // any key, click, touch or wheel: someone is watching ("still watching?" counts again from 0)
  useEffect(() => {
    const opts = { capture: true, passive: true }
    window.addEventListener('keydown', resetAutoChain, opts)
    window.addEventListener('pointerdown', resetAutoChain, opts)
    window.addEventListener('wheel', resetAutoChain, opts)
    return () => {
      window.removeEventListener('keydown', resetAutoChain, opts)
      window.removeEventListener('pointerdown', resetAutoChain, opts)
      window.removeEventListener('wheel', resetAutoChain, opts)
    }
  }, [])

  // mouse wheel over the picture (setting): louder also unmutes (like the up key), quieter keeps a muted player muted;
  // seek jumps by the seek step
  useEffect(() => {
    const el = wrap.current
    if (!el) return
    let last = 0
    const onWheel = (e: WheelEvent) => {
      const mode = getPrefs().wheel
      if (mode === 'off' || e.ctrlKey || e.deltaY === 0) return
      const tgt = e.target as HTMLElement | null
      if (tgt?.closest('.vp-pop, .vp-eps, .vp-help, .vp-upnext, select, input[type="range"]')) return
      e.preventDefault()
      const now = performance.now()
      if (now - last < WHEEL_MS) return
      last = now
      const up = e.deltaY < 0
      if (mode === 'volume') {
        if (up) nudgeVolume(0.05)
        else setVol((v) => ({ volume: clamp(Math.round((v.volume - 0.05) * 20) / 20, 0, 1), muted: v.muted }))
        flashHud('volume')
      } else if (video.current) seekTo(nowAt() + (up ? 1 : -1) * getPrefs().seekStep)
      pokeRef.current()
    }
    el.addEventListener('wheel', onWheel, { passive: false })
    return () => el.removeEventListener('wheel', onWheel)
  }, [seekTo, nowAt, nudgeVolume, flashHud])

  // Single click pauses, double click goes fullscreen; wait a moment so a double click does not also pause.
  const clickTimer = useRef<number | undefined>(undefined)
  useEffect(() => () => window.clearTimeout(clickTimer.current), [])
  const onVideoClick = (e: ReactMouseEvent<HTMLVideoElement>) => {
    if ((e.nativeEvent as PointerEvent).pointerType === 'touch') {
      // Touch: the first tap only brings the controls back.
      if (hidden) poke()
      else toggle()
      return
    }
    if (e.detail > 1) return
    window.clearTimeout(clickTimer.current)
    clickTimer.current = window.setTimeout(toggle, DBL_MS)
  }
  const onVideoDoubleClick = () => {
    window.clearTimeout(clickTimer.current)
    toggleFullscreen()
  }

  // Close an open menu when the pointer goes down anywhere else.
  useEffect(() => {
    if (menu === null) return
    const onDown = (e: PointerEvent) => {
      if (!(e.target as HTMLElement | null)?.closest('.vp-menu, .sheet')) setMenu(null)
    }
    window.addEventListener('pointerdown', onDown)
    return () => window.removeEventListener('pointerdown', onDown)
  }, [menu])

  // Phones: the opened slider folds back on a tap elsewhere, or 3.5 s after the last change.
  useEffect(() => {
    if (!volOpen) return
    const onDown = (e: PointerEvent) => {
      if (!volBox.current?.contains(e.target as Node)) setVolOpen(false)
    }
    window.addEventListener('pointerdown', onDown)
    const timer = window.setTimeout(() => setVolOpen(false), 3500)
    return () => {
      window.removeEventListener('pointerdown', onDown)
      window.clearTimeout(timer)
    }
  }, [volOpen, vol])
  useEffect(() => {
    if (!narrow) setVolOpen(false)
  }, [narrow])
  // Phone tap on the speaker: the first one opens the slider, the next ones mute. Desktop: mute.
  const onSpeaker = () => {
    if (narrow && CAN_SET_VOLUME && !volOpen) setVolOpen(true)
    else toggleMute()
  }
  const speakerOpens = narrow && CAN_SET_VOLUME && !volOpen

  const pickLevel = (id: number) => {
    const hls = hlsRef.current
    if (hls) hls.currentLevel = id
    setLevel(id)
    // remembered as a height, so the next stream (other variants) gets the nearest one
    setPrefs({ videoQuality: id >= 0 ? (hls?.levels[id]?.height ?? 0) : 0 })
    setMenu(null)
  }
  const pickAudio = (id: number) => {
    setMenu(null)
    const src = tor.current
    if (src) {
      // Another track means ffmpeg; the file's first track plays directly again where that is possible.
      const s = tState.current
      const at = nowAt()
      s.audio = id
      if (src.mode === 'direct') s.mode = id === 0 && !s.h264 ? 'direct' : 'transcode'
      setAudio(id)
      loadTorrent(at)
      return
    }
    const hls = hlsRef.current
    if (hls) hls.audioTrack = id
  }

  // ---- seek bar ----
  const ratioAt = (clientX: number) => {
    const r = bar.current?.getBoundingClientRect()
    return r && r.width > 0 ? clamp((clientX - r.left) / r.width, 0, 1) : 0
  }
  const onBarDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (duration <= 0) return
    e.currentTarget.setPointerCapture(e.pointerId)
    setScrub(ratioAt(e.clientX) * duration)
  }
  const onBarMove = (e: ReactPointerEvent<HTMLDivElement>) => {
    const r = ratioAt(e.clientX)
    setHover(r)
    if (scrub !== null) setScrub(r * duration)
  }
  const onBarUp = () => {
    if (scrub === null) return
    seekTo(scrub)
    setScrub(null)
  }

  // ---- up next: countdown card in the last 30 s and at the end ----
  const { autoNext, autoNextSeconds: prefCountdown, seekStep, skipIntro, skipRecap, skipCredits, stillWatching, mediaKeys, vivid } = usePrefs()
  useMediaSession(mediaKeys, {
    title: discreet ? 'Flimmer' : title,
    artist: discreet ? undefined : subtitle,
    artwork: discreet ? null : artwork,
    playing,
    duration,
    step: seekStep,
    play: () => void video.current?.play().catch(() => undefined),
    pause: () => video.current?.pause(),
    seekTo,
    nowAt,
    next: next?.go,
  })
  const countdown = coarse ? PHONE_NEXT_S : prefCountdown
  const [upNextOff, setUpNextOff] = useState(false)
  // speed, delays, sleep timer, picture fit and letterbox: one place for mouse and finger, kept across a rebuild
  usePlayerTuning(() => video.current, nowAt, duration, {
    titleKey,
    source: streamId,
    cancelNext: () => setUpNextOff(true),
  })
  const [count, setCount] = useState(countdown)
  const nearEnd = !!next && started && !fatal && duration > 60 && (ended || tail)
  const upNext = nearEnd && !upNextOff
  // "Nächste Folge automatisch" off: the card still offers the next episode, it just does not count down.
  // "still watching?": after the set number of episodes in a row without input the card asks and the film pauses
  const askStill = upNext && autoNext && askStillWatching(autoChain(), stillWatching)
  const ticking = upNext && autoNext && !askStill && (playing || ended) && scrub === null
  useEffect(() => {
    if (askStill) video.current?.pause()
  }, [askStill])
  useEffect(() => {
    if (!nearEnd) setUpNextOff(false)
  }, [nearEnd])
  useEffect(() => {
    if (!upNext) setCount(countdown)
  }, [upNext, countdown])
  useEffect(() => {
    if (!ticking) return
    const t = window.setInterval(() => setCount((c) => Math.max(0, c - 1)), 1000)
    return () => window.clearInterval(t)
  }, [ticking])
  useEffect(() => {
    if (!upNext || count !== 0) return
    noteAutoNext()
    nextRef.current?.go()
  }, [upNext, count])

  // ---- skip intro / recap / credits: real times from public databases, nothing guessed, never automatic ----
  const durKey = Number.isFinite(duration) && duration > 0 ? Math.round(duration / 10) : 0
  const segQ = useQuery({
    queryKey: ['segments', media?.type, media?.id, media?.s, media?.e, durKey],
    queryFn: () => (media ? api.segments(media, duration) : Promise.resolve({ segments: [], sources: [] })),
    enabled: !!media && durKey > 0,
    staleTime: Infinity,
    retry: false,
  })
  // the file's own chapter marks ("Opening", "Abspann"; /playinfo `chapters`), after the databases' times
  const chapQ = useQuery({
    queryKey: ['playinfo-chapters', torrent?.id, torrent?.file],
    queryFn: () => (torrent ? torrentApi.playinfo(torrent.id, torrent.file) : Promise.resolve({})) as Promise<{ chapters?: Segment[] }>,
    enabled: !!torrent,
    staleTime: Infinity,
    retry: false,
  })
  // learn this episode's intro from its sound and the credits from the end's picture (also films;
  // PC only, low priority, stops when the player closes)
  const durationRef = useRef(0)
  durationRef.current = duration
  const knowsLength = duration > 0
  // only the parts no database and no chapter mark gives yet are learned (wait until both have answered)
  const chapters = chapQ.data?.chapters ?? []
  const segsReady = segQ.isFetched && (!torrent || chapQ.isFetched)
  const knownIntro = [...(segQ.data?.segments ?? []), ...chapters].some((g) => g.kind === 'intro')
  const knownCredits = [...(segQ.data?.segments ?? []), ...chapters].some((g) => g.kind === 'credits')
  useEffect(() => {
    if (IS_ANDROID_APP || !started || !knowsLength || !media || !segsReady) return
    if (knownCredits && (knownIntro || media.type !== 'tv')) return
    if (media.type === 'tv' && (media.s == null || media.e == null)) return
    const m = { type: media.type, id: media.id, season: media.type === 'tv' ? media.s! : 0, episode: media.type === 'tv' ? media.e! : 0 }
    let live = true
    let timer = 0
    const poll = () => {
      timer = window.setTimeout(async () => {
        const st = await api.introStatus().catch(() => null)
        if (!live || !st) return
        if (st.running) return poll()
        if (st.intro || st.credits) qc.invalidateQueries({ queryKey: ['segments'] })
      }, 3000)
    }
    api
      .introLearn({
        ...m,
        duration: durationRef.current,
        known_intro: knownIntro,
        known_credits: knownCredits,
        ...(torrent ? { torrent: torrent.id, file: torrent.file } : { stream: streamId }),
      })
      .then((r) => live && (r.state === 'started' || r.state === 'running') && poll())
      .catch(() => {})
    return () => {
      live = false
      window.clearTimeout(timer)
      api.introStop(m.type, m.id, m.season, m.episode).catch(() => {})
    }
  }, [started, knowsLength, segsReady, knownIntro, knownCredits, media?.type, media?.id, media?.s, media?.e, torrent?.id, torrent?.file, streamId, qc])
  // learned intro and credits only fill a gap: the file's own chapters win over them
  const learned = chapters.some((c) => c.kind === 'intro') ? segQ.data?.learned : null
  const learnedCredits = chapters.some((c) => c.kind === 'credits') ? segQ.data?.learned_credits : null
  const isLearned = (g: Segment, l: { start: number; end: number } | null | undefined) => !!l && g.start === l.start && g.end === l.end
  const segs = [
    ...(segQ.data?.segments ?? []).filter(
      (g) => !((g.kind === 'intro' && isLearned(g, learned)) || (g.kind === 'credits' && isLearned(g, learnedCredits))),
    ),
    ...chapters,
  ]
  const skipShown: Record<SegmentKind, boolean> = { intro: skipIntro, recap: skipRecap, credits: skipCredits }
  segListRef.current = segs.filter((g) => skipShown[g.kind])
  const inSegment =
    started && !fatal && scrub === null && !upNext
      ? segs.find((g) => skipShown[g.kind] && time >= g.start && time < g.end - 0.5)
      : undefined
  // a click hides the pill at once, before the clock has caught up with the jump
  const [skippedAt, setSkippedAt] = useState<number | null>(null)
  useEffect(() => {
    if (!inSegment) setSkippedAt(null)
  }, [inSegment])
  const segment = inSegment && inSegment.start !== skippedAt ? inSegment : undefined
  // credits of an episode with a next one: the pill goes on to it instead of only jumping to the end
  const toNext = segment?.kind === 'credits' && !!next
  skipRef.current = segment
    ? () => {
        setSkippedAt(segment.start)
        if (toNext) nextRef.current?.go()
        else seekTo(segment.end, true)
      }
    : null

  // ---- "Fortgesetzt bei …" ----
  const showHint = !!resumeHint && started && !hintGone && !fatal && !upNext
  const hintDone = useRef(onHintDone)
  hintDone.current = onHintDone
  useEffect(() => {
    if (!showHint) return
    const t = window.setTimeout(() => {
      setHintGone(true)
      hintDone.current?.()
    }, HINT_MS)
    return () => window.clearTimeout(t)
  }, [showHint])
  const restart = () => {
    seekTo(0)
    setHintGone(true)
    hintDone.current?.()
    const el = video.current
    if (el?.paused) void el.play().catch(() => undefined)
  }

  const shown = scrub ?? time
  const pct = (seconds: number) => (duration > 0 ? clamp((seconds / duration) * 100, 0, 100) : 0)
  const ahead = buffer.data && prefetching && buffer.data.ahead_seconds > 0 ? buffer.data : null
  const activeLabel = levels.find((l) => l.id === activeLevel)?.label
  /** Phones offer a quality only when there is a real choice: variants with the same label count once. */
  const phoneLevels = levels.filter((l, i) => levels.findIndex((m) => m.label === l.label) === i)
  /** One quality list for the gear menu. */
  const qualityChoice: TrackChoice | null =
    levels.length > 0 ? { value: level, options: [{ id: -1, label: t('vp.auto'), hint: activeLabel }, ...levels], onPick: pickLevel } : null
  const pickedLabel = level >= 0 ? levels.find((l) => l.id === level)?.label : activeLabel
  const qualityText = level >= 0 ? (pickedLabel ?? t('vp.auto')) : pickedLabel ? `${t('vp.auto')} · ${pickedLabel}` : t('vp.auto')
  const volumeShown = vol.muted ? 0 : vol.volume
  /** Where a subtitle comes from, in a word: own file, translated, in the video, or the site's name. */
  const subFrom = (x: TrackRef) => {
    const src = x.source ?? 'hls'
    if (src === 'file') return t('m.subSrcOwn')
    if (src === 'translated') return t('m.subSrcTranslated')
    if (src === 'speech') return t('sub.live')
    if (src === 'hls' || src === 'embedded' || src === 'torrent') return t('m.subSrcVideo')
    return SOURCE_NAMES[src] ?? src.charAt(0).toUpperCase() + src.slice(1)
  }
  // clear names: "Deutsch · Übersetzt" next to "Deutsch · Im Video" instead of "Deutsch 2"; a number only when even that repeats
  const subBase = subs.map((s, i) => trackLabel(s, i, coarse ? t('m.track') : t('scan.subs')))
  const subNamed = subBase.map((l, i) => subBase.some((m, j) => j !== i && m === l))
  const subLabels = uniqueLabels(subBase.map((l, i) => (subNamed[i] ? `${l} · ${subFrom(subs[i]!)}` : l)))
  const audioLabels = uniqueLabels(audios.map((a, i) => trackLabel(a, i, coarse ? t('m.track') : t('scan.audio'))))
  const subOptions: Option[] = subs.map((s, i) => ({ id: s.id, label: subLabels[i] ?? '' }))
  // the gear menu's subtitle page: tracks by language (wanted first), next file, translation, own file
  const curSub = subs.find((x) => x.id === sub)
  const transBusy = subBusy && curSub?.source === 'translated'
  const curCode = curSub ? toCandidate(curSub).lang : null
  const nextSubTrack = (() => {
    if (!curSub) return undefined
    const at = subs.indexOf(curSub)
    const ring = [...subs.slice(at + 1), ...subs.slice(0, at)]
    return ring.find((x) => toCandidate(x).lang === curCode && !!x.forced === !!curSub.forced && !subSkip.has(x.id))
  })()
  const nextSub = () => {
    if (!curSub || !nextSubTrack) return
    const key = subKey(curSub)
    const list = [...rejected.filter((x) => x !== key), key].slice(-50)
    saveRejected(subTitle, list)
    setRejected(list)
    pickSub(nextSubTrack.id)
  }
  const fileMatch = curSub?.source !== 'translated' && curSub?.url?.match(/\/subtitles\/file\/([^/?#]+)/)
  const translateSub = () => {
    if (!curSub?.url || !fileMatch) return
    const url = curSub.url.replace(/\/subtitles\/file\/[^?#]*.*$/, `/subtitles/translate/${fileMatch[1]}?to=${wantCode}`)
    transFrom.current = curSub.id
    setSubError(null)
    const have = addedSubs.find((x) => x.url === url)
    if (have) return pickSub(have.id)
    const n = addedSubs.filter((x) => x.source === 'translated').length
    addSub({ id: TRANS_SUB + n, lang: wantCode, name: curSub.name, source: 'translated', release: curSub.release, url }, true)
  }
  const loadSubFile = async (file: File) => {
    let cues: Cue[] = []
    let blocks = 0
    try {
      const text = await file.text()
      cues = parseSubtitleFile(text)
      blocks = countSubtitleBlocks(text)
    } catch {
      cues = []
    }
    if (cues.length === 0) {
      setSubError('file')
      return
    }
    const url = URL.createObjectURL(new Blob([cuesToVtt(cues)], { type: 'text/vtt' }))
    vttCache.current.set(url, cues)
    const lang = /\.([a-z]{2,3})(?:[._-][a-z]+)?\.(?:srt|vtt|ass|ssa)$/i.exec(file.name)?.[1]?.toLowerCase() ?? null
    const n = addedSubs.filter((x) => x.source === 'file').length
    addSub({ id: LOCAL_SUB + n, lang, name: file.name.replace(/\.[^.]+$/, ''), source: 'file', url }, false)
    // some cues could not be read: say so instead of dropping them quietly, in the menu that stays open for it
    setSubPart(blocks > cues.length ? { n: cues.length, m: blocks } : null)
    if (blocks > cues.length) setMenu(menu)
  }
  const subHint = (x: TrackRef, i: number) => {
    const rel = x.release?.trim()
    // the label already names the source when two tracks share a language
    return [subNamed[i] ? '' : subFrom(x), rel && rel.length > 38 ? `${rel.slice(0, 37)}…` : rel].filter(Boolean).join(' · ')
  }
  const subGroups = (() => {
    const map = new Map<string, SubMenu['groups'][number]>()
    subs.forEach((x, i) => {
      const code = toCandidate(x).lang ?? ''
      let g = map.get(code)
      if (!g) {
        g = { key: code || '?', name: code ? trackLabel({ lang: code }, 0, '') : t('m.subLangUnknown'), items: [] }
        map.set(code, g)
      }
      g.items.push({ id: x.id, label: subLabels[i] ?? '', hint: subHint(x, i) })
    })
    const rank = (k: string) => (k === wantCode ? 0 : fallbackCode && k === fallbackCode ? 1 : k === '?' ? 3 : 2)
    return [...map.values()].sort((a, b) => rank(a.key) - rank(b.key))
  })()
  const subMenu: SubMenu = {
    value: sub,
    label: curSub ? (subLabels[subs.indexOf(curSub)] ?? '') : t('vp.off'),
    groups: subGroups,
    onPick: pickSub,
    onNext: curSub ? (nextSubTrack ? nextSub : null) : undefined,
    translate: curSub && fileMatch && curCode !== wantCode ? { lang: trackLabel({ lang: wantCode }, 0, wantCode), go: translateSub } : null,
    onFile: (file) => void loadSubFile(file),
    onSetup: speech?.supported && !canSpeech ? () => void navigate('/einstellungen/wiedergabe#live') : undefined,
    busy: subBusy || speechWait,
    busyText: speechWait ? t('sub.liveWait') : transBusy ? t('m.subTranslating') : null,
    error: speechFault
      ? t(SPEECH_FAULT[speechFault])
      : subError === 'file'
        ? t('m.subFileBad')
        : subError === 'trans'
          ? t('m.subTransBad')
          : subPart && curSub?.source === 'file'
            ? t('m.subFilePart', { n: subPart.n, m: subPart.m })
            : null,
  }
  // the desktop panel: one row per language, the viewer's own languages first
  const ownLangs = [...new Set([wantCode, fallbackCode, getLang().slice(0, 2)].filter(Boolean))]
  const subLangs = groupByLanguage(
    subs,
    ownLangs,
    (x) => {
      const hi = x.hi || /\b(sdh|cc|hearing|h(ö|oe)rgesch)/i.test(x.name ?? '')
      const forced = x.forced || /\b(forced|erzwungen)/i.test(x.name ?? '')
      const title = [subFrom(x), hi && t('player.forHi'), forced && t('player.forcedOnly')].filter(Boolean).join(', ')
      return { title, hint: x.release?.trim() || (x.source === 'file' ? (x.name ?? undefined) : undefined), rank: (x.source === 'speech' ? 8 : 0) + (subSkip.has(x.id) ? 4 : 0) + (forced ? 2 : 0) + (hi ? 1 : 0) }
    },
    () => ({ key: '?', name: t('m.subLangUnknown') }),
  )
  const audioLangs = groupByLanguage(
    audios,
    ownLangs,
    (x, i) => ({ title: audioLabels[i] ?? '', rank: /comment|kommentar|descri|beschreib/i.test(x.name ?? '') ? 1 : 0 }),
    (_, i) => ({ key: `n${i}`, name: audioLabels[i] ?? '' }),
  )
  const audioOptions: Option[] = audios.map((a, i) => ({ id: a.id, label: audioLabels[i] ?? '' }))
  const withKey = (label: string, key: string) => t('common.withKey', { label, key })
  const hudNote =
    hud?.kind !== 'audio'
      ? null
      : tuning.audioUnsupported
        ? t('m.audioDelayUnsupported')
        : tuning.audioFailed
          ? t('m.audioDelayFailed')
          : hud.blocked
            ? t('m.audioDelayOnlyLater')
            : null
  const keyName = (keys: string) => (keys.startsWith('vp.') ? t(keys as Key) : keys)

  // Torrents have no preview: a second reader would pull other pieces than the film needs.
  const preview = useSeekPreview(
    torrent || localFile || coarse || !started || fatal ? null : streamUrl(streamId, kind),
    kind === 'hls',
    hover !== null && duration > 0 ? hover * duration : null,
    getVideo,
  )
  const canPip = !coarse && document.pictureInPictureEnabled
  const leave = () => {
    if (((window.history.state as { idx?: number } | null)?.idx ?? 0) > 0) void navigate(-1)
    else if (backTo) void navigate(backTo)
  }

  return (
    <div
      ref={wrap}
      className={`vp${hidden ? ' is-idle' : ''}${fullscreen ? ' is-fullscreen' : ''}${coarse ? ' is-touch' : ''}`}
      data-audio-track={audio}
      data-subtitle-track={sub}
      onPointerLeave={(e) => e.pointerType !== 'touch' && !coarse && playing && !document.fullscreenElement && setIdle(true)}
    >
      <video
        ref={video}
        className="vp-video"
        playsInline
        preload="auto"
        aria-label={subtitle ? `${title}, ${subtitle}` : title}
        onClick={onVideoClick}
        onDoubleClick={onVideoDoubleClick}
      >
        {torrent && sub >= 0 && sub < EXT_SUB && (
          <track
            key={`${sub}-${tStart}`}
            kind="subtitles"
            src={subtitleUrl(torrent.id, torrent.file, sub, tStart)}
            srcLang={subs.find((x) => x.id === sub)?.lang?.slice(0, 2) ?? undefined}
            label={subOptions.find((x) => x.id === sub)?.label ?? ''}
            onError={() => failSubRef.current(sub)}
          />
        )}
      </video>
      <SubtitleLayer media={getVideo} lifted={!hidden} source={streamId} />

      {(waiting || !started) && !fatal && !ended && (
        <div className="vp-center" aria-hidden={started && !slow}>
          <Flicker size={52} label={started ? undefined : t('vp.loading')} />
          {torrent?.status && <p className="vp-center-status">{torrent.status}</p>}
          {slow && (
            <>
              <p className="vp-center-status" role="status">
                {t('vp.slowSource')}
              </p>
              {fallback && (
                <p className="vp-center-status">
                  {/* the centre layer lets clicks through to the video; only this button takes them */}
                  <button type="button" className="btn btn-glass" style={{ pointerEvents: 'auto' }} onClick={fallback.run}>
                    <Icon name="refresh" size={16} />
                    {fallback.label}
                  </button>
                </p>
              )}
            </>
          )}
        </div>
      )}

      {started && !playing && !waiting && !ended && !fatal && !coarse && (
        <button type="button" className="vp-bigplay" onClick={toggle} aria-label={t('common.play')}>
          <Icon name="play" size={34} />
        </button>
      )}

      {fatal && (
        <div className="vp-overlay" role="alert">
          <p className="vp-overlay-title">{t(fatal)}</p>
          {fallback ? (
            <>
              <p>{t('vp.fatalHint')}</p>
              <button type="button" className="btn btn-primary btn-lg" onClick={fallback.run} autoFocus>
                <Icon name="refresh" size={18} />
                {fallback.label}
              </button>
            </>
          ) : (
            <>
              <p>{t('player.fatalAlone')}</p>
              <button type="button" className="btn btn-primary btn-lg" onClick={() => window.location.reload()} autoFocus>
                <Icon name="refresh" size={18} />
                {t('player.reload')}
              </button>
            </>
          )}
        </div>
      )}

      {help && (
        <div className="vp-help" role="dialog" aria-modal="false" aria-labelledby="vp-help-title">
          <div className="vp-help-card">
            <div className="vp-help-head">
              <p className="vp-help-title" id="vp-help-title">
                {t('vp.shortcuts')}
              </p>
              <button type="button" className="vp-btn" onClick={() => setHelp(false)} aria-label={t('vp.closeHelp')} autoFocus>
                <Icon name="close" size={20} />
              </button>
            </div>
            <dl className="vp-help-list">
              {KEYS.filter((k) => (k.id !== 'next' || !!next) && (k.id !== 'episodes' || !!episodes) && (k.id !== 'subs' || subs.length > 0) && (k.id !== 'skip' || segs.length > 0) && (k.id !== 'pip' || canPip)).map((k) => (
                <div key={k.id}>
                  <dt>
                    {keyName(k.keys)
                      .split(' / ')
                      .map((part, i) => (
                        <span key={part}>
                          {i > 0 && ' '}
                          <kbd>{part}</kbd>
                        </span>
                      ))}
                  </dt>
                  <dd>{t(k.what)}</dd>
                </div>
              ))}
            </dl>
          </div>
        </div>
      )}

      {showHint && !coarse && resumeHint !== undefined && (
        <div className="vp-resume" role="status">
          <span>{t('vp.resumed', { t: formatClock(resumeHint) })}</span>
          <button type="button" className="vp-resume-btn" onClick={restart}>
            <Icon name="refresh" size={15} />
            {t('vp.restart')}
          </button>
        </div>
      )}

      {segment && (
        <button type="button" className="vp-skip" onClick={() => skipRef.current?.()} aria-keyshortcuts="S">
          <Icon name="next" size={16} />
          {toNext ? t('player.nextEpisode') : t(SKIP_LABEL[segment.kind])}
          {!coarse && <kbd aria-hidden="true">S</kbd>}
        </button>
      )}

      {upNext && next && (
        <section className="vp-upnext" aria-label={t('player.nextEpisode')}>
          {next.still && <img className="vp-upnext-still" src={next.still} alt="" />}
          <div className="vp-upnext-body">
            <p className="vp-upnext-kicker">{askStill ? t('vp.stillWatching') : autoNext ? t('vp.nextIn', { n: count }) : t('vp.upNext')}</p>
            <p className="vp-upnext-title">{next.label}</p>
            {next.name && <p className="vp-upnext-name">{next.name}</p>}
            <div className="vp-upnext-actions">
              <button type="button" className="btn btn-primary vp-upnext-go" onClick={next.go}>
                {autoNext && !askStill && (
                  <span
                    className="vp-upnext-fill"
                    aria-hidden="true"
                    style={{ transform: `scaleX(${(countdown - count) / countdown})` }}
                  />
                )}
                <Icon name="play" size={16} />
                {askStill ? t('vp.keepWatching') : t(coarse ? 'common.play' : 'vp.playNow')}
              </button>
              <button
                type="button"
                className="btn btn-glass vp-upnext-cancel"
                onClick={() => setUpNextOff(true)}
                aria-label={t('player.watchCredits')}
              >
                {coarse && <Icon name="close" size={16} />}
                <span className="vp-upnext-cancel-text">{t('player.watchCredits')}</span>
              </button>
            </div>
          </div>
        </section>
      )}

      {ended && !fatal && !upNext && (
        <div className="vp-overlay">
          {next ? (
            <>
              <p className="vp-overlay-kicker">{t('vp.upNext')}</p>
              <p className="vp-overlay-title">{next.label}</p>
              <div className="actions">
                <button type="button" className="btn btn-primary btn-lg" onClick={next.go} autoFocus>
                  <Icon name="next" size={18} />
                  {t('player.nextEpisode')}
                </button>
                <button type="button" className="btn btn-glass btn-lg" onClick={() => (seekTo(0), toggle())}>
                  <Icon name="refresh" size={18} />
                  {t('vp.again')}
                </button>
              </div>
            </>
          ) : (
            <>
              <p className="vp-overlay-title">{t('vp.theEnd')}</p>
              <button type="button" className="btn btn-glass btn-lg" onClick={() => (seekTo(0), toggle())}>
                <Icon name="refresh" size={18} />
                {t('vp.watchAgain')}
              </button>
            </>
          )}
        </div>
      )}

      {!hud && (transBusy || transFail || speechWait || (speechNote && speechFault)) && (
        <div className={`vt-hud vp-hud${speechWait || (speechNote && speechFault) ? ' is-top' : ''}`} role="status">
          <span className="vt-hud-text">
            {speechNote && speechFault ? t(SPEECH_FAULT[speechFault]) : speechWait ? t('sub.liveWait') : transFail ? t('m.subTransBad') : t('m.subTranslating')}
          </span>
        </div>
      )}
      {hud && (
        <div className="vt-hud vp-hud" role="status">
          <span className="vt-hud-label">{hud.kind === 'audio' ? t('m.audioDelay') : hud.kind === 'volume' ? t('vp.volume') : t('m.speed')}</span>
          <span className="vt-hud-text">
            {hud.kind === 'audio'
              ? audioDelayLabel(tuning.audioDelay)
              : hud.kind === 'volume'
                ? vol.muted
                  ? t('vp.mute')
                  : `${Math.round(vol.volume * 100)} %`
                : speedLabel(tuning.speed)}
          </span>
          {hud.kind === 'volume' && (
            <span className="vt-hud-meter" aria-hidden="true">
              <span style={{ transform: `scaleX(${vol.muted ? 0 : vol.volume})` }} />
            </span>
          )}
          {hudNote && <span className="vp-hud-note">{hudNote}</span>}
        </div>
      )}

      {coarse ? (
        <TouchControls
          t={t}
          canEarlier={canEarlier}
          title={title}
          subtitle={subtitle}
          playing={playing}
          busy={(waiting || !started) && !fatal && !ended}
          time={time}
          duration={duration}
          buffered={buffered}
          ahead={ahead ? { from: ahead.from_seconds, seconds: ahead.ahead_seconds } : null}
          status={torrent?.status}
          shown={!hidden}
          show={poke}
          hide={hideNow}
          toggle={toggle}
          seekTo={seekTo}
          nowAt={nowAt}
          scrub={scrub}
          setScrub={setScrub}
          fullscreen={fullscreen}
          toggleFullscreen={toggleFullscreen}
          next={next}
          muted={vol.muted || vol.volume === 0}
          toggleMute={toggleMute}
          volume={vol.muted ? 0 : vol.volume}
          setVolume={(v) => setVol({ volume: v, muted: false })}
          media={() => video.current}
          menu={menu}
          setMenu={setMenu}
          backTo={backTo}
          resume={showHint && resumeHint !== undefined ? { text: t('vp.resumed', { t: formatClock(resumeHint) }), restart: t('vp.restart'), onRestart: restart } : undefined}
          hasSubs={subs.length > 0}
          subOn={sub >= 0}
          subMenu={subMenu}
          subs={{
            title: t('scan.subs'),
            icon: 'subtitles',
            value: sub,
            // always reachable: without tracks the sheet says so instead of the button missing
            options: subs.length > 0 ? [{ id: -1, label: t('vp.off') }, ...subOptions] : [{ id: -1, label: audios.length > 1 ? t('vp.noSubs') : t('vp.noTracks') }],
            onPick: subs.length > 0 ? pickSub : () => undefined,
          }}
          audio={audios.length > 1 ? { title: t('scan.audio'), icon: 'audio', value: audio, options: audioOptions, onPick: pickAudio } : null}
          quality={
            phoneLevels.length > 1
              ? { title: t('vp.quality'), icon: 'layers', value: level, options: [{ id: -1, label: t('vp.auto'), hint: activeLabel }, ...phoneLevels], onPick: pickLevel }
              : null
          }
        />
      ) : (
      <>
      <div className="vp-top">
        <button type="button" className="vp-btn" onClick={leave} aria-label={t('player.back')} title={t('player.back')}>
          <Icon name="arrowLeft" size={24} />
        </button>
        <div>
          <p className="vp-title">{title}</p>
          {subtitle && <p className="vp-subtitle">{subtitle}</p>}
        </div>
      </div>

      <div className="vp-controls" onPointerEnter={poke}>
        <div
          ref={bar}
          className={`vp-seek${scrub !== null ? ' is-scrubbing' : ''}`}
          role="slider"
          tabIndex={0}
          aria-label={t('vp.position')}
          aria-valuemin={0}
          aria-valuemax={Math.round(duration)}
          aria-valuenow={Math.round(shown)}
          aria-valuetext={t('vp.positionText', { a: formatClock(shown), b: formatClock(duration) })}
          onPointerDown={onBarDown}
          onPointerMove={onBarMove}
          onPointerUp={onBarUp}
          onPointerCancel={() => setScrub(null)}
          onPointerLeave={() => setHover(null)}
        >
          <div className="vp-seek-track">
            {ahead && (
              <span
                className="vp-seek-ahead"
                style={{ left: `${pct(ahead.from_seconds)}%`, width: `${pct(ahead.ahead_seconds)}%` }}
              />
            )}
            {buffered.map(([a, z]) => (
              <span key={a} className="vp-seek-buffered" style={{ left: `${pct(a)}%`, width: `${pct(z - a)}%` }} />
            ))}
            <span className="vp-seek-played" style={{ width: `${pct(shown)}%` }} />
            {duration > 0 &&
              segs.map((g) => (
                <span key={`${g.kind}-${g.start}`} className="vp-seek-seg" style={{ left: `${pct(g.start)}%`, width: `${pct(Math.min(g.end, duration) - g.start)}%` }} />
              ))}
          </div>
          <span className="vp-seek-knob" style={{ left: `${pct(shown)}%` }} />
          {hover !== null && duration > 0 && (
            <span className={`vp-seek-tip${preview ? ' has-pic' : ''}`} style={{ '--at': `${hover * 100}%` } as CSSProperties}>
              {preview && <SeekPicture pic={preview} />}
              <span className="vp-seek-at">{formatClock(hover * duration)}</span>
            </span>
          )}
        </div>

        <div className="vp-row">
          <button
            type="button"
            className="vp-btn vp-play"
            onClick={toggle}
            aria-label={playing ? t('vp.pause') : t('common.play')}
            aria-keyshortcuts="k"
            title={withKey(playing ? t('vp.pause') : t('common.play'), t('vp.space'))}
          >
            <Icon name={playing ? 'pause' : 'play'} size={24} />
          </button>
          {/* the same 10 s jumps as the arrow keys, for the mouse */}
          <button
            type="button"
            className="vp-btn"
            onClick={() => seekTo(nowAt() - getPrefs().seekStep)}
            aria-label={t('m.seekBackLabel', { n: seekStep })}
            aria-keyshortcuts="ArrowLeft"
            title={withKey(t('m.seekBackLabel', { n: seekStep }), '←')}
          >
            <Icon name="back10" size={24} />
          </button>
          <button
            type="button"
            className="vp-btn"
            onClick={() => seekTo(nowAt() + getPrefs().seekStep)}
            aria-label={t('m.seekFwdLabel', { n: seekStep })}
            aria-keyshortcuts="ArrowRight"
            title={withKey(t('m.seekFwdLabel', { n: seekStep }), '→')}
          >
            <Icon name="fwd10" size={24} />
          </button>
          {next && (
            <button
              type="button"
              className="vp-btn"
              onClick={next.go}
              aria-label={t('vp.nextLabel', { label: next.label })}
              aria-keyshortcuts="n"
              title={withKey(t('player.nextEpisode'), 'N')}
            >
              <Icon name="next" size={24} />
            </button>
          )}
          {/* Speaker plus a slim slider that slides out of it (hover / focus on desktop, a tap on phones). */}
          <div ref={volBox} className={`vp-volume${volOpen ? ' is-open' : ''}`}>
            <button
              type="button"
              className="vp-btn"
              onClick={onSpeaker}
              aria-label={speakerOpens ? t('vp.volume') : vol.muted ? t('vp.unmute') : t('vp.mute')}
              aria-expanded={narrow && CAN_SET_VOLUME ? volOpen : undefined}
              aria-pressed={speakerOpens ? undefined : vol.muted}
              aria-keyshortcuts="m"
              title={speakerOpens ? t('vp.volume') : withKey(vol.muted ? t('vp.unmute') : t('vp.mute'), 'M')}
            >
              <Icon name={volumeShown === 0 ? 'mute' : 'volume'} size={24} />
            </button>
            {CAN_SET_VOLUME && <VolumeRange t={t} value={volumeShown} onChange={(v) => setVol({ volume: v, muted: false })} />}
          </div>
          <p className="vp-time">
            <span>{formatClock(shown)}</span>
            <span className="vp-time-total">{formatClock(duration)}</span>
          </p>
          {ahead && (
            <p className="vp-ahead" title={t('vp.aheadTitle')}>
              <span className="vp-ahead-dot" />
              {t(ahead.done ? 'vp.prefetched' : 'vp.prefetching', { at: formatClock(ahead.until_seconds) })}
            </p>
          )}
          {torrent?.status && (
            <p className="vp-ahead vp-peers" role="status">
              <span className="vp-ahead-dot" />
              {torrent.status}
            </p>
          )}

          {(tuning.sleep < 0 || (tuning.sleep > 0 && tuning.sleepUntil)) && (
            <p className="vp-ahead vp-sleep" title={t('m.sleep')}>
              <Icon name="clock" size={16} />
              {tuning.sleep < 0 ? t('player.sleepAfter') : t('player.sleepIn', { n: Math.max(1, Math.ceil(((tuning.sleepUntil ?? 0) - Date.now()) / 60_000)) })}
            </p>
          )}

          <span className="vp-spacer" />

          {episodes && (
            <button
              type="button"
              className="vp-btn"
              onClick={() => (setMenu(null), setEpsOpen(true))}
              aria-haspopup="dialog"
              aria-expanded={epsOpen}
              aria-label={t('player.episodes')}
              aria-keyshortcuts="e"
              title={withKey(t('player.episodes'), 'E')}
            >
              <EpisodesIcon />
            </button>
          )}
          <TracksPanel
            t={t}
            open={menu === 'subs'}
            onToggle={(o) => setMenu(o ? 'subs' : null)}
            audio={{ value: audios.length === 1 ? audios[0]!.id : audio, groups: audioLangs, onPick: pickAudio }}
            subs={{ value: sub, groups: subLangs, onPick: pickSub }}
            menu={subMenu}
          />
          {qualityChoice && (
            <QualityMenu
              title={t('vp.quality')}
              label={t('vp.qualityLabel', { q: qualityText })}
              hint={phoneLevels.length > 1 ? undefined : t('vp.qualityOnly')}
              text={qualityText}
              open={menu === 'quality'}
              onToggle={(o) => setMenu(o ? 'quality' : null)}
              choice={qualityChoice}
            />
          )}
          <button
            type="button"
            className="vp-btn vp-vivid"
            onClick={() => setPrefs({ vivid: !vivid })}
            aria-pressed={vivid}
            aria-label={t('vp.vivid')}
            aria-keyshortcuts="v"
            title={withKey(t('vp.vivid'), 'V')}
          >
            <VividIcon />
          </button>
          <div className="vp-menu">
            <button
              type="button"
              className="vp-btn"
              aria-haspopup="true"
              aria-expanded={menu === 'settings'}
              aria-label={t('vp.settings')}
              title={t('vp.settings')}
              onClick={() => setMenu(menu === 'settings' ? null : 'settings')}
            >
              <Icon name="gear" size={24} />
            </button>
            <PlayerSettings
              t={t}
              open={menu === 'settings'}
              onClose={() => setMenu(null)}
              variant="popover"
              inline
              hasSubs={subs.length > 0}
              subOn={sub >= 0}
              quality={qualityChoice && { title: t('vp.quality'), ...qualityChoice }}
              canEarlier={canEarlier}
              onShortcuts={() => (setMenu(null), setHelp(true))}
            />
          </div>
          {canPip && (
            <button type="button" className="vp-btn" onClick={togglePip} aria-label={t('player.pip')} aria-keyshortcuts="p" title={withKey(t('player.pip'), 'P')}>
              <PipIcon />
            </button>
          )}
          <button
            type="button"
            className="vp-btn"
            onClick={toggleFullscreen}
            aria-label={fullscreen ? t('vp.exitFullscreen') : t('vp.fullscreen')}
            aria-keyshortcuts="f"
            title={withKey(fullscreen ? t('vp.exitFullscreen') : t('vp.fullscreen'), 'F')}
          >
            <Icon name={fullscreen ? 'shrink' : 'expand'} size={24} />
          </button>
        </div>
      </div>
      {episodes && epsOpen && <EpisodeDrawer {...episodes} onClose={() => setEpsOpen(false)} />}
      </>
      )}
    </div>
  )
}

type TrackChoice = { value: number; options: Option[]; onPick: (id: number) => void }

/** Picture quality in the bar: the button says what runs, the menu switches it. */
function QualityMenu({
  title,
  label,
  hint,
  text,
  open,
  onToggle,
  choice,
}: {
  title: string
  label: string
  /** Why there is nothing to pick; without it the button opens the menu. */
  hint?: string
  text: string
  open: boolean
  onToggle: (open: boolean) => void
  choice: TrackChoice
}) {
  const trigger = useRef<HTMLButtonElement>(null)
  const pop = useRef<HTMLDivElement>(null)
  const wasOpen = useRef(false)
  useEffect(() => {
    if (open) {
      const at = pop.current?.querySelector<HTMLElement>('[aria-checked="true"]') ?? pop.current?.querySelector<HTMLElement>('[role="menuitemradio"]')
      at?.focus()
      at?.scrollIntoView({ block: 'nearest' })
    } else if (wasOpen.current && document.activeElement === document.body) {
      trigger.current?.focus()
    }
    wasOpen.current = open
  }, [open])
  const onKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp' && e.key !== 'Home' && e.key !== 'End') return
    e.preventDefault()
    e.stopPropagation()
    const items = [...(pop.current?.querySelectorAll<HTMLElement>('[role="menuitemradio"]') ?? [])]
    const at = items.indexOf(document.activeElement as HTMLElement)
    const to = e.key === 'Home' ? 0 : e.key === 'End' ? items.length - 1 : (at + (e.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length
    items[to]?.focus()
  }
  return (
    <div className="vp-menu vp-quality">
      <button
        ref={trigger}
        type="button"
        className="vp-btn vp-btn-q"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={label}
        title={hint ?? label}
        disabled={hint !== undefined}
        onClick={() => onToggle(!open)}
      >
        <Icon name="layers" size={22} />
        <span className="vp-btn-label">{text}</span>
      </button>
      {open && hint === undefined && (
        <div className="vp-pop" role="menu" aria-label={title} ref={pop} onKeyDown={onKeyDown}>
          <p className="vp-pop-title">{title}</p>
          {choice.options.map((o) => (
            <button
              key={o.id}
              type="button"
              role="menuitemradio"
              aria-checked={o.id === choice.value}
              className="vp-pop-item"
              onClick={() => (choice.onPick(o.id), onToggle(false), trigger.current?.focus())}
            >
              <span className="vp-pop-check">{o.id === choice.value && <Icon name="check" size={16} />}</span>
              <span className="vp-pop-label">{o.label}</span>
              {o.hint && <span className="vp-pop-hint">{o.hint}</span>}
            </button>
          ))}
        </div>
      )}
    </div>
  )
}

function VividIcon() {
  return (
    <svg width={22} height={22} viewBox="0 0 24 24" aria-hidden="true" focusable="false" fill="none" stroke="currentColor" strokeWidth={1.9} strokeLinejoin="round">
      <path d="M12 3.2c-3.4 4-6 7.1-6 10.3a6 6 0 0 0 12 0c0-3.2-2.6-6.3-6-10.3Z" />
      <path d="M12 19.5a6 6 0 0 0 6-6c0-1-.3-2-.8-3H12Z" fill="currentColor" stroke="none" />
    </svg>
  )
}
