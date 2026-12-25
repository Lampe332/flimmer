import { useQueries, useQuery } from '@tanstack/react-query'
import { useMemo, useState } from 'react'
import { Link, useNavigate } from 'react-router'
import Icon from '../components/Icon'
import {
  countKinds,
  GridSkeleton,
  itemKey,
  KindFilter,
  LibraryPage,
  ListEmpty,
  ListPicker,
  liveKind,
  SelectBox,
  ShuffleIcon,
  TitleCard,
  useGrowing,
  useLists,
  type Kind,
} from '../components/ListKit'
import { CoverShelf, useTrending } from '../components/ResultGrid'
import { ErrorState } from '../components/States'
import { useI18n } from '../i18n'
import { api, titlePath, type Item } from '../lib/api'
import { locale } from '../lib/format'
import { ratio, useContinue, useNewEpisodes } from '../lib/progress'
import { cardTilt } from '../lib/tilt'
import { useTitle } from '../lib/title'
import { useWatchlist, useWatchToggle } from '../lib/watchlist'

type Sort = 'added' | 'title' | 'year' | 'rating'

export default function Watchlist() {
  const { t } = useI18n()
  const navigate = useNavigate()
  const { data, isPending, error, refetch } = useWatchlist()
  const trending = useTrending()
  useTitle(t('nav.watchlist'))
  const [kind, setKind] = useState<Kind>('all')
  const [sort, setSort] = useState<Sort>('added')
  const [hide, setHide] = useState(false)
  const [picking, setPicking] = useState<Item | null>(null)

  const list = useMemo(() => data ?? [], [data])
  const seen = useSeenTitles(list, hide)
  const open = useMemo(() => (hide ? list.filter((i) => !seen.has(itemKey(i))) : list), [list, hide, seen])
  const counts = countKinds(open.map((i) => i.type))
  const k = liveKind(kind, counts)
  const shown = useMemo(() => {
    const f = k === 'all' ? [...open] : open.filter((i) => i.type === k)
    if (sort === 'title') f.sort((a, b) => a.title.localeCompare(b.title, locale()))
    if (sort === 'year') f.sort((a, b) => (b.year ?? 0) - (a.year ?? 0))
    if (sort === 'rating') f.sort((a, b) => (b.rating ?? 0) - (a.rating ?? 0))
    return f
  }, [open, k, sort])
  const cards = useGrowing(shown.length, `${k}:${sort}:${hide}`)
  const marks = useMarks()
  const lists = useLists()
  const ideas = useMemo(() => {
    const saved = new Set(list.map(itemKey))
    return trending.filter((i) => !saved.has(itemKey(i))).slice(0, 12)
  }, [list, trending])

  if (error) {
    return (
      <LibraryPage title={t('nav.watchlist')}>
        <ErrorState error={error} onRetry={() => void refetch()} />
      </LibraryPage>
    )
  }
  if (isPending) {
    return (
      <LibraryPage title={t('nav.watchlist')}>
        <div className="ml-bar is-loading" />
        <GridSkeleton />
      </LibraryPage>
    )
  }
  if (list.length === 0) {
    return (
      <LibraryPage title={t('nav.watchlist')}>
        <ListEmpty title={t('wl.emptyTitle')} text={t('wl.emptyText')} art={trending.flatMap((i) => i.poster ?? [])}>
          <Link to="/filme" className="btn btn-primary">
            {t('wl.discoverMovies')}
          </Link>
          <Link to="/serien" className="btn btn-glass">
            {t('wl.discoverTv')}
          </Link>
        </ListEmpty>
        <div className="ml-shelf"><CoverShelf title={t('search.trending')} items={trending.slice(0, 12)} /></div>
      </LibraryPage>
    )
  }

  const random = () => {
    const x = shown[Math.floor(Math.random() * shown.length)]
    if (x) navigate(titlePath(x))
  }

  return (
    <LibraryPage title={t('nav.watchlist')}>
      <div className="ml-bar">
        <KindFilter value={k} counts={counts} onChange={setKind} />
        <div className="ml-bar-end">
          <button type="button" className="ml-chip" aria-pressed={hide} onClick={() => setHide(!hide)}>
            <Icon name="eyeOff" size={17} />
            <span>{t('liste.hideSeen')}</span>
          </button>
          <SelectBox
            label={t('wl.sortLabel')}
            value={sort}
            onChange={setSort}
            options={[
              { id: 'added', label: t('wl.sortAdded') },
              { id: 'title', label: t('liste.sortTitle') },
              { id: 'year', label: t('liste.sortYear') },
              { id: 'rating', label: t('wl.sortRating') },
            ]}
          />
          <button type="button" className="ml-chip" onClick={random} disabled={shown.length === 0} title={t('liste.randomHint')}>
            <ShuffleIcon />
            <span>{t('liste.random')}</span>
          </button>
        </div>
      </div>

      {shown.length === 0 ? (
        <div className="ml-none">
          <p>{t('liste.allSeen')}</p>
          <button type="button" className="btn btn-glass btn-s" onClick={() => setHide(false)}>
            {t('liste.showAll')}
          </button>
        </div>
      ) : (
        <div className="row-track ml-grid" ref={cardTilt}>
          {shown.slice(0, cards).map((item) => (
            <SavedCard
              key={itemKey(item)}
              item={item}
              part={marks.part.get(itemKey(item))}
              fresh={marks.fresh.get(itemKey(item))}
              onList={lists.data ? setPicking : undefined}
            />
          ))}
        </div>
      )}

      <div className="ml-shelf"><CoverShelf title={t('search.trending')} items={ideas} /></div>
      {picking && <ListPicker item={picking} onClose={() => setPicking(null)} />}
    </LibraryPage>
  )
}

