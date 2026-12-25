import { keepPreviousData, useInfiniteQuery, useQuery } from '@tanstack/react-query'
import { useEffect, useMemo, useRef } from 'react'
import { Link, useSearchParams } from 'react-router'
import { channelName, mainVersions } from '../components/free/channels'
import FreeCard, { FreeFacts, freePath, type FreeState } from '../components/free/FreeCard'
import { FreeKinds, FreeSearch, FreeSenders, KINDS } from '../components/free/FreeFilters'
import Icon from '../components/Icon'
import { WideImg, WideSkeletons } from '../components/PosterCard'
import Row from '../components/Row'
import { EmptyState } from '../components/States'
import { useI18n } from '../i18n'
import { titlePath } from '../lib/api'
import { errorText } from '../lib/errors'
import { extra, type FreeHit, type FreeKind } from '../lib/extra'
import { useIsPhone } from '../lib/platform'
import { cardTilt } from '../lib/tilt'
import { useTitle } from '../lib/title'

const FRESH = 30 * 60_000
/** A shelf with fewer cards than this says nothing the grid below does not say as well. */
const MIN_SHELF = 5

/** The same film for everyone the whole day, taken from the well rated ones with a picture. */
function filmOfTheDay(hits: FreeHit[]): FreeHit | null {
  const seen = hits.filter((h) => h.item?.backdrop && h.note === null && h.minutes >= 60)
  const good = seen.filter((h) => (h.item?.rating ?? 0) >= 6.8)
  const from = (good.length >= 3 ? good : seen).slice().sort((a, b) => a.id.localeCompare(b.id))
  if (from.length === 0) return null
  const now = new Date()
  const day = Math.floor(Date.UTC(now.getFullYear(), now.getMonth(), now.getDate()) / 86_400_000)
  return from[day % from.length] ?? null
}

function DayFilm({ hit }: { hit: FreeHit }) {
  const { t } = useI18n()
  const text = hit.item?.overview || hit.description
  return (
    <section className="fr-day" aria-label={t('frei.today')}>
      <div className="fr-day-pic">{hit.item?.backdrop && <WideImg src={hit.item.backdrop} alt="" />}</div>
      <div className="fr-day-text">
        <p className="fr-day-label">{t('frei.today')}</p>
        <h2 className="fr-day-title">{hit.title}</h2>
        <FreeFacts hit={hit} rating />
        {text && <p className="fr-day-plot">{text}</p>}
        <div className="fr-day-do">
          <Link to={freePath(hit.id)} state={{ hit, kind: 'film' } satisfies FreeState} className="btn btn-primary btn-play">
            <Icon name="play" size={18} />
            {t('frei.watch')}
          </Link>
          {hit.item && (
            <Link to={titlePath(hit.item)} className="btn btn-glass">
              {t('common.details')}
            </Link>
          )}
        </div>
      </div>
    </section>
  )
}

