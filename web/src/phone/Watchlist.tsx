import { memo, useMemo, useRef, useState } from 'react'
import { Link } from 'react-router'
import { useQueries, useQueryClient } from '@tanstack/react-query'
import Icon from '../components/Icon'
import { useGrowing } from '../components/ListKit'
import Sheet from '../components/Sheet'
import { showUndo, showAction, hideAction } from '../components/Toasts'
import { useI18n } from '../i18n'
import { api, playStartPath, titlePath, type Item } from '../lib/api'
import { formatRating, formatRuntime, locale } from '../lib/format'
import { phoneImage } from '../lib/platform'
import { useHistory } from '../lib/progress'
import { useTitle } from '../lib/title'
import { useWatchlist } from '../lib/watchlist'
import { Cover, Failed, ListFrame, MoreButton, PickListSheet, useLateRemove, useLists } from './liste-kopf'
import { ActionSheet, EmptyState, Segments } from './ui'

type Kind = 'all' | 'movie' | 'tv'
type Sort = 'added' | 'title' | 'year' | 'rating' | 'length'
const SORTS: Sort[] = ['added', 'title', 'year', 'rating', 'length']
const KEYS = [['watchlist'], ['history']] as const
const keyOf = (i: Pick<Item, 'type' | 'id'>) => `${i.type}:${i.id}`

const readSort = (): Sort => {
  const s = localStorage.getItem('flimmer.phoneListSort') as Sort | null
  return s && SORTS.includes(s) ? s : 'added'
}

