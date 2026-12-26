import { useQuery } from '@tanstack/react-query'
import { formatDate } from './format'

/** The videos on this PC (pages/Local): what an entry looks like and how entries form a series. */
export type Collection = 'local' | 'hentais'
export const names = { local: 'Local', hentais: 'Hentais' }

export interface Entry {
  collection?: Collection
  cover?: { file: string; layout: 'portrait' | 'wide' }
  id: string
  anilistId?: number
  episodeCover?: string
  title: string
  episode: number
  duration: number
  description: string
  descriptionDe?: string
  series?: { source: string; overview: { de: string; en: string } }
  metadataCheckedAt?: string
  genres: string[]
  info: { Brand: string; Quality: string; Year: string; Rating: string; 'Release date'?: string }
  subtitles?: boolean
  burnedInSubtitles?: boolean
}

export const base = '/api/local/'

async function library(): Promise<Entry[]> {
  const res = await fetch(base + 'library.json', { cache: 'no-store' })
  if (res.status === 404) return []
  if (!res.ok) throw new Error(String(res.status))
  const items: Entry[] = await res.json()
  return items.filter((x) => /^[a-z0-9_-]+$/i.test(x.id) && x.duration > 0)
}
export const useLibrary = (enabled = true) =>
  useQuery({ queryKey: ['local-library'], queryFn: library, enabled, retry: false, gcTime: 0 })

// The file name identifies a series independently of episode order or availability.
export const titleId = (item: Entry) => item.id.replace(/-s\d+e\d+$/i, '')
export const season = (item: Entry) => Number(/-s(\d+)e\d+$/i.exec(item.id)?.[1] ?? 1)
export const collectionOf = (item: Entry): Collection =>
  item.collection ?? 'local'
export const details = (item: Entry) => '/' + collectionOf(item) + '/title/' + titleId(item)
export const play = (item: Entry) => '/' + collectionOf(item) + '/' + item.id
export const image = (item: Entry) => base + item.id + '.webp'
export const hasCover = (item: Entry) => !!item.cover && /^[a-z0-9_-]+\.(jpg|webp)$/i.test(item.cover.file)
/** The picture a series is known by: its cover, else a still of its first episode. */
export const coverOf = (item: Entry) => (hasCover(item) ? base + item.cover!.file : image(item))

// Use the current episode poster below the player, never the first entry's cover.
export const episodeArt = (item: Entry) => item.episodeCover === item.id + '-cover.webp'
  ? base + item.episodeCover : image(item)
/** Keep the exact episode's still when its dedicated poster is missing. */
export const episodePoster = (item: Entry) => collectionOf(item) === 'hentais' || item.episodeCover ? episodeArt(item) : coverOf(item)

export const description = (item: Entry, lang: string) => (lang === 'de' && item.descriptionDe ? item.descriptionDe : item.description)
export const release = (item: Entry) => formatDate(item.info['Release date'] ?? null) ?? item.info.Year
export const seriesText = (items: Entry[], lang: string) =>
  items[0]!.series?.overview?.[lang === 'de' ? 'de' : 'en'] || description(items[0]!, lang)
/** "HD" and the name of the page say nothing about a series. */
export const tagsOf = (items: Entry[]) => [...new Set(items.flatMap((item) => item.genres))].filter((g) => !/^(hd|hentai)$/i.test(g))

export function groupTitles(entries: Entry[]) {
  const titles = new Map<string, Entry[]>()
  for (const item of entries) {
    const id = titleId(item)
    const episodes = titles.get(id)
    if (episodes) episodes.push(item)
    else titles.set(id, [item])
  }
  for (const items of titles.values()) items.sort((a, b) => season(a) - season(b) || a.episode - b.episode)
  return titles
}