/** Free films, series and documentaries of the public broadcasters, and classics in the public domain. */
export default function Mediathek() {
  const { t } = useI18n()
  useTitle(t('frei.title'))
  const phone = useIsPhone()
  const [params, setParams] = useSearchParams()
  const asked = params.get('art') as FreeKind | null
  const kind: FreeKind = asked && KINDS.includes(asked) ? asked : 'film'
  const q = params.get('q') ?? ''
  // the classics come from an archive, not from a broadcaster
  const channel = kind === 'klassiker' ? '' : (params.get('sender') ?? '')

  const set = (change: Record<string, string>, replace = false) =>
    setParams(
      (prev) => {
        const next = new URLSearchParams(prev)
        for (const [k, v] of Object.entries(change)) {
          if (v) next.set(k, v)
          else next.delete(k)
        }
        return next
      },
      { replace, preventScrollReset: true },
    )

  const list = useInfiniteQuery({
    queryKey: ['free', 'browse', kind, channel, q],
    queryFn: ({ pageParam }) => extra.freeBrowse(kind, { q, channel, page: pageParam }),
    initialPageParam: 1,
    getNextPageParam: (last) => (last.more ? last.page + 1 : undefined),
    staleTime: FRESH,
    placeholderData: keepPreviousData,
  })
  const day = useQuery({ queryKey: ['free', 'shelf', 'film'], queryFn: () => extra.freeBrowse('film'), staleTime: FRESH, retry: false })

  const pages = list.data?.pages
  const hits = useMemo(() => mainVersions((pages ?? []).flatMap((p) => p.results)), [pages])
  // the shelves are cut from the first page only, so they stand still while the grid grows
  const shelves = useMemo(() => {
    const first = mainVersions(pages?.[0]?.results ?? [])
    const best = first.filter((h) => (h.item?.rating ?? 0) >= 7).sort((a, b) => (b.item?.rating ?? 0) - (a.item?.rating ?? 0))
    const fresh = first.filter((h) => h.date).sort((a, b) => (b.date ?? '').localeCompare(a.date ?? ''))
    const short = first.filter((h) => h.minutes >= 60 && h.minutes < 100)
    return { fresh: fresh.slice(0, 12), best: best.slice(0, 12), short: short.slice(0, 12) }
  }, [pages])
  const film = useMemo(() => filmOfTheDay(day.data?.results ?? []), [day.data])

  const filtered = q !== '' || channel !== ''
  // on the phone the broadcaster is chosen above the film of the day: its answer must not start below it
  const showDay = film !== null && q === '' && !(phone && channel !== '')
  const kindName = t(`frei.kind.${kind}`)
  const heading = q ? t('frei.hits', { q }) : channel ? t('frei.from', { kind: kindName, sender: channelName(channel) }) : t('frei.everything', { kind: kindName })

  const end = useRef<HTMLDivElement>(null)
  const { hasNextPage, fetchNextPage, isFetchingNextPage, isPlaceholderData } = list
  useEffect(() => {
    const el = end.current
    if (!el || !hasNextPage || isPlaceholderData) return
    const io = new IntersectionObserver((es) => es.some((e) => e.isIntersecting) && void fetchNextPage(), { rootMargin: '700px 0px' })
    io.observe(el)
    return () => io.disconnect()
  }, [hasNextPage, fetchNextPage, isPlaceholderData, hits.length])

  const shelf = (title: string, of: FreeHit[]) =>
    of.length >= MIN_SHELF && (
      <Row title={title} look="wide">
        {of.map((h) => (
          <FreeCard key={h.id} hit={h} kind={kind} />
        ))}
      </Row>
    )

  return (
    <div className="fr">
      <header className="fr-head">
        <h1 className="fr-title">{t('frei.title')}</h1>
        <div className="fr-find">
          <FreeSearch value={q} onChange={(v) => set({ q: v }, true)} />
          {phone && kind !== 'klassiker' && <FreeSenders value={channel} onChange={(id) => set({ sender: id })} />}
        </div>
      </header>

      {showDay && film && <DayFilm hit={film} />}
      {!film && day.isPending && q === '' && <div className="fr-day is-wait skel" aria-hidden="true" />}

      <div className="fr-bar">
        <FreeKinds value={kind} onChange={(k) => set({ art: k === 'film' ? '' : k })} />
        {!phone && kind !== 'klassiker' && <FreeSenders value={channel} onChange={(id) => set({ sender: id })} />}
      </div>

      {list.isError && hits.length === 0 ? (
        <EmptyState title={t('frei.down')} text={errorText(list.error)} icon="warn">
          <button type="button" className="btn btn-primary btn-play" onClick={() => void list.refetch()}>
            <Icon name="refresh" size={18} />
            {t('err.retry')}
          </button>
        </EmptyState>
      ) : !list.isPending && hits.length === 0 ? (
        <EmptyState title={t('frei.none')} text={q ? t('frei.noneSearch', { q }) : t('frei.noneFilter')} icon="search">
          {filtered && (
            <button type="button" className="btn btn-glass" onClick={() => set({ q: '', sender: '' })}>
              {t('frei.reset')}
            </button>
          )}
        </EmptyState>
      ) : (
        <div className={`shelves fr-shelves${isPlaceholderData ? ' is-old' : ''}`} ref={cardTilt} aria-busy={list.isFetching}>
          {!filtered && (
            <>
              {shelf(t('frei.new'), shelves.fresh)}
              {shelf(t('frei.best'), shelves.best)}
              {shelf(t('frei.short'), shelves.short)}
            </>
          )}
          <section className="row">
            <div className="row-head">
              <h2 className="row-title">{heading}</h2>
            </div>
            <div className="row-track fr-grid">
              {list.isPending ? <WideSkeletons count={12} /> : hits.map((h) => <FreeCard key={h.id} hit={h} kind={kind} />)}
              {isFetchingNextPage && <WideSkeletons count={4} />}
            </div>
            {hasNextPage && (
              <div className="grid-more" ref={end}>
                <button type="button" className="btn btn-glass" onClick={() => void fetchNextPage()} disabled={isFetchingNextPage}>
                  {isFetchingNextPage ? t('grid.loading') : t('grid.more')}
                </button>
              </div>
            )}
          </section>
        </div>
      )}
      <p className="fr-legal">{t(kind === 'klassiker' ? 'frei.legalClassic' : 'frei.legal')}</p>
    </div>
  )
}
