/**
 * Player tuning that outlives a rebuilt player (next episode, other source, track or quality switch): speed, sleep
 * timer, subtitle and sound delay. Kept outside React; `usePlayerTuning` applies it to the video element and runs
 * once in VideoPlayer, mouse or finger alike. Speed and sleep last until the player page is left; the delays go back to 0
 * with every new title (title plus season/episode); VideoPlayer brings a remembered sound delay back per title and source.
 */
import { useEffect, useRef, useSyncExternalStore } from 'react'
import { getPrefs, usePrefs } from '../../lib/prefs'
import { applyAudioDelay, closeAudioDelay } from './audioDelay'
import { useLetterbox } from './phone/letterbox'

export const AUDIO_DELAY_MIN = -2000
export const AUDIO_DELAY_MAX = 2000
export const AUDIO_DELAY_STEP = 50
export const clampAudioDelay = (ms: number) =>
  Math.min(AUDIO_DELAY_MAX, Math.max(AUDIO_DELAY_MIN, Math.round(ms / AUDIO_DELAY_STEP) * AUDIO_DELAY_STEP))

export interface Tuning {
  speed: number
  /** Sleep timer in minutes; -1 = at the end of the episode, 0 = off. */
  sleep: number
  /** Date.now() when a timed sleep runs out (0 = none). */
  sleepUntil: number
  /** Seconds; plus = subtitles later. */
  subDelay: number
  /** ms, -2000..2000 in steps of 50; plus = sound later. Below 0 is done by the server (the stream loads again). */
  audioDelay: number
  /** Seconds the picture of an online stream plays late ("sound earlier" by the proxy); subtitle cues follow it. */
  pictureLate: number
  /** The sound delay could not start (audio context halted); it went back to 0. */
  audioFailed: boolean
  /** This source's sound cannot be delayed (foreign address without CORS); the value went back to 0. */
  audioUnsupported: boolean
  titleKey: string
}

const START: Tuning = { speed: 1, sleep: 0, sleepUntil: 0, subDelay: 0, audioDelay: 0, pictureLate: 0, audioFailed: false, audioUnsupported: false, titleKey: '' }
let state: Tuning = START
const listeners = new Set<() => void>()

export const getTuning = () => state
export function setTuning(patch: Partial<Tuning>) {
  const next = { ...state, ...patch }
  if (patch.audioDelay !== undefined) next.audioDelay = clampAudioDelay(patch.audioDelay)
  if ((Object.keys(next) as (keyof Tuning)[]).every((k) => next[k] === state[k])) return
  state = next
  listeners.forEach((l) => l())
}
/** Sets the sleep timer; a timed one counts from now. */
export const setSleep = (minutes: number) => setTuning({ sleep: minutes, sleepUntil: minutes > 0 ? Date.now() + minutes * 60_000 : 0 })
/** A new title: both delays back to 0 (speed and sleep stay). */
export function setTitleKey(key: string) {
  if (key !== state.titleKey) setTuning({ titleKey: key, subDelay: 0, audioDelay: 0, audioFailed: false, audioUnsupported: false })
}
/** True until a player of this player-page visit set its first speed (the default speed setting). */
let fresh = true
export const resetTuning = () => {
  fresh = true
  setTuning(START)
}

const subscribe = (l: () => void) => {
  listeners.add(l)
  return () => {
    listeners.delete(l)
  }
}
export const useTuning = () => useSyncExternalStore(subscribe, getTuning)

const onPlayerPage = () => window.location.pathname.startsWith('/play/')

type Options = {
  titleKey: string
  /** Same source = same picture (the letterbox cut stays across reloads of it). */
  source: string
  /** Stops the next episode from starting by itself (sleep timer "end of episode"). */
  cancelNext: () => void
}

