/** Sleep timer as the menus use it; the timer itself runs in tuning.ts (once, in VideoPlayer). */
import { setSleep, useTuning } from './tuning'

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