function SavedCard({ item, part, fresh, onList }: { item: Item; part?: number; fresh?: number; onList?: (i: Item) => void }) {
  const { t } = useI18n()
  const { toggle } = useWatchToggle(item)
  return (
    <TitleCard
      item={item}
      part={part}
      fresh={fresh}
      removeLabel={t('wl.remove')}
      onRemove={toggle}
      onList={onList && (() => onList(item))}
    />
  )
}

/** What the covers carry: the watched share of a started title and the number of new episodes. */
export function useMarks() {
  const { data: going } = useContinue()
  const { data: fresh } = useNewEpisodes()
  return useMemo(
    () => ({
      part: new Map((going ?? []).filter((x) => !x.up_next).map((x) => [itemKey(x.item), ratio(x.position, x.duration)])),
      fresh: new Map((fresh ?? []).map((x) => [itemKey(x.item), x.count])),
    }),
    [going, fresh],
  )
}

/** Titles watched to the end. A show counts once every episode of its seasons is in the history; asked only while hiding them. */
function useSeenTitles(list: Item[], on: boolean): Set<string> {
  const { data } = useQuery({ queryKey: ['history', 'stats'], queryFn: () => api.historyStats(), enabled: on, staleTime: 60_000 })
  const done = useMemo(() => {
    const m = new Map<string, Set<string>>()
    for (const e of data?.entries ?? []) {
      if (!e.finished) continue
      const id = itemKey(e.item)
      const eps = m.get(id) ?? new Set()
      if (e.season !== 0) eps.add(`${e.season}:${e.episode}`)
      m.set(id, eps)
    }
    return m
  }, [data])
  const shows = on ? list.filter((i) => i.type === 'tv' && done.has(itemKey(i))) : []
  const seen = new Set(on ? list.filter((i) => i.type === 'movie' && done.has(itemKey(i))).map(itemKey) : [])
  const full = useQueries({
    queries: shows.map((i) => ({ queryKey: ['title', i.type, i.id], queryFn: () => api.title(i.type, i.id), staleTime: 600_000 })),
  })
  full.forEach((q, n) => {
    const show = shows[n]
    if (!q.data || !show) return
    const total = q.data.seasons.reduce((sum, s) => sum + (s.season_number > 0 ? s.episode_count : 0), 0)
    if (total > 0 && (done.get(itemKey(show))?.size ?? 0) >= total) seen.add(itemKey(show))
  })
  // a stable value for the memo above: the same titles give the same set
  const sig = [...seen].join()
  return useMemo(() => new Set(sig ? sig.split(',') : []), [sig])
}