export default function PhoneWatchlist() {
  const { t } = useI18n()
  useTitle(t('liste.tabWatchlist'))
  const qc = useQueryClient()
  const list = useWatchlist()
  const history = useHistory()
  const lists = useLists()
  const { hidden, drop, undo } = useLateRemove()
  const [kind, setKind] = useState<Kind>('all')
  const [sort, setSort] = useState<Sort>(readSort)
  const [unseen, setUnseen] = useState(false)
  const [sorting, setSorting] = useState(false)
  const [picked, setPicked] = useState<ReadonlySet<string> | null>(null)
  const [listing, setListing] = useState(false)
  const [random, setRandom] = useState<Item | null>(null)
  const [randomOpen, setRandomOpen] = useState(false)
  const shownBefore = useRef(new Set<string>())

  const items = useMemo(() => (list.data ?? []).filter((i) => !hidden.has(keyOf(i))), [list.data, hidden])
  const lengths = useQueries({
    queries: (sort === 'length' ? items : []).map((i) => ({ queryKey: ['title', i.type, String(i.id)], queryFn: () => api.title(i.type, i.id), staleTime: 3_600_000 })),
    combine: (all) => new Map(all.flatMap((q) => (q.data ? [[keyOf(q.data), q.data.runtime] as const] : []))),
  })
  const seen = useMemo(() => new Set((history.data ?? []).filter((h) => h.finished).map((h) => keyOf(h.item))), [history.data])

  const shown = useMemo(() => {
    const out = items.filter((i) => (kind === 'all' || i.type === kind) && !(unseen && seen.has(keyOf(i))))
    const last = (n: number | null | undefined) => n || Infinity
    if (sort === 'title') out.sort((a, z) => a.title.localeCompare(z.title, locale(), { numeric: true }))
    if (sort === 'year') out.sort((a, z) => Number(z.year ?? 0) - Number(a.year ?? 0))
    if (sort === 'rating') out.sort((a, z) => (z.rating ?? 0) - (a.rating ?? 0))
    if (sort === 'length') out.sort((a, z) => last(lengths.get(keyOf(a))) - last(lengths.get(keyOf(z))))
    return out
  }, [items, kind, unseen, seen, sort, lengths])
  const n = useGrowing(shown.length, `${kind}|${sort}|${unseen}`, 24, 24)
  const both = items.some((i) => i.type === 'movie') && items.some((i) => i.type === 'tv')

  const caption = (i: Item): string | null => {
    if (sort === 'year') return i.year ? String(i.year) : ''
    if (sort === 'rating') return formatRating(i.rating) ?? ''
    if (sort === 'length') return formatRuntime(lengths.get(keyOf(i)) ?? null) ?? ''
    return null
  }
  const toggle = (k: string) =>
    setPicked((old) => {
      const next = new Set(old ?? [])
      if (!next.delete(k)) next.add(k)
      return next
    })
  const chosen = items.filter((i) => picked?.has(keyOf(i)))
  const removeChosen = () => {
    const gone = chosen
    setPicked(null)
    drop(gone.map(keyOf), async () => {
      await Promise.all(gone.map((i) => api.watchlistRemove(i.type, i.id)))
      await qc.invalidateQueries({ queryKey: ['watchlist'] })
    })
    showUndo(gone.length === 1 && gone[0] ? t('wl.removed', { title: gone[0].title }) : t('hliste.removedN', { n: gone.length }), undo)
  }
  const roll = () => {
    let pool = shown.filter((i) => !shownBefore.current.has(keyOf(i)))
    if (pool.length === 0) {
      shownBefore.current.clear()
      pool = shown.length > 1 ? shown.filter((i) => i !== random) : shown
    }
    const hit = pool[Math.floor(Math.random() * pool.length)]
    if (!hit) return
    shownBefore.current.add(keyOf(hit))
    setRandom(hit)
    setRandomOpen(true)
  }

  const sortLabel: Record<Sort, string> = {
    added: t('wl.sortAdded'),
    title: t('hliste.sortTitle'),
    year: t('hliste.sortYear'),
    rating: t('wl.sortRating'),
    length: t('hliste.sortLength'),
  }
  const full = items.length > 0
  return (
    <ListFrame
      view="watchlist"
      keys={KEYS}
      actions={
        full && (
          <MoreButton
            title={t('liste.tabWatchlist')}
            actions={[
              { id: 'random', label: t('hliste.random'), icon: 'refresh', onPick: roll },
              { id: 'select', label: t('hliste.select'), icon: 'check', onPick: () => setPicked(new Set()) },
            ]}
          />
        )
      }
      dock={
        picked ? (
          <div className="hl-dock hl-pick" role="toolbar" aria-label={t('hliste.selected', { n: picked.size })}>
            <button type="button" className="p-icon-btn" aria-label={t('hliste.endSelect')} onClick={() => setPicked(null)}>
              <Icon name="close" size={22} />
            </button>
            <span className="hl-pick-n" role="status" aria-label={t('hliste.selected', { n: picked.size })}>
              {picked.size}
            </span>
            {!lists.isError && (
              <button type="button" className="hl-pick-btn" disabled={picked.size === 0} onClick={() => setListing(true)}>
                <Icon name="plus" size={20} />
                {t('hliste.toList')}
              </button>
            )}
            <button type="button" className="hl-pick-btn is-danger" disabled={picked.size === 0} onClick={removeChosen}>
              <Icon name="trash" size={20} />
              {t('wl.remove')}
            </button>
          </div>
        ) : (
          shown.length > 1 && (
            <button type="button" className="p-btn hl-dock hl-random" onClick={roll}>
              <Icon name="refresh" size={20} />
              {t('hliste.random')}
            </button>
          )
        )
      }
    >
      {full && (
        <div className="hl-tools">
          {both && (
            <Segments
              label={t('hliste.show')}
              value={kind}
              onChange={setKind}
              options={[
                { id: 'all', label: t('search.all') },
                { id: 'movie', label: t('nav.movies') },
                { id: 'tv', label: t('nav.tv') },
              ]}
            />
          )}
          <button type="button" className="hl-chip" aria-pressed={unseen} aria-label={t('hliste.unseenLong')} onClick={() => setUnseen(!unseen)}>
            <span>{t('hliste.unseen')}</span>
          </button>
          <button type="button" className="p-icon-btn hl-sort" aria-haspopup="dialog" aria-label={`${t('hliste.sort')}: ${sortLabel[sort]}`} onClick={() => setSorting(true)}>
            <Icon name="sliders" size={22} />
          </button>
        </div>
      )}

      {list.isPending ? (
        <div className="hl-grid" role="status" aria-label={t('common.loading')}>
          {Array.from({ length: 12 }, (_, i) => (
            <span key={i} className="hl-cover is-loading" />
          ))}
        </div>
      ) : list.isError && !list.data ? (
        <Failed onRetry={() => void list.refetch()} />
      ) : !full ? (
        <EmptyState icon="bookmark" title={t('wl.emptyTitle')} text={t('wl.emptyTextPhone')}>
          <Link className="p-btn" to="/filme">
            {t('wl.discoverMovies')}
          </Link>
        </EmptyState>
      ) : shown.length === 0 ? (
        <EmptyState icon="check" title={t('hliste.noneUnseen')}>
          <button type="button" className="p-btn" onClick={() => (setUnseen(false), setKind('all'))}>
            {t('hliste.showAll')}
          </button>
        </EmptyState>
      ) : (
        <ul className="hl-grid" data-picking={picked ? '' : undefined}>
          {shown.slice(0, n).map((i) => (
            <Cell key={keyOf(i)} item={i} caption={caption(i)} picking={picked !== null} on={picked?.has(keyOf(i)) ?? false} onToggle={toggle} />
          ))}
        </ul>
      )}

      <ActionSheet
        open={sorting}
        onClose={() => setSorting(false)}
        title={t('hliste.sort')}
        actions={SORTS.map((s) => ({
          id: s,
          label: sortLabel[s],
          hint: s === 'length' ? t('hliste.sortLengthHint') : undefined,
          checked: s === sort,
          onPick: () => {
            setSort(s)
            localStorage.setItem('flimmer.phoneListSort', s)
          },
        }))}
      />
      <PickListSheet
        open={listing}
        onClose={() => setListing(false)}
        items={chosen}
        onDone={(name) => {
          const count = chosen.length
          setListing(false)
          setPicked(null)
          showAction('hliste-added', t('hliste.addedTo', { n: count, name }), t('trailer.close'), () => hideAction('hliste-added'))
          window.setTimeout(() => hideAction('hliste-added'), 4000)
        }}
      />
      <Sheet open={randomOpen} onClose={() => setRandomOpen(false)} title={t('hliste.random')} className="hl-random-sheet">
        {random && <RandomPick item={random} onAgain={shown.length > 1 ? roll : undefined} />}
      </Sheet>
    </ListFrame>
  )
}

