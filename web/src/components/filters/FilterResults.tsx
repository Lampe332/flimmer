import { useEffect, useRef } from 'react'
import { useI18n } from '../../i18n'
import type { MediaType } from '../../lib/api'
import PosterCard from '../PosterCard'
import { CardSkeletons, ErrorState } from '../States'
import { useResults, useTooTight, type FilterState } from './useFilters'

/** The covers for the current selection, loading on while the end comes near. */
export default function FilterResults({ type, title, f }: { type: MediaType; title: string; f: FilterState }) {
  const { t } = useI18n()
  const { q, items, hidden, pages } = useResults(type, f.filters)
  const empty = !q.isPending && !q.isPlaceholderData && !q.isError && items.length === 0 && !q.hasNextPage

  // load the next page shortly before the end of the grid comes into view; `pages` counts too, a page of which every
  // title is hidden adds no card
  const sentinel = useRef<HTMLDivElement>(null)
  const more = useRef(() => {})
  more.current = () => {
    if (q.hasNextPage && !q.isFetchingNextPage) void q.fetchNextPage()
  }
  const hasMore = q.hasNextPage && !q.isPlaceholderData
  useEffect(() => {
    const el = sentinel.current
    if (!el || !hasMore) return
    const io = new IntersectionObserver((e) => e.some((x) => x.isIntersecting) && more.current(), { rootMargin: '900px 0px' })
    io.observe(el)
    return () => io.disconnect()
  }, [hasMore, pages])

  return (
    <section className="row sb-results" aria-label={title} aria-busy={q.isFetching && !q.isFetchingNextPage}>
      {q.isError && !items.length ? (
        <ErrorState error={q.error} onRetry={() => void q.refetch()} />
      ) : empty ? (
        <TooTight type={type} f={f} hidden={hidden} />
      ) : (
        <>
          <div className={`row-track bw-grid sb-grid${q.isPlaceholderData ? ' is-stale' : ''}`}>
            {q.isPending ? <CardSkeletons count={18} /> : items.map((item) => <PosterCard key={item.id} item={item} />)}
            {q.isFetchingNextPage && <CardSkeletons count={6} />}
          </div>
          {hasMore && (
            <div className="grid-more" ref={sentinel}>
              <button type="button" className="btn btn-glass" onClick={() => more.current()} disabled={q.isFetchingNextPage}>
                {q.isFetchingNextPage ? t('grid.loading') : t('grid.more')}
              </button>
            </div>
          )}
        </>
      )}
    </section>
  )
}

/** Nothing matches: which filter is to blame, and one press to release just that one. */
function TooTight({ type, f, hidden }: { type: MediaType; f: FilterState; hidden: number }) {
  const { t } = useI18n()
  const { found, pending } = useTooTight(type, f.filters, f.marks, hidden, true)
  const text =
    found.length === 1 && !pending
      ? t('stoebern.emptyOne', { name: found[0]!.label })
      : found.length
        ? t('stoebern.emptyMany')
        : t(pending ? 'stoebern.emptyCheck' : 'stoebern.emptyAll')
  return (
    <div className="sb-empty" role="status">
      <h2>{t('stoebern.emptyTitle')}</h2>
      <p>{text}</p>
      <div className="sb-empty-ways">
        {found.slice(0, 4).map((m) => (
          <button key={m.id} type="button" className="btn btn-glass" onClick={() => f.remove(m.id)}>
            {t('stoebern.release', { name: m.label })}
            <small>{t(m.about ? 'stoebern.hitsOver' : 'stoebern.hits', { n: m.count })}</small>
          </button>
        ))}
        {!pending && !found.length && (
          <button type="button" className="btn btn-glass" onClick={f.reset}>
            {t('stoebern.reset')}
          </button>
        )}
      </div>
    </div>
  )
}