export function usePlayerTuning(media: () => HTMLVideoElement | null, nowAt: () => number, duration: number, o: Options) {
  const tuning = useTuning()
  const prefs = usePrefs()
  const live = useRef({ media, nowAt, duration, cancelNext: o.cancelNext })
  live.current = { media, nowAt, duration, cancelNext: o.cancelNext }

  useEffect(() => setTitleKey(o.titleKey), [o.titleKey])

  // the element goes away with the player: close its audio chain; leaving the player page ends speed and sleep
  useEffect(() => {
    const el = live.current.media()
    // first player of a visit: start at the default speed (later episodes keep what was set)
    if (fresh) {
      fresh = false
      setTuning({ speed: getPrefs().speed })
    }
    return () => {
      if (el) closeAudioDelay(el)
      window.setTimeout(() => {
        if (!onPlayerPage()) resetTuning()
      }, 0)
    }
  }, [])

  // speed (the default rate survives a new source)
  useEffect(() => {
    const el = live.current.media()
    if (!el) return
    el.defaultPlaybackRate = tuning.speed
    el.playbackRate = tuning.speed
  }, [tuning.speed])

  // sound later: Web Audio delay; a halted context resets the value and reports it
  useEffect(() => {
    const el = live.current.media()
    if (!el) return
    const ms = getTuning().audioDelay // a new title may have reset it in the effect above
    void applyAudioDelay(el, ms).then((r) => {
      if (r === 'failed') setTuning({ audioDelay: 0, audioFailed: true })
      else if (r === 'unsupported') setTuning({ audioDelay: 0, audioUnsupported: true })
      else if (ms > 0) setTuning({ audioFailed: false, audioUnsupported: false })
    })
  }, [tuning.audioDelay])

  // picture fit and subtitle style live on the video element
  useEffect(() => {
    const el = live.current.media()
    if (!el) return
    el.style.objectFit = prefs.videoFit
    el.dataset.subSize = prefs.subSize
    el.dataset.subBg = prefs.subBg
    el.dataset.subColor = prefs.subColor
    el.dataset.subEdge = prefs.subEdge ? 'on' : 'off'
    el.dataset.vivid = prefs.vivid ? 'on' : 'off'
    return () => {
      el.style.objectFit = ''
      delete el.dataset.subSize
      delete el.dataset.subBg
      delete el.dataset.subColor
      delete el.dataset.subEdge
      delete el.dataset.vivid
    }
  }, [prefs.videoFit, prefs.subSize, prefs.subBg, prefs.subColor, prefs.subEdge, prefs.vivid])

  // black bars burned into the frame are cut off, so fit and zoom work on the picture itself
  useLetterbox(() => live.current.media(), true, o.source)

  // subtitle delay: every cue of the shown tracks moves by the delay from its own time (new cues as they arrive);
  // a picture that plays late takes the cues with it
  const origin = useRef(new WeakMap<TextTrackCue, [number, number]>())
  useEffect(() => {
    const el = live.current.media()
    if (!el) return
    const delay = getTuning().subDelay + getTuning().pictureLate
    const apply = () => {
      for (const track of Array.from(el.textTracks)) {
        if (track.mode === 'disabled' || !track.cues) continue
        for (const cue of Array.from(track.cues)) {
          let c = origin.current.get(cue)
          if (!c) origin.current.set(cue, (c = [cue.startTime, cue.endTime]))
          const start = Math.max(0, c[0] + delay)
          if (cue.startTime !== start) {
            cue.startTime = start
            cue.endTime = Math.max(start, c[1] + delay)
          }
        }
      }
    }
    apply()
    el.addEventListener('timeupdate', apply)
    el.textTracks.addEventListener('change', apply)
    return () => {
      el.removeEventListener('timeupdate', apply)
      el.textTracks.removeEventListener('change', apply)
    }
  }, [tuning.subDelay, tuning.pictureLate])

  // sleep timer: pause when it runs out; "end of episode" lets the episode end without the next one starting.
  // Position and length come from the player (in the ffmpeg mode the element's clock starts at the seek point).
  useEffect(() => {
    if (tuning.sleep > 0) {
      const timer = window.setTimeout(() => {
        live.current.media()?.pause()
        setSleep(0)
      }, Math.max(0, tuning.sleepUntil - Date.now()))
      return () => window.clearTimeout(timer)
    }
    if (tuning.sleep < 0) {
      const el = live.current.media()
      if (!el) return
      const check = () => {
        const d = live.current.duration
        if (d > 0 && d - live.current.nowAt() <= 6) live.current.cancelNext()
      }
      const done = () => setSleep(0)
      el.addEventListener('timeupdate', check)
      el.addEventListener('ended', done)
      return () => {
        el.removeEventListener('timeupdate', check)
        el.removeEventListener('ended', done)
      }
    }
  }, [tuning.sleep, tuning.sleepUntil])
}
