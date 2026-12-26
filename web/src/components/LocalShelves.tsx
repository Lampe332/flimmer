import { Link } from 'react-router'
import { useI18n } from '../i18n'
import { collectionOf, coverOf, details, groupTitles, image, names, play, season, useLibrary, type Collection, type Entry } from '../lib/localLibrary'
import { forgetSeen, isDone, position, savedAt, seenAt, toggleSave, useMarks } from '../lib/localMarks'
import { useScreenLock } from '../lib/hentaiLock'
import { useHentaisTab, useLocalPages } from '../lib/localTab'
import { HistoryCard, type HistoryRow } from './HistoryCard'
import Icon from './Icon'
import Row from './Row'
import { showUndo } from './Toasts'

/** What the videos on this PC add to Watchlist and History. A hidden "Hentais" tab hides its entries there as well. */
function useShown() {
  const available = useScreenLock() === 'off'
  const on = useLocalPages() && available
  const hentais = useHentaisTab()
  useMarks()
  const entries = useLibrary(on).data ?? []
  const shown: Collection[] = !on ? [] : hentais ? ['local', 'hentais'] : ['local']
  return shown.map((collection) => ({ collection, entries: entries.filter((item) => collectionOf(item) === collection) }))
}

/** How many entries the shelves below add to a page; null while the library is still loading. */
export function useLocalCount(kind: 'saved' | 'seen'): number | null {
  const available = useScreenLock() === 'off'
  const loading = useLibrary(useLocalPages() && available).isLoading
  const lists = useShown().map(({ entries }) => (kind === 'seen' ? entries.filter((item) => seenAt(item) > 0) : savedOf(entries)).length)
  return loading ? null : lists.reduce((sum, n) => sum + n, 0)
}
const savedOf = (entries: Entry[]) =>
  [...groupTitles(entries).values()].filter((items) => savedAt(items) > 0).sort((a, b) => savedAt(b) - savedAt(a))

function SavedCard({ items }: { items: Entry[] }) {
  const { t } = useI18n()
  const first = items[0]!
  return (
    <article className="card">
      <Link className="card-link" to={details(first)} state={{ fromCollection: collectionOf(first) }}>
        <div className="card-poster">
          <img src={coverOf(first)} alt="" loading="lazy" decoding="async" />
          <span className="card-shade" aria-hidden="true" />
        </div>
        <h3 className="card-title">{first.title}</h3>
        <p className="card-meta">
          <span>{first.info.Year}</span>
          <span>{t('hstat.epCount', { n: items.length })}</span>
        </p>
      </Link>
      <button
        type="button"
        className="save-chip card-remove"
        aria-label={t('save.removeLabel', { title: first.title })}
        title={t('save.removeTitle')}
        onClick={() => showUndo(t('hist.removed', { title: first.title }), toggleSave(items))}
      >
        <Icon name="close" size={15} stroke={2.2} />
      </button>
    </article>
  )
}

export function LocalWatchlist() {
  return useShown().map(({ collection, entries }) => {
    const saved = savedOf(entries)
    return saved.length > 0 && (
      <Row key={collection} title={names[collection]}>
        {saved.map((items) => <SavedCard key={items[0]!.id} items={items} />)}
      </Row>
    )
  })
}

const rowOf = (item: Entry): HistoryRow => ({
  entry: 0,
  item: { id: 0, type: 'tv', title: item.title, year: Number(item.info.Year) || null, poster: null, backdrop: null, rating: null, overview: '' },
  season: season(item),
  episode: item.episode,
  episode_name: null,
  still: image(item),
  position: position(item.id),
  duration: item.duration,
  finished: isDone(item.id) && !position(item.id),
  watched_at: new Date(seenAt(item)).toISOString(),
})

export function LocalHistory() {
  const { t } = useI18n()
  const today = new Date().toDateString()
  return useShown().map(({ collection, entries }) => {
    const seen = entries.filter((item) => seenAt(item) > 0).sort((a, b) => seenAt(b) - seenAt(a)).slice(0, 30)
    return seen.length > 0 && (
      <Row key={collection} title={names[collection]} look="wide">
        {seen.map((item) => (
          <HistoryCard
            key={item.id}
            h={rowOf(item)}
            dated={new Date(seenAt(item)).toDateString() !== today}
            links={{ title: details(item), play: play(item), state: { fromCollection: collection } }}
            onRemove={() => showUndo(t('hist.removed', { title: item.title }), forgetSeen([item.id]))}
          />
        ))}
      </Row>
    )
  })
}
