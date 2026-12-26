import { useEffect, useRef } from 'react'
import { useInfiniteQuery } from '@tanstack/react-query'
import { useI18n } from '../i18n'
import { hentaiApi, type Media } from '../lib/hentaiApi'

type Sort = 'popular' | 'newest' | 'score'
type Feed = {
  sort: Sort
  initial?: Media[]
  start?: number
  enabled?: boolean
  select: (page: Media[]) => Media[]
}

/** Home and browse use different page sizes. Start with page one and append only unseen IDs. */
export function useHomePages({ sort, initial = [], start = 1, enabled = false, select }: Feed) {
  const query = useInfiniteQuery({
    queryKey: ['hentai', 'home-pages', sort, start],
    initialPageParam: start,
    queryFn: ({ signal, pageParam }) => hentaiApi.browse({ sort }, pageParam, signal),
    getNextPageParam: (last, _, page) => last.hasNextPage && page < 100 ? page + 1 : undefined,
    enabled, retry: false, refetchOnWindowFocus: false, staleTime: 600000,
  })
  const seen = new Set(initial.map(m => m.id))
  const pages = query.data?.pages ?? []
  const entries = initial.slice()
  let empty = 0
  for (const { items } of pages) {
    const before = entries.length
    for (const m of select(items)) {
      if (seen.has(m.id)) continue
      seen.add(m.id)
      entries.push(m)
    }
    empty = before === entries.length ? empty + 1 : 0
  }
  const tail = (!pages.length || query.hasNextPage) &&
    <LoadPage key={pages.length} load={query.fetchNextPage} busy={query.isFetching}
      failed={query.isError} auto={empty < 2} />
  return { entries, tail, loading: query.isLoading, failed: query.isError }
}

// Watch just ahead of the last tile. Keep a manual retry if a request fails or filters hide whole pages.
function LoadPage({ load, busy, failed, auto }: {
  load: (options: { cancelRefetch: false }) => Promise<unknown>; busy: boolean; failed: boolean; auto: boolean
}) {
  const de = useI18n().lang === 'de'
  const ref = useRef<HTMLDivElement>(null)
  useEffect(() => {
    const end = ref.current
    if (!end || busy || failed || !auto || typeof IntersectionObserver === 'undefined') return
    const observer = new IntersectionObserver(entries => {
      if (entries.some(e => e.isIntersecting)) {
        observer.disconnect()
        void load({ cancelRefetch: false })
      }
    })
    observer.observe(end.previousElementSibling?.previousElementSibling ?? end)
    return () => observer.disconnect()
  }, [auto, busy, failed, load])
  return <div ref={ref} className="hc-page">
    <button type="button" className="btn btn-glass btn-s" disabled={busy} onClick={() => void load({ cancelRefetch: false })}>
      {busy ? de ? 'Lädt …' : 'Loading…' : failed ? de ? 'Erneut versuchen' : 'Try again' : de ? 'Mehr laden' : 'Load more'}
    </button>
  </div>
}
