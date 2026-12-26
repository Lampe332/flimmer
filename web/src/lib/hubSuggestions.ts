import type { InfiniteData, QueryClient } from '@tanstack/react-query'
import { isBlocked, mediaTags, mediaTitle, type HentaiCatalog, type Media, type SearchResult } from './hentaiApi'
import { foldSearch, makeSearch, searchDocument } from './hubSearch'
import { plain } from './hubMarks'

// The public AniList search is title-only. Reuse known titles when a user
// remembers a setting or a character instead of a precise spelling.
export function knownMatches(cache: QueryClient, query: string, lang: string, saved: Media[],
  blocked: string[], displayed: Map<number, Media>, hidden: Set<number>) {
  const home = cache.getQueryData<HentaiCatalog>(['hentai', 'home'])
  const known = new Map<number, Media>()
  const collect = (list?: Media[]) => {
    for (const m of list ?? []) {
      if (m.id > 0 && !displayed.has(m.id) && !hidden.has(m.id) && !isBlocked(m, blocked)) known.set(m.id, m)
    }
  }
  collect(saved)
  collect(home?.popular)
  collect(home?.recent)
  for (const type of ['browse', 'home-pages']) {
    for (const [, result] of cache.getQueriesData<InfiniteData<SearchResult>>({ queryKey: ['hentai', type] })) {
      for (const page of result?.pages ?? []) collect(page.items)
    }
  }
  for (const [, m] of cache.getQueriesData<Media>({ queryKey: ['hentai', 'title'] })) if (m) collect([m])
  const score = makeSearch(query)
  const picks = []
  for (const m of known.values()) {
    const aliases = [...Object.values(m.title), ...(m.synonyms ?? [])]
    const facts = [...mediaTags(m), ...(m.studios?.nodes ?? []).map(s => s.name),
      ...(m.characters?.nodes ?? []).map(p => p.name?.full), m.seasonYear]
    const rank = score(searchDocument(mediaTitle(m, lang), aliases.join(' '), facts.join(' '), plain(m.description)))
    if (rank) picks.push({ rank, media: m })
  }
  return picks.sort((a, b) => b.rank - a.rank).slice(0, 12).map(p => p.media)
}

export function titleSuggestions(names: string[], query: string) {
  const needle = foldSearch(query)
  const found = new Set<string>()
  const score = makeSearch(query)
  const ranked = []
  for (const name of names) {
    const folded = foldSearch(name)
    if (!folded || found.has(folded)) continue
    found.add(folded)
    if (folded === needle) return []
    const rank = score(searchDocument(name))
    if (rank >= 55) ranked.push({ rank, name })
    if (found.size === 100) break
  }
  return ranked.sort((a,b) => b.rank - a.rank).slice(0, 3).map(row => row.name)
}
