import type { HistoryEntry } from '../../lib/api'

/** Pure helpers for the statistics page; HistoryStats and its parts share them. */
export type Period = 'week' | 'month' | 'year' | 'all'
export const DAY = 86_400_000

/** Seconds actually watched in one history entry: the whole runtime once finished, else the position. */
export const seconds = (h: HistoryEntry) => (h.manual ? 0 : Math.max(0, h.finished ? h.duration : h.position))

export const dayStart = (ms: number) => {
  const d = new Date(ms)
  return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime()
}
/** The calendar day n days later (DST safe). */
export const addDays = (ms: number, n: number) => {
  const d = new Date(ms)
  return new Date(d.getFullYear(), d.getMonth(), d.getDate() + n).getTime()
}
/** 0 = Monday … 6 = Sunday. */
export const weekdayOf = (ms: number) => (new Date(ms).getDay() + 6) % 7

/** Weekday names from Monday on, in the app language. */
export const weekdayNames = (loc: string, style: 'short' | 'long') => {
  const f = new Intl.DateTimeFormat(loc, { weekday: style })
  return Array.from({ length: 7 }, (_, i) => f.format(new Date(2024, 0, 1 + i)))
}

/** The period just before the chosen one, as long as it; none for "all". */
export function previousRange(period: Period, from: number): { from: number; to: number } | null {
  if (period === 'all') return null
  if (period === 'year') {
    const d = new Date(from)
    return { from: new Date(d.getFullYear() - 1, d.getMonth(), 1).getTime(), to: from }
  }
  return { from: addDays(from, period === 'week' ? -7 : -30), to: from }
}

/** Seconds per calendar day. */
export function perDay(list: HistoryEntry[]): Map<number, number> {
  const m = new Map<number, number>()
  for (const h of list) {
    const d = dayStart(new Date(h.watched_at).getTime())
    m.set(d, (m.get(d) ?? 0) + seconds(h))
  }
  return m
}

/** Days in a row with something watched up to today; when today has nothing yet the run up to yesterday still counts. */
export function currentRun(days: Set<number>, now: number): { n: number; open: boolean } {
  const today = dayStart(now)
  let d = days.has(today) ? today : addDays(today, -1)
  const open = d !== today
  let n = 0
  while (days.has(d)) {
    n++
    d = addDays(d, -1)
  }
  return { n, open: n > 0 && open }
}

export const PARTS = ['morning', 'noon', 'evening', 'night'] as const
/** Weekday and part of the day a session ended in. Morning 5–12, noon 12–17, evening 17–22, night 22–5;
 *  the hours after midnight belong to the night of the day before. */
export function slot(ms: number): { wd: number; part: number } {
  const d = new Date(ms)
  const h = d.getHours()
  const part = h >= 5 && h < 12 ? 0 : h >= 12 && h < 17 ? 1 : h >= 17 && h < 22 ? 2 : 3
  return { wd: weekdayOf(h < 5 ? addDays(ms, -1) : ms), part }
}

/** Seconds per weekday (rows) and part of the day (columns). */
export function whenGrid(list: HistoryEntry[]): number[][] {
  const g = Array.from({ length: 7 }, () => [0, 0, 0, 0])
  for (const h of list) {
    const { wd, part } = slot(new Date(h.watched_at).getTime())
    g[wd]![part]! += seconds(h)
  }
  return g
}

/** Four steps of colour from the share of the busiest cell. */
export const level = (s: number, max: number) => (s <= 0 || max <= 0 ? 0 : Math.min(4, Math.max(1, Math.ceil((s / max) * 4))))

/** Whole percent change, null when there is nothing to compare with. */
export const change = (cur: number, prev: number) => (prev > 0 ? Math.round(((cur - prev) / prev) * 100) : null)

/** Distinct titles (movie or show) in a list. */
export const titleCount = (list: HistoryEntry[]) => new Set(list.map((h) => `${h.item.type}:${h.item.id}`)).size
