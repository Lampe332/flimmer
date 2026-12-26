import { hentaiApi, mediaTags, tagKey, type Media } from './hentaiApi'

/** What a draw is made from: the whole catalogue, titles close to the favourites, or only well rated ones. */
export const RANDOM_MODES = ['any', 'taste', 'best'] as const
export type RandomMode = (typeof RANDOM_MODES)[number]

/** Pages of the catalogue a draw may land on (40 titles each): all it had in December 2026, and only the front by rating. */
const DEPTH: Record<RandomMode, number> = { any: 44, taste: 44, best: 14 }
/** Titles shown lately do not come again before this many others did. */
const MEMORY = 240
const recent: number[] = []

export function remember(ids: number[]) {
  recent.push(...ids)
  if (recent.length > MEMORY) recent.splice(0, recent.length - MEMORY)
}

/**
 * A draw never brings up school-age characters. The catalogue's own tags miss many of them, so titles and the story are
 * read too; a title too many left out does no harm here.
 */
const YOUNG = /school|gakuen|gakuin|jogaku|houkago|\bimouto|\bsh(ou|o)jo\b|\bJ[KSC]\b|\bstudents?\b|\bteen|\bpupils?\b|\bclass(mate|room)|\bminors?\b|\bchild|\bkids?\b|\byoung (girl|boy)|\bloli|\bshota|\b1[0-7][- ]years?[- ]old/i
export const grownUp = (m: Media) =>
  ![m.title?.romaji, m.title?.english, ...(m.synonyms ?? []), m.description, ...mediaTags(m)].some((text) => text && YOUNG.test(text.replace(/<[^>]*>/g, ' ')))

const chance = Math.random
export function shuffle<T>(source: readonly T[], random: () => number = chance): T[] {
  const out = source.slice()
  for (let n = out.length; n > 1; n--) {
    const j = Math.floor(random() * n)
    ;[out[n - 1], out[j]] = [out[j]!, out[n - 1]!]
  }
  return out
}

/** `n` different pages, spread over the whole depth: one from each equal stretch, so never neighbours only. */
export function spreadPages(depth: number, n: number, random: () => number = chance): number[] {
  const step = depth / n
  return Array.from({ length: n }, (_, i) => 1 + Math.floor(i * step + random() * step))
}

/**
 * The order titles are drawn in: unseen lately first, and with a taste the more tags match the likelier a title is
 * early. Weighted without a fixed order (Efraimidis-Spirakis), so every draw differs.
 */
export function draw(pool: readonly Media[], taste: ReadonlySet<string>, shown: readonly number[] = recent, random: () => number = chance): Media[] {
  const old = new Set(shown)
  const unique = [...new Map(pool.map((m) => [m.id, m])).values()]
  const key = (m: Media) => {
    const hits = taste.size ? mediaTags(m).filter((tag) => taste.has(tagKey(tag))).length : 0
    return random() ** (1 / (1 + hits * hits))
  }
  return unique
    .map((media) => ({ media, old: old.has(media.id), key: key(media) }))
    .sort((a, b) => Number(a.old) - Number(b.old) || b.key - a.key)
    .map((x) => x.media)
}

/** One draw over the catalogue: a few far apart pages, filtered, mixed. A page that fails is left out. */
export async function randomTitles(mode: RandomMode, o: { allow: (m: Media) => boolean; taste: ReadonlySet<string>; signal?: AbortSignal }): Promise<Media[]> {
  const sort = mode === 'best' ? 'score' : 'popular'
  const load = async (pages: number[]) => {
    const got = await Promise.allSettled(pages.map((page) => hentaiApi.browse({ sort }, page, o.signal)))
    if (got.every((r) => r.status === 'rejected')) throw new Error('catalogue')
    return got.flatMap((r) => (r.status === 'fulfilled' ? r.value.items : [])).filter((m) => grownUp(m) && o.allow(m))
  }
  let pool = await load(spreadPages(DEPTH[mode], 3))
  // Pages past the end of the catalogue are empty: once more from the front part.
  if (pool.length < 12) pool = [...pool, ...(await load(spreadPages(12, 2)))]
  if (mode === 'taste') {
    const near = pool.filter((m) => mediaTags(m).some((tag) => o.taste.has(tagKey(tag))))
    if (near.length >= 6) pool = near
  }
  return draw(pool, mode === 'taste' ? o.taste : new Set())
}
