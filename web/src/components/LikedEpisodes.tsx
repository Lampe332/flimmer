import { useState } from 'react'
import { Link } from 'react-router'
import { useI18n } from '../i18n'
import { hubLink, isBlocked, localAniId, mediaCover, mediaTitle, tagKey, type Media } from '../lib/hentaiApi'
import { useHentaiPrefs } from '../lib/hentaiPrefs'
import { catalogLikes, hasCatalogLike, likedAt, toggleCatalogLike, toggleLike } from '../lib/hubMarks'
import { image, play, type Entry } from '../lib/localLibrary'
import { blockedTags, useMarks } from '../lib/localMarks'
import { formatClock } from '../lib/format'
import { HubActions } from './HubActions'
import { showUndo } from './Toasts'
import Icon from './Icon'
import '../hub-likes.css'

type LikeTarget = { item: Entry } | { media: Media; episode: number }

export function LikeButton(props: LikeTarget) {
  const { lang, t } = useI18n()
  const de = lang === 'de'
  useMarks()
  const local = 'item' in props
  const title = local ? props.item.title : mediaTitle(props.media, lang)
  const number = local ? props.item.episode : props.episode
  const liked = local ? !!likedAt(props.item) : hasCatalogLike(props.media.id, number)
  const label = liked ? de ? 'Like entfernen' : 'Unlike episode' : de ? 'Folge liken' : 'Like episode'
  const press = () => {
    const undo = local ? toggleLike(props.item) : toggleCatalogLike(props.media, number)
    if (liked) showUndo(de ? 'Like entfernt' : 'Like removed', undo)
  }
  return <button type="button" className="hub-like" title={label} aria-pressed={liked}
    aria-label={[label, title, t('player.episodeN', { e: number })].join(' · ')} onClick={press}>
    <Icon name="heart" solid={liked} size={18} />
  </button>
}

type Liked = LikeTarget & { key: string; title: string; number: number; at: number }
export default function LikedEpisodes({ items }: { items: Entry[] }) {
  const { lang, t } = useI18n()
  const de = lang === 'de'
  const { online } = useHentaiPrefs()
  const [sort, setSort] = useState('recent')
  const [term, setTerm] = useState('')
  useMarks()
  const blocked = blockedTags('hentais')
  const exclude = new Set(blocked.map(tagKey))
  const local = new Set(items.map(x => localAniId(x) + '.' + x.episode))
  const rows: Liked[] = []
  for (const item of items) {
    const at = likedAt(item)
    if (at && !item.genres.some(g => exclude.has(tagKey(g)))) {
      rows.push({ item, number: item.episode, at, key: item.id, title: item.title })
    }
  }
  for (const { media, episode, at } of catalogLikes()) {
    const key = media.id + '.' + episode
    if (!local.has(key) && !isBlocked(media, blocked)) {
      rows.push({ media, episode, at, key, title: mediaTitle(media, lang), number: episode })
    }
  }
  const visible = rows.filter(row => row.title.toLowerCase().includes(term.trim().toLowerCase()))
    .sort((a, b) => sort === 'title' ? a.title.localeCompare(b.title, lang) || a.number - b.number
      : sort === 'oldest' ? a.at - b.at : b.at - a.at)
  return <section className="hub-likes">
    <div className="hub-likes-bar">
      <h1>{de ? 'Gelikte Folgen' : 'Liked episodes'} <small>{rows.length}</small></h1>
      {!!rows.length && <>
        <label><Icon name="search" size={16} /><input type="search" aria-label={de ? 'Likes durchsuchen' : 'Search likes'}
          placeholder={de ? 'Titel suchen' : 'Search titles'} value={term} onChange={e => setTerm(e.target.value)} /></label>
        <select value={sort} onChange={e => setSort(e.target.value)} aria-label={t('wl.sortLabel')}>
          <option value="recent">{de ? 'Zuletzt gelikt' : 'Recently liked'}</option>
          <option value="oldest">{de ? 'Älteste Likes' : 'Oldest likes'}</option>
          <option value="title">{t('wl.sortTitle')}</option>
        </select>
      </>}
    </div>
    {!rows.length ? <div className="hub-like-empty">
      <Icon name="heart" size={38} />
      <p>{de ? 'Tippe bei einer Folge auf das Herz, um sie hier wiederzufinden.' : 'Tap the heart on an episode to find it here later.'}</p>
      <Link className="btn btn-primary" to="/hentais/search">{de ? 'Titel entdecken' : 'Discover titles'}</Link>
    </div> : !visible.length ? <p role="status">{de ? 'Keine passenden Folgen.' : 'No matching episodes.'}</p> :
    <div className="hub-liked-grid">{visible.map(row => {
      const here = 'item' in row
      const src = here ? image(row.item) : online ? mediaCover(row.media) : undefined
      const to = here ? play(row.item) : hubLink(row.media.id) + '?episode=' + row.number
      const body = <>
        <div className="hub-liked-art">
          {src ? <img src={src} loading="lazy" alt="" /> : <Icon name="layers" size={28} />}
          {here && <span><Icon name="play" size={14} />{formatClock(row.item.duration)}</span>}
        </div>
        <h3 className="card-title">{row.title}</h3>
        <p className="card-meta"><span>{t('player.episodeN', { e: row.number })}</span>
          <span>{here ? row.item.info.Brand : online ? 'AniList' : 'Offline'}</span></p>
      </>
      return <article key={row.key} className="card card-wide">
        {here || online ? <Link className="card-link" to={to}>{body}</Link> : <div>{body}</div>}
        {here ? <HubActions items={[row.item]} episode /> : online
          ? <HubActions media={row.media} catalogEpisode={row.number} /> : <LikeButton {...row} />}
      </article>
    })}</div>}
  </section>
}
