import { useState, type ComponentProps } from 'react'
import { Link } from 'react-router'
import { useI18n } from '../i18n'
import { formatClock, formatRating } from '../lib/format'
import { hubLink, localAniId, mediaTags, mediaTitle, type Media } from '../lib/hentaiApi'
import { getHentaiPrefs, setHentaiPrefs, toggleOnlineFavorite, toggleOnlineSave, useHentaiPrefs } from '../lib/hentaiPrefs'
import { hasCatalogLike, isOnlineDone, isStopped, likedAt, plain, stopWatching, toggleCatalogLike, toggleLike, toggleOnlineDone } from '../lib/hubMarks'
import { description, details, play, seriesText, tagsOf, type Entry } from '../lib/localLibrary'
import { allDone, isFav, position, resume, savedAt, setDone, toggleFav, toggleSave, upNext, useMarks } from '../lib/localMarks'
import { CardPreview, closePreview, useNestedPreview } from './CardPreview'
import { SaveControl } from './SaveButton'
import { FittedArt, useArtwork } from './HentaiArtwork'
import Icon, { type IconName } from './Icon'
import { showUndo } from './Toasts'
import '../hub-actions.css'

type Props = {
  media?: Media
  items?: Entry[]
  episode?: boolean
  catalogEpisode?: number
  continuing?: boolean
}

function HubPreview({ media, entry, ...panel }: ComponentProps<typeof CardPreview> & {
  media?: Media; entry?: Entry
}) {
  const artwork = useArtwork()
  const [broken, setBroken] = useState<string[]>([])
  const src = artwork(media, entry).find(url => !broken.includes(url))
  return <CardPreview {...panel} img={src} artwork={src &&
    <FittedArt key={src} src={src} eager onError={() => setBroken(old => [...old, src])} />} />
}

