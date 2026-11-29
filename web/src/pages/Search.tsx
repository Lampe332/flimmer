import { keepPreviousData, useInfiniteQuery } from '@tanstack/react-query'
import { useEffect, useRef, useState, type KeyboardEvent } from 'react'
import { useSearchParams } from 'react-router'
import Icon from '../components/Icon'
import ResultGrid, { CoverShelf, useTrending } from '../components/ResultGrid'
import { EmptyState, ErrorState, PageStage } from '../components/States'
import { useI18n } from '../i18n'
import { api, type Item, type MediaType } from '../lib/api'
import { useIsPhone } from '../lib/platform'
import { useTitle } from '../lib/title'
import MobileSearch from './MobileSearch'

export default function Search() {
  return useIsPhone() ? <MobileSearch /> : <DesktopSearch />
}

/** Movies and shows apart: `?typ=movie|tv` next to `?q=`, so a link keeps the choice. */
export function useTypeFilter(items: Item[]) {
  const [params, setParams] = useSearchParams()
  const raw = params.get('typ')
  const typ: MediaType | null = raw === 'movie' || raw === 'tv' ? raw : null
  const counts = { all: items.length, movie: items.filter((i) => i.type === 'movie').length, tv: items.filter((i) => i.type === 'tv').length }
  const set = (x: MediaType | null) => {
    const next = new URLSearchParams(params)
    if (x) next.set('typ', x)
    else next.delete('typ')
    setParams(next, { replace: true })
  }
  return { typ, counts, set, shown: typ ? items.filter((i) => i.type === typ) : items }
}

export function TypeFilter({ f }: { f: ReturnType<typeof useTypeFilter> }) {
  const { t } = useI18n()
  const opts: { id: MediaType | null; label: string; n: number }[] = [
    { id: null, label: t('search.all'), n: f.counts.all },
    { id: 'movie', label: t('nav.movies'), n: f.counts.movie },
    { id: 'tv', label: t('nav.tv'), n: f.counts.tv },
  ]
  const onKey = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.key !== 'ArrowRight' && e.key !== 'ArrowLeft') return
    const all = Array.from(e.currentTarget.querySelectorAll<HTMLButtonElement>('[role="tab"]'))
    const at = all.indexOf(document.activeElement as HTMLButtonElement)
    if (at < 0) return
    e.preventDefault()
    const next = all[(at + (e.key === 'ArrowRight' ? 1 : all.length - 1)) % all.length]
    next?.focus()
    next?.click()
  }
  return (
    <div className="bw-tabs pg-filter" role="tablist" aria-label={t('nav.search')} onKeyDown={onKey}>
      {opts.map((o) => (
        <button key={o.id ?? 'all'} type="button" role="tab" className="bw-tab" aria-selected={f.typ === o.id} onClick={() => f.set(o.id)}>
          {o.label}
          <span className="pg-count">{o.n}</span>
        </button>
      ))}
    </div>
  )
}

function DesktopSearch() {
  const { t } = useI18n()
  const [params, setParams] = useSearchParams()
  const urlQ = params.get('q') ?? ''
  const q = urlQ.trim()
  const [value, setValue] = useState(urlQ)
  const input = useRef<HTMLInputElement>(null)
  useTitle(q ? t('search.tab', { q }) : t('nav.search'))
  const trending = useTrending()

  useEffect(() => {
    if (!urlQ) input.current?.focus()
  }, []) // only when the page opens

  // the header field writes the URL too: follow it while this field is not the one being typed in
  useEffect(() => {
    if (document.activeElement !== input.current) setValue(urlQ)
  }, [urlQ])

  // live: the URL follows the field 250 ms after the last key (replace, so Back leaves the search)
  useEffect(() => {
    const next = value.trim()
    if (next === q) return
    const timer = window.setTimeout(() => {
      const p = new URLSearchParams(params)
      if (next) p.set('q', next)
      else p.delete('q')
      setParams(p, { replace: true })
    }, 250)
    return () => window.clearTimeout(timer)
  }, [value, q, params, setParams])

  const res = useInfiniteQuery({
    queryKey: ['search', q],
    queryFn: ({ pageParam }) => api.search(q, pageParam),
    initialPageParam: 1,
    getNextPageParam: (last) => (last.page < last.total_pages ? last.page + 1 : undefined),
    enabled: q.length > 0,
    placeholderData: keepPreviousData,
  })

  const items = res.data?.pages.flatMap((p) => p.results) ?? []
  const f = useTypeFilter(items)
  const none = q && !res.isPending && !res.isPlaceholderData && items.length === 0
  const backdrop = (q ? f.shown.find((i) => i.backdrop)?.backdrop : null) ?? trending.find((i) => i.backdrop)?.backdrop ?? null
  const pick = (term: string) => {
    setValue(term)
    setParams({ q: term }, { replace: true })
  }

  return (
    <div className="home browse pg pg-search">
      <PageStage
        icon="search"
        kicker={t('nav.search')}
        title={q ? t('search.quoted', { q }) : t('nav.search')}
        sub={q ? t('search.sub') : t('search.emptyText')}
        backdrop={backdrop}
        side={q && items.length > 0 ? <TypeFilter f={f} /> : undefined}
      >
        <form
          className="pg-search-field"
          role="search"
          onSubmit={(e) => {
            e.preventDefault()
            pick(value.trim())
          }}
        >
          <Icon name="search" size={22} />
          <input
            ref={input}
            data-search-field
            type="search"
            value={value}
            onChange={(e) => setValue(e.target.value)}
            placeholder={t('search.placeholder')}
            aria-label={t('search.placeholder')}
            autoComplete="off"
            spellCheck={false}
            enterKeyHint="search"
          />
          {value && (
            <button
              type="button"
              className="icon-btn"
              onClick={() => {
                setValue('')
                setParams({}, { replace: true })
                input.current?.focus()
              }}
              aria-label={t('m.clear')}
            >
              <Icon name="close" size={18} />
            </button>
          )}
        </form>
        {!q && trending.length > 0 && (
          <div className="pg-chips">
            <span className="pg-chips-label">{t('search.try')}</span>
            {trending.slice(0, 5).map((i) => (
              <button key={`${i.type}-${i.id}`} type="button" className="pg-chip" onClick={() => pick(i.title)}>
                {i.title}
              </button>
            ))}
          </div>
        )}
      </PageStage>
      {!q ? (
        <CoverShelf title={t('search.trending')} items={trending.slice(0, 18)} showType />
      ) : res.error ? (
        <ErrorState error={res.error} onRetry={() => void res.refetch()} />
      ) : none ? (
        <>
          <EmptyState icon="search" title={t('search.noneTitle')} text={t('search.noneText', { q })} />
          <CoverShelf title={t('search.trending')} items={trending.slice(0, 12)} showType />
        </>
      ) : (
        <ResultGrid
          items={f.shown}
          loading={res.isPending}
          hasMore={!!res.hasNextPage}
          loadingMore={res.isFetchingNextPage}
          onMore={() => {
            if (res.hasNextPage && !res.isFetchingNextPage) void res.fetchNextPage()
          }}
          showType
        />
      )}
    </div>
  )
}
