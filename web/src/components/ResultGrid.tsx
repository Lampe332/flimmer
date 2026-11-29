import { useQuery } from '@tanstack/react-query'
import { useEffect, useRef } from 'react'
import { useI18n } from '../i18n'
import { api, type Item } from '../lib/api'
import { dragRef } from '../lib/dragScroll'
import { cardTilt } from '../lib/tilt'
import PosterCard from './PosterCard'
import { CardSkeletons } from './States'

type Props = {
  items: Item[]
  loading: boolean
  hasMore: boolean
  loadingMore: boolean
  onMore: () => void
  showType?: boolean
}

/** What is wanted right now (the trending list of the start page, from the same cache). */
export function useTrending(): Item[] {
  const home = useQuery({ queryKey: ['home'], queryFn: api.home, staleTime: 5 * 60_000 })
  return home.data?.trending ?? []
}

/** A titled grid of large covers that lean to the mouse, for suggestions under an empty page. */
export function CoverShelf({ title, items, showType }: { title: string; items: Item[]; showType?: boolean }) {
  if (items.length === 0) return null
  return (
    <div className="shelves bw-shelves pg-shelves" ref={cardTilt}>
      <section className="row bw-results">
        <div className="row-head">
          <h2 className="row-title">{title}</h2>
        </div>
        <div className="row-track bw-grid" ref={dragRef}>
          {items.map((item) => (
            <PosterCard key={`${item.type}-${item.id}`} item={item} showType={showType} />
          ))}
        </div>
      </section>
    </div>
  )
}

/** Poster grid with auto-loading sentinel plus an explicit "load more" button. */
export default function ResultGrid({ items, loading, hasMore, loadingMore, onMore, showType }: Props) {
  const sentinel = useRef<HTMLDivElement>(null)
  const more = useRef(onMore)
  more.current = onMore
  const { t } = useI18n()

  useEffect(() => {
    const el = sentinel.current
    if (!el || !hasMore) return
    const io = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting)) more.current()
      },
      { rootMargin: '600px 0px' },
    )
    io.observe(el)
    return () => io.disconnect()
  }, [hasMore, items.length])

  // Dedupe: TMDB pages can overlap when popularity shifts between requests.
  const seen = new Set<string>()
  const unique = items.filter((i) => {
    const k = `${i.type}-${i.id}`
    if (seen.has(k)) return false
    seen.add(k)
    return true
  })

  return (
    <div className="shelves bw-shelves pg-shelves" ref={cardTilt}>
      <section className="row bw-results" aria-busy={loading}>
        <div className="row-track bw-grid">
          {loading ? (
            <CardSkeletons count={18} />
          ) : (
            unique.map((item) => <PosterCard key={`${item.type}-${item.id}`} item={item} showType={showType} />)
          )}
          {loadingMore && <CardSkeletons count={6} />}
        </div>
        {hasMore && !loading && (
          <div className="grid-more" ref={sentinel}>
            <button type="button" className="btn btn-glass" onClick={onMore} disabled={loadingMore}>
              {loadingMore ? t('grid.loading') : t('grid.more')}
            </button>
          </div>
        )}
      </section>
    </div>
  )
}