const HOLD_MS = 450

const Cell = memo(function Cell({ item, caption, picking, on, onToggle }: { item: Item; caption: string | null; picking: boolean; on: boolean; onToggle: (key: string) => void }) {
  const { t } = useI18n()
  const timer = useRef(0)
  const held = useRef(false)
  const stop = () => window.clearTimeout(timer.current)
  return (
    <li>
      <Link
        to={titlePath(item)}
        className="hl-cell"
        role={picking ? 'checkbox' : undefined}
        aria-checked={picking ? on : undefined}
        aria-label={item.year ? `${item.title}, ${item.year}` : item.title}
        draggable={false}
        onPointerDown={() => {
          held.current = false
          stop()
          timer.current = window.setTimeout(() => {
            held.current = true
            navigator.vibrate?.(12)
            onToggle(keyOf(item))
          }, HOLD_MS)
        }}
        onPointerUp={stop}
        onPointerCancel={stop}
        onPointerLeave={stop}
        onContextMenu={(e) => e.preventDefault()}
        onClick={(e) => {
          if (!held.current && !picking) return
          e.preventDefault()
          if (!held.current) onToggle(keyOf(item))
          held.current = false
        }}
      >
        <Cover item={item} />
        {picking && <span className="hl-tick" aria-hidden="true">{on && <Icon name="check" size={16} stroke={2.6} />}</span>}
        {caption !== null && <span className="hl-cap">{caption || t('common.details')}</span>}
      </Link>
    </li>
  )
})

function RandomPick({ item, onAgain }: { item: Item; onAgain?: () => void }) {
  const { t } = useI18n()
  const wide = phoneImage(item.backdrop, 'wide')
  return (
    <div className="hl-rand">
      <div className="hl-rand-art" key={keyOf(item)}>
        {wide ? <img src={wide} alt="" /> : <Cover item={item} />}
      </div>
      <h3>{item.title}</h3>
      <p className="hl-rand-meta">{[item.year, item.type === 'tv' ? t('nav.tv') : t('nav.movies'), formatRating(item.rating)].filter(Boolean).join(' · ')}</p>
      {item.overview && <p className="hl-rand-text">{item.overview}</p>}
      <Link className="p-btn" to={playStartPath(item)}>
        <Icon name="play" size={20} />
        {t('common.play')}
      </Link>
      <div className="hl-rand-more">
        {onAgain && (
          <button type="button" className="p-btn is-quiet" onClick={onAgain}>
            <Icon name="refresh" size={20} />
            {t('hliste.again')}
          </button>
        )}
        <Link className="p-btn is-quiet" to={titlePath(item)}>
          {t('common.details')}
        </Link>
      </div>
    </div>
  )
}
