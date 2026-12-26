import type { Cue } from './subtitles'

/** What is known of a video so far: which stretches were listened to and what was said in them. */
export type SpeechStore = { done: { from: number; until: number }[]; cues: Cue[]; lang?: string }
export type SpeechFault = 'audio' | 'translate' | 'model'

/** How far ahead of the picture the model works (s); past that it rests. */
const AHEAD = 180
/** Lines start this much before the picture, so a sentence running at the jump target is complete. */
const LEAD = 1

/** From `at` on, the first moment nobody listened to yet. */
export function firstGap(done: SpeechStore['done'], at: number): number {
  let t = Math.max(0, at)
  for (const r of [...done].sort((a, b) => a.from - b.from)) if (r.from <= t + 0.05 && r.until > t) t = r.until
  return t
}

const covered = (store: SpeechStore, t: number) => firstGap(store.done, t) > t

/** `/api/speech` window by window, from the picture onwards; stops when the returned function is called. */
export function runSpeech(o: {
  el: HTMLVideoElement
  store: SpeechStore
  media: string
  hls: boolean
  to: string
  add: (cues: Cue[]) => void
  /** true while the picture is somewhere the model has not reached yet */
  onWait: (waiting: boolean) => void
  onFault: (fault: SpeechFault) => void
}): () => void {
  const { el, store } = o
  let stopped = false
  let running: { from: number; ac: AbortController } | null = null
  let wake: (() => void) | null = null
  const look = () => {
    const here = covered(store, el.currentTime) || el.ended
    o.onWait(!here)
    // jumped somewhere unknown: the window under way is no longer the one that is needed
    if (!here && running && (el.currentTime < running.from - LEAD || el.currentTime > running.from + 40)) running.ac.abort()
    wake?.()
  }
  const load = async (from: number, signal: AbortSignal) => {
    const res = await fetch('/api/speech?' + new URLSearchParams({ media: o.media, from: from.toFixed(3), to: o.to, hls: String(o.hls), ...(store.lang && { lang: store.lang }) }), { signal })
    const body = await res.json().catch(() => null)
    if (res.ok) return body as { until: number; cues: Cue[]; lang: string | null }
    throw body?.code === 'speech_audio' ? 'audio' : body?.code === 'speech_translate' ? 'translate' : 'model'
  }
  const loop = async () => {
    let failed = 0
    while (!stopped) {
      const at = el.currentTime
      const from = covered(store, at) ? firstGap(store.done, at) : Math.max(0, at - LEAD, firstGap(store.done, at - LEAD))
      const end = Number.isFinite(el.duration) ? el.duration : Infinity
      if (el.readyState === 0 || from > at + AHEAD || from >= end - 0.5) {
        await new Promise<void>((done) => (wake = done))
        wake = null
        continue
      }
      const ac = new AbortController()
      running = { from, ac }
      try {
        const got = await load(from, ac.signal)
        if (stopped) return
        // cues of neighbouring windows never overlap; a repeated stretch after a jump is not added twice
        const fresh = got.cues.filter((c) => !store.cues.some((k) => c.start < k.end - 0.1 && c.end > k.start + 0.1))
        store.cues.push(...fresh)
        store.done.push({ from, until: Math.max(got.until, from + 1) })
        // known once, the model no longer has to find it for every window
        if (got.lang) store.lang = got.lang
        failed = 0
        o.add(fresh)
      } catch (fault) {
        if (stopped) return
        if (!ac.signal.aborted && ++failed > 1) return o.onFault(typeof fault === 'string' ? (fault as SpeechFault) : 'model')
      } finally {
        running = null
      }
      look()
    }
  }
  const events = ['timeupdate', 'seeking', 'loadedmetadata', 'durationchange', 'ended'] as const
  events.forEach((e) => el.addEventListener(e, look))
  look()
  void loop()
  return () => {
    stopped = true
    events.forEach((e) => el.removeEventListener(e, look))
    running?.ac.abort()
    wake?.()
    o.onWait(false)
  }
}

/** Once switched on, later episodes without subtitles get them too, until subtitles are switched off again. */
const KEY = 'flimmer.speechSubs'
export function speechWanted(): boolean {
  try {
    return localStorage.getItem(KEY) === '1'
  } catch {
    return false
  }
}
export function rememberSpeech(on: boolean) {
  try {
    if (on) localStorage.setItem(KEY, '1')
    else localStorage.removeItem(KEY)
  } catch {
    /* private window: the pick lasts for this video only */
  }
}
