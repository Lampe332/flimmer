import { getPrefs } from './prefs'

const VOLUME_KEY = 'flimmer.volume'

function read(key: string): string | null {
  try {
    return localStorage.getItem(key)
  } catch {
    return null
  }
}

function write(key: string, value: string): void {
  try {
    localStorage.setItem(key, value)
  } catch {
    /* storage blocked: preference just isn't remembered */
  }
}

export type VolumePref = { volume: number; muted: boolean }

/** The last volume when "remember volume" is on, else the default volume from the settings. */
export function getVolume(): VolumePref {
  const prefs = getPrefs()
  const raw = prefs.rememberVolume ? read(VOLUME_KEY) : null
  if (raw) {
    try {
      const v = JSON.parse(raw) as Partial<VolumePref>
      if (typeof v.volume === 'number' && v.volume >= 0 && v.volume <= 1) {
        return { volume: v.volume, muted: v.muted === true }
      }
    } catch {
      /* fall through to the default */
    }
  }
  return { volume: prefs.volume, muted: false }
}

export function setVolume(pref: VolumePref): void {
  if (getPrefs().rememberVolume) write(VOLUME_KEY, JSON.stringify(pref))
}

const AUDIO_DELAY_KEY = 'flimmer.audioDelay'
/** So the list cannot grow without end: the oldest entries go first. */
const AUDIO_DELAY_KEEP = 500

function audioDelays(): Record<string, number> {
  try {
    const v: unknown = JSON.parse(read(AUDIO_DELAY_KEY) ?? '{}')
    return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, number>) : {}
  } catch {
    return {}
  }
}
const audioDelayId = (title: string, source: string) => `${title}#${source}`

/** Sound shift (ms) the user set for this title (film or episode) on this source; null when none is kept. */
export function recallAudioDelay(title: string, source: string): number | null {
  const ms = audioDelays()[audioDelayId(title, source)]
  return typeof ms === 'number' && Number.isFinite(ms) && ms !== 0 ? ms : null
}

/** Keeps the sound shift for this title on this source; 0 forgets it. */
export function rememberAudioDelay(title: string, source: string, ms: number): void {
  const all = audioDelays()
  const id = audioDelayId(title, source)
  if ((all[id] ?? 0) === ms) return
  delete all[id]
  if (ms !== 0) all[id] = ms
  const ids = Object.keys(all)
  for (const old of ids.slice(0, Math.max(0, ids.length - AUDIO_DELAY_KEEP))) delete all[old]
  write(AUDIO_DELAY_KEY, JSON.stringify(all))
}
