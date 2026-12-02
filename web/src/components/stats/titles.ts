import type { HistoryEntry, Item, TitleFacts } from '../../lib/api'
import { seconds } from './calc'

/** Pure helpers for the title-based statistics (S6 to S9). */
export type Row = { key: string; name: string; n: number; s: number }
export type MovieRow = { item: Item; secs: number; views: number }
export type Repeat = { item: Item; n: number; eps: boolean }
export type ShowDone = { item: Item; x: number; y: number | null; done: boolean }

const keyOf = (i: Item) => `${i.type}:${i.id}`

/** S6: movies of the period by watch time, with how often each was finished. */
export function topMovies(list: HistoryEntry[], max = 5): MovieRow[] {
  const per = new Map<number, MovieRow>()
  for (const h of list) {
    if (h.item.type !== 'movie') continue
    const v = per.get(h.item.id) ?? { item: h.item, secs: 0, views: 0 }
    v.secs += seconds(h)
    if (h.finished && !h.manual) v.views++
    per.set(h.item.id, v)
  }
  return [...per.values()].filter((v) => v.secs > 0).sort((a, b) => b.secs - a.secs || b.views - a.views).slice(0, max)
}

/** S6: titles finished more than once: a movie by its views, a show by the episodes seen again. */
export function repeats(list: HistoryEntry[]): Repeat[] {
  const views = new Map<string, { item: Item; n: number }>()
  for (const h of list) {
    if (!h.finished || h.manual) continue
    const k = `${keyOf(h.item)}:${h.season ?? 0}:${h.episode ?? 0}`
    const v = views.get(k) ?? { item: h.item, n: 0 }
    v.n++
    views.set(k, v)
  }
  const per = new Map<string, Repeat>()
  for (const v of views.values()) {
    if (v.n < 2) continue
    const k = keyOf(v.item)
    const r = per.get(k) ?? { item: v.item, n: 0, eps: v.item.type === 'tv' }
    r.n = r.eps ? r.n + 1 : v.n
    per.set(k, r)
  }
  return [...per.values()].sort((a, b) => b.n - a.n || a.item.title.localeCompare(b.item.title))
}

/** S7: distinct titles of the period by release decade, or by year when they span 15 years or less; newest first. */
export function releaseYears(list: HistoryEntry[]): { rows: Row[]; decades: boolean } {
  const years = new Map<string, { year: number; s: number }>()
  for (const h of list) {
    if (!h.item.year) continue
    const k = keyOf(h.item)
    const v = years.get(k) ?? { year: h.item.year, s: 0 }
    v.s += seconds(h)
    years.set(k, v)
  }
  const ys = [...years.values()].map((v) => v.year)
  const decades = ys.length > 0 && Math.max(...ys) - Math.min(...ys) > 15
  const per = new Map<number, Row>()
  for (const v of years.values()) {
    const b = decades ? Math.floor(v.year / 10) * 10 : v.year
    const r = per.get(b) ?? { key: String(b), name: String(b), n: 0, s: 0 }
    r.n++
    r.s += v.s
    per.set(b, r)
  }
  return { rows: [...per.entries()].sort((a, b) => b[0] - a[0]).map((e) => e[1]), decades }
}

export type FactList = 'studios' | 'networks' | 'countries' | 'languages'

/** S8: distinct titles of the period per studio, network, country and original language (facts known for `facts`). */
export function factRows(list: HistoryEntry[], facts: Map<string, TitleFacts>): Record<FactList, Row[]> & { known: number } {
  const seen = new Map<string, number>()
  for (const h of list) seen.set(keyOf(h.item), (seen.get(keyOf(h.item)) ?? 0) + seconds(h))
  const out: Record<FactList, Map<string, Row>> = { studios: new Map(), networks: new Map(), countries: new Map(), languages: new Map() }
  let known = 0
  for (const [k, s] of seen) {
    const f = facts.get(k)
    if (!f) continue
    known++
    const add = (l: FactList, names: string[] | undefined) => {
      for (const name of new Set(names ?? [])) {
        const r = out[l].get(name) ?? { key: name, name, n: 0, s: 0 }
        r.n++
        r.s += s
        out[l].set(name, r)
      }
    }
    add('studios', f.studios)
    add('networks', f.networks)
    add('countries', f.countries)
    add('languages', f.original_language ? [f.original_language] : [])
  }
  const sorted = (m: Map<string, Row>) => [...m.values()].sort((a, b) => b.n - a.n || b.s - a.s || a.name.localeCompare(b.name))
  return {
    studios: sorted(out.studios),
    networks: sorted(out.networks),
    countries: sorted(out.countries),
    languages: sorted(out.languages),
    known,
  }
}

/** S9: shows of the period, x = distinct finished episodes (seasons 1 and up) over the whole history, y = episodes of the show. */
export function showsDone(inside: HistoryEntry[], all: HistoryEntry[], episodes: Map<number, number>): ShowDone[] {
  const shows = new Map<number, Item>()
  for (const h of inside) if (h.item.type === 'tv') shows.set(h.item.id, h.item)
  const eps = new Map<number, Set<string>>()
  for (const h of all) {
    if (h.item.type !== 'tv' || !h.finished || !shows.has(h.item.id) || (h.season ?? 0) < 1) continue
    const set = eps.get(h.item.id) ?? new Set<string>()
    set.add(`${h.season}:${h.episode ?? 0}`)
    eps.set(h.item.id, set)
  }
  return [...shows.values()]
    .map((item) => {
      const x = eps.get(item.id)?.size ?? 0
      const y = episodes.get(item.id) ?? null
      return { item, x, y, done: y !== null && x >= y }
    })
    .sort((a, b) => Number(b.done) - Number(a.done) || (b.y ? b.x / b.y : 0) - (a.y ? a.x / a.y : 0) || b.x - a.x)
}
