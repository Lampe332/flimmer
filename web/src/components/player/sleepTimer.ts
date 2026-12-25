/**
 * The sleep timer's one entry for mouse and finger. The value itself lives in the tuning store and is applied by
 * usePlayerTuning (pause when it runs out, -1 = the next episode does not start); this adds the choices and the
 * minutes left for the controls.
 */
import { useEffect, useState } from 'react'
import { setSleep, useTuning } from './tuning'

/** Minutes; 0 = off, -1 = at the end of the episode. */
export const SLEEP_OPTIONS = [0, 15, 30, 45, 60, -1]
export { setSleep }

export type SleepState = {
  /** the picked value, one of SLEEP_OPTIONS */
  sleep: number
  /** Date.now() when it runs out, 0 without a timed one */
  until: number
  /** whole minutes left, rounded up */
  left: number
}

export function useSleep(): SleepState {
  const { sleep, sleepUntil } = useTuning()
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    if (sleepUntil <= 0) return
    setNow(Date.now())
    const timer = window.setInterval(() => setNow(Date.now()), 10_000)
    return () => window.clearInterval(timer)
  }, [sleepUntil])
  return { sleep, until: sleepUntil, left: sleepUntil > 0 ? Math.max(1, Math.ceil((sleepUntil - now) / 60_000)) : 0 }
}

export type SleepMode = 'time' | 'episode' | null
export type SleepTimer = {
  /** Date.now() when a timed sleep runs out. */
  until: number | null
  mode: SleepMode
  set: (v: number | 'episode' | null) => void
}

const set: SleepTimer['set'] = (v) => setSleep(v === 'episode' ? -1 : (v ?? 0))

export function useSleepTimer(): SleepTimer {
  const { sleep, sleepUntil } = useTuning()
  return { until: sleep > 0 ? sleepUntil : null, mode: sleep > 0 ? 'time' : sleep < 0 ? 'episode' : null, set }
}