/** Metadata and explicit marks only. No playback report or account write on hover. */
export function HubActions({ media, items = [], episode, catalogEpisode, continuing }: Props) {
  const { t, lang } = useI18n()
  const de = lang === 'de'
  const prefs = useHentaiPrefs()
  const { rail, state, expand } = useNestedPreview(prefs.previews)
  useMarks()
  const first = items[0]
  if (!media && !first) return null
  const started = first && resume(items)
  const current = continuing ? started ?? first : episode ? first : undefined
  const next = first && (current ?? upNext(items).item)
  const title = media ? mediaTitle(media, lang) : first!.title
  const number = current?.episode ?? catalogEpisode
  const ep = number && t('player.episodeN', { e: number })
  const name = ep ? title + ' · ' + ep : title
  const id = media?.id ?? (first && localAniId(first))
  const stored = prefs.saved.find(m => m.id === id)
  const favorite = prefs.favorites.find(m => m.id === id)
  const localSaved = !!first && savedAt(items) > 0
  const localFav = !!first && isFav(items)
  const saved = !!stored || localSaved
  const fav = !!favorite || localFav
  const watched = current ? [current] : items
  const done = media ? isOnlineDone(media.id) : allDone(watched)
  const liked = current ? likedAt(current) > 0 : !!media && !!catalogEpisode && hasCatalogLike(media.id, catalogEpisode)
  const resumable = !!started && !isStopped(items)
  const undoRemoval = (undo: () => void) => showUndo(t('wl.removed', { title }), undo)
  // Restore just this title, keeping its timestamp and any edits made since removal.
  function restoreList(field: 'saved' | 'favorites', entry: Media) {
    const current = getHentaiPrefs()[field]
    if (current.some(m => m.id === entry.id)) return
    const before = prefs[field]
    const nextId = before[before.indexOf(entry) + 1]?.id
    const at = current.findIndex(m => m.id === nextId)
    const updated = current.slice()
    updated.splice(at < 0 ? updated.length : at, 0, entry)
    setHentaiPrefs({ [field]: updated })
  }
  function save() {
    if (!saved) return first ? toggleSave(items) : toggleOnlineSave(media!)
    if (stored) toggleOnlineSave(stored)
    const restore = localSaved && toggleSave(items)
    undoRemoval(() => {
      if (stored) restoreList('saved', stored)
      if (restore) restore()
    })
  }
  function star() {
    if (!fav) return first ? toggleFav(items) : toggleOnlineFavorite(media!)
    if (favorite) toggleOnlineFavorite(favorite)
    if (localFav) toggleFav(items)
    undoRemoval(() => {
      if (favorite) restoreList('favorites', favorite)
      if (localFav && !isFav(items)) toggleFav(items)
    })
  }
  function mark() {
    const restore = media ? toggleOnlineDone(media.id) : setDone(watched, !done)
    showUndo(de ? (done ? 'Als ungesehen markiert' : 'Als gesehen markiert') : done ? 'Marked as unwatched' : 'Marked as watched', restore)
  }
  function action(icon: IconName, label: string, onClick: () => void, active?: boolean) {
    return <button type="button" data-preview-hold="" className={'hub-action hub-' + icon} title={label}
      aria-label={label + ' · ' + name} aria-pressed={active}
      onClick={event => { if (event.detail < 2) onClick() }}>
      <Icon name={icon} size={18} stroke={2.1} solid={active && (icon === 'bookmark' || icon === 'heart')} />
    </button>
  }
  const actions = <>
    {resumable && action('close', t('watch.removeTitle'), () => {
      showUndo(de ? 'Aus Weiterschauen entfernt' : 'Removed from Continue watching', stopWatching(items))
      closePreview()
    })}
    {action('bookmark', saved ? t('save.removeTitle') : de ? 'Auf die Merkliste' : 'Add to watchlist', save, saved)}
    {action('check', t(done ? 'mark.unwatched' : 'mark.watched'), mark, done)}
    {action('star', de ? (fav ? 'Aus Favoriten entfernen' : 'Zu Favoriten') : fav ? 'Remove from favourites' : 'Add to favourites', star, fav)}
    {(current || (media && !!catalogEpisode)) && action('heart', de ? (liked ? 'Like entfernen' : 'Folge liken') : liked ? 'Unlike episode' : 'Like episode', () => {
      const restore = current ? toggleLike(current) : toggleCatalogLike(media!, catalogEpisode!)
      if (liked) undoRemoval(restore)
    }, liked)}
  </>
  const playLabel = next && position(next.id) > 0 ? t('card.resume') : t('common.play')
  const open = media ? hubLink(media.id) + (catalogEpisode ? '?episode=' + catalogEpisode : '') : details(first!)
  const playTo = next && play(next)

  function preview() {
    if (!state) return null
    // Local lists can point at a linked catalogue title, or deliberately stay on the local detail page.
    const to = state.el.querySelector('a.card-link')?.getAttribute('href') || open
    const text = (media && plain(media.description)) || (first && (current ? description(current, lang) : seriesText(items, lang)))
    const tags = media ? mediaTags(media) : tagsOf(watched)
    const year = media?.startDate?.year || media?.seasonYear || first?.info.Year
    const rating = media?.averageScore ? formatRating(media.averageScore / 10) : first?.info.Rating
    const count = media ? media.episodes : items.length
    const duration = current?.duration
    return <HubPreview state={state} title={title} year={year} rating={rating} overview={text}
      to={to} details={current ? open : to} play={playTo} playLabel={playLabel}
      media={media} entry={current ?? first}
      meta={<>
        {media?.format && <li>{media.format}</li>}
        {ep ? <li>{ep}</li> : !!count && <li>{t('hstat.epCount', { n: count })}</li>}
        {!!duration && <li>{formatClock(duration)}</li>}
        {tags.slice(0, 2).map(tag => <li key={tag}>{tag}</li>)}
      </>}
      save={state.touch ? actions : <SaveControl title={title} saved={saved} toggle={save} variant="round" />} />
  }

  return <>
    <div className="hub-rail" ref={rail}>
      {actions}
      <button type="button" className="hub-action hub-expand" aria-expanded={!!state?.touch}
        aria-label={(de ? 'Infos und Aktionen' : 'Info and actions') + ' · ' + name} onClick={expand}>
        <Icon name="info" size={20} />
      </button>
    </div>
    {!current && playTo && <span className="card-play-area">
      <Link to={playTo} className="card-play" aria-label={playLabel + ' · ' + title} title={playLabel}>
        <Icon name="play" size={20} />
      </Link>
    </span>}
    {preview()}
  </>
}
