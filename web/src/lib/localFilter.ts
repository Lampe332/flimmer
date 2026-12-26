import { collectionOf, description, tagsOf, titleId, type Entry } from './localLibrary'
import { makeSearch, searchDocument, type SearchDocument } from './hubSearch'
import { isFav, lastWatched, progressOf } from './localMarks'

export const STATUSES = ['all', 'new', 'started', 'done', 'fav'] as const
export const SORTS = ['recent', 'name', 'newest', 'rating'] as const
export type Status = (typeof STATUSES)[number]
export type Sort = (typeof SORTS)[number]
/** `tags`: only with them (all, or with `any` one of them). `block`: never with one of them. */
export interface Filter { q: string; tags: string[]; block: string[]; any: boolean; studio: string; status: Status; sort: Sort }

/** The filter lives in the address, so it is still there when you come back from a series. The blocked tags stay for good (localMarks). */
export function readFilter(params: URLSearchParams, block: string[], episodeTags = false): Filter {
  // Previously saved filters used provider spelling. Resolve aliases before matching or toggling.
  const normalize = (values: string[]) => episodeTags ? [...new Set(values.map(raw => {
    const name = raw.trim().toLowerCase()
    const aliases: Record<string, string> = { 'big breasts': 'Big Boobs', pregnancy: 'Pregnant', bdsm: 'BDSM', milf: 'MILF', ntr: 'NTR' }
    return Object.hasOwn(aliases, name) ? aliases[name]! : name.replace(/\b[a-z]/g, c => c.toUpperCase())
  }))] : values
  const status = params.get('status') as Status
  const sort = params.get('sort') as Sort
  const tags = normalize(params.getAll('tag'))
  return {
    q: params.get('q') ?? '',
    tags,
    block: normalize(block).filter((tag) => !tags.includes(tag)),
    any: params.has('any'),
    studio: params.get('studio') ?? '',
    status: STATUSES.includes(status) ? status : 'all',
    sort: SORTS.includes(sort) ? sort : 'recent',
  }
}
export function writeFilter(f: Filter) {
  const params = new URLSearchParams()
  if (f.q.trim()) params.set('q', f.q)
  for (const tag of f.tags) params.append('tag', tag)
  if (f.any) params.set('any', '1')
  if (f.studio) params.set('studio', f.studio)
  if (f.status !== 'all') params.set('status', f.status)
  if (f.sort !== 'recent') params.set('sort', f.sort)
  return params
}
export const isFiltered = (f: Filter) => !!(f.q.trim() || f.tags.length || f.block.length || f.studio || f.status !== 'all')

/** Case, accents and the two ways to write an umlaut (ü, ue) make no difference. */
const fold = (text: string) =>
  text.toLowerCase().replace(/ß/g, 'ss').normalize('NFD').replace(/\p{M}/gu, '').replace(/([aou])e/g, '$1')

/** One series with everything the filter asks about. The text part is built once per library, not per keystroke. */
export interface Row { items: Entry[]; id: string; tags: string[]; studios: string[]; text: string }
export const toRows = (titles: Entry[][]): Row[] =>
  titles.map((items) => {
    const tags = tagsOf(items)
    const studios = [...new Set(items.map((item) => item.info.Brand).filter(Boolean))]
    const overview = items[0]!.series?.overview
    const words = [items[0]!.title, ...studios, ...tags, items[0]!.info.Year, overview?.de, overview?.en,
      ...items.flatMap((item) => [item.title, item.info.Year, description(item, 'de'), description(item, 'en')])]
    return { items, id: titleId(items[0]!), tags, studios, text: fold([...new Set(words)].join('\n')) }
  })

const localDocuments = new WeakMap<Row, SearchDocument>()
function documentFor(row: Row) {
  let result = localDocuments.get(row)
  if (!result) {
    const item = row.items[0]!
    result = searchDocument(item.title, '', [...row.studios, ...row.tags, item.info.Year].join(' '), row.text)
    localDocuments.set(row, result)
  }
  return result
}

const byText = (rows: Row[], q: string) => {
  const words = fold(q).split(/\s+/).filter(Boolean)
  return words.length ? rows.filter((row) => words.every((word) => row.text.includes(word))) : rows
}
const byTags = (rows: Row[], { tags, block, any }: Filter) => {
  const includes = (row: Row, tag: string) => row.tags.some(item => item.toLowerCase() === tag.toLowerCase())
  const wanted = (row: Row) => !tags.length || (any ? tags.some(tag => includes(row, tag)) : tags.every(tag => includes(row, tag)))
  return rows.filter((row) => wanted(row) && !block.some(tag => includes(row, tag)))
}
const byStudio = (rows: Row[], studio: string) => (studio ? rows.filter((row) => row.studios.includes(studio)) : rows)
const hasStatus = (row: Row, status: Status) =>
  status === 'all' || (status === 'fav' ? isFav(row.items) : progressOf(row.items) === status)

const released = (row: Row) => {
  const last = row.items[row.items.length - 1]!.info
  return Date.parse(last['Release date'] ?? '') || Date.parse(last.Year) || 0
}
const rating = (row: Row) => Math.max(...row.items.map((item) => Number.parseFloat(item.info.Rating) || 0))
const byName = (a: Row, b: Row) => a.items[0]!.title.localeCompare(b.items[0]!.title, undefined, { numeric: true, sensitivity: 'base' })
const order: Record<Sort, (a: Row, b: Row) => number> = {
  // the library's own order decides between series never watched (sort is stable)
  recent: (a, b) => lastWatched(b.items) - lastWatched(a.items),
  name: byName,
  newest: (a, b) => released(b) - released(a) || byName(a, b),
  rating: (a, b) => rating(b) - rating(a) || byName(a, b),
}

// Tag matching and counters must use the same unit, including the dialog preview.
export const episodeRows = (rows: Row[]) => toRows(rows.flatMap(row => row.items.map(item => [item])))
  .map(row => ({ ...row, id: row.items[0]!.id }))
export const byEpisode = (rows: Row[]) => !!rows[0] && collectionOf(rows[0].items[0]!) === 'hentais'
export function applyFilter(rows: Row[], f: Filter) {
  const episodes = byEpisode(rows) && (f.tags.length > 0 || f.block.length > 0)
  const pool = episodes ? episodeRows(rows) : rows
  const search = byEpisode(pool) && f.q.trim() ? makeSearch(f.q) : null
  const ranks = new Map<Row, number>()
  const text = search ? pool.filter(row => {
    const score = search(documentFor(row))
    ranks.set(row, score)
    return score > 0
  }) : byText(pool, f.q)
  const noStatus = byTags(byStudio(text, f.studio), f)
  const compare = order[f.sort]
  const hits = noStatus.filter((row) => hasStatus(row, f.status)).sort(search && f.sort === 'recent'
    ? (a, b) => ranks.get(b)! - ranks.get(a)! || compare(a, b) : compare)
  const count = (list: string[]) => {
    const n = new Map<string, number>()
    for (const name of list) n.set(name, (n.get(name) ?? 0) + 1)
    return n
  }
  return {
    hits, episodes, total: pool.length,
    studios: count(byTags(text, f).filter((row) => hasStatus(row, f.status)).flatMap((row) => row.studios)),
    status: Object.fromEntries(STATUSES.map((s) => [s, noStatus.filter((row) => hasStatus(row, s)).length])) as Record<Status, number>,
  }
}
