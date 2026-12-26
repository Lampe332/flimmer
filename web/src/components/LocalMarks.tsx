import { useI18n } from '../i18n'
import { collectionOf, type Entry } from '../lib/localLibrary'
import { allDone, isDone, isFav, position, savedAt, setDone, toggleFav, toggleSave } from '../lib/localMarks'
import Icon from './Icon'
import { showUndo } from './Toasts'

/** Watched on or off, for one episode or a whole series. The label says what a press will do. A lost position can be brought back. */
export function DoneButton({ items, name, className, size = 16 }: { items: Entry[]; name: string; className: string; size?: number }) {
  const { t, lang } = useI18n()
  const done = allDone(items)
  const press = () => {
    const started = items.some((item) => position(item.id) > 0)
    const undo = setDone(items.filter((item) => isDone(item.id) === done || position(item.id) > 0), !done)
    if (started) showUndo(`${lang === 'de' ? (done ? 'Als ungesehen markiert' : 'Als gesehen markiert') : done ? 'Marked as unwatched' : 'Marked as watched'}: ${name}`, undo)
  }
  return (
    <button
      type="button"
      className={`${className}${done ? ' is-seen' : ''}`}
      aria-pressed={done}
      aria-label={t(done ? 'mark.removeLabel' : 'mark.addLabel', { title: name })}
      title={t(done ? 'mark.unwatched' : 'mark.watched')}
      onClick={press}
    >
      <Icon name="check" size={size} stroke={2.4} />
    </button>
  )
}

/** Puts a series on the watchlist, next to the films. */
export function LocalSaveButton({ items }: { items: Entry[] }) {
  const { t } = useI18n()
  const saved = savedAt(items) > 0
  return (
    <button
      type="button"
      className={`btn btn-glass btn-lg${saved ? ' is-saved' : ''}`}
      aria-pressed={saved}
      title={saved ? t('save.removeTitle') : undefined}
      onClick={() => toggleSave(items)}
    >
      <Icon name="bookmark" size={18} solid={saved} />
      {saved ? t('save.saved') : t('save.save')}
    </button>
  )
}

export function FavButton({ items, className, size = 20 }: { items: Entry[]; className: string; size?: number }) {
  const { lang } = useI18n()
  const fav = isFav(items)
  const { title } = items[0]!
  const label = lang === 'de' ? (fav ? 'Aus Favoriten entfernen' : 'Zu Favoriten') : fav ? 'Remove from favourites' : 'Add to favourites'
  return (
    <button
      type="button"
      className={`${className} like-btn${fav ? ' is-liked' : ''}`}
      aria-pressed={fav}
      aria-label={`${label}: ${title}`}
      title={label}
      onClick={() => toggleFav(items)}
    >
      {collectionOf(items[0]!) === 'hentais' ? <Icon name="star" size={size} /> :
      <svg viewBox="0 0 24 24" width={size} height={size} aria-hidden="true">
        <path d="M12 20.2s-7.4-4.5-9-9.3C2 7.6 4.1 4.3 7.5 4.3c2 0 3.5 1.1 4.5 2.7 1-1.6 2.5-2.7 4.5-2.7 3.4 0 5.5 3.3 4.5 6.6-1.6 4.8-9 9.3-9 9.3Z" />
      </svg>}
    </button>
  )
}
