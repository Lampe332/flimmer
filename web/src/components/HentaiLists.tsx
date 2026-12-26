import { useRef, useState } from 'react'
import { Link } from 'react-router'
import { useQuery } from '@tanstack/react-query'
import { useI18n } from '../i18n'
import { getHentaiPrefs, useHentaiPrefs, setHentaiPrefs } from '../lib/hentaiPrefs'
import { catalogImage, hentaiApi, hubLink, isBlocked, localAniId, mediaCover, mediaTitle, tagKey, type Media } from '../lib/hentaiApi'
import { coverOf, details, groupTitles, image, play, seriesText, type Entry } from '../lib/localLibrary'
import { blockedTags, isFav, savedAt, toggleFav, toggleSave, upNext, useMarks } from '../lib/localMarks'
import { plain } from '../lib/hubMarks'
import { useFocusReturn } from './PosterCard'
import { cardTilt } from '../lib/tilt'
import { dragRef } from '../lib/dragScroll'
import { formatRating } from '../lib/format'
import { useGrowing } from './ListKit'
import { StageEmpty as ListEmpty } from './ListStage'
import { HubActions } from './HubActions'
import { HentaiCard } from './HentaiHome'
import { showUndo } from './Toasts'
import Row from './Row'
import Icon from './Icon'
import '../lists.css'
import '../hentai-lists.css'

type Pick = { id: string; title: string; to: string; poster?: string; bg?: string; year?: number; score: number; date: number; entries?: Entry[]; media?: Media }
type Props = { items: Entry[]; saved: boolean }
const fold = (text: string) => text.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().replace(/ß/g, 'ss')

function matches(pick: Pick, words: string[]) {
  const imported = pick.entries?.[0] as (Entry & { anilist?: Partial<Media> }) | undefined
  const media = pick.media ?? imported?.anilist
  const titles = [pick.title, ...Object.values(media?.title ?? {}), ...(media?.synonyms ?? [])]
  const index = fold(titles.join(' '))
  return words.every(word => index.includes(word))
}

export default function HentaiLists(props: Props) {
  return <List key={props.saved ? 'saved' : 'favorites'} {...props} />
}

function List({ items, saved }: Props) {
  useFocusReturn()
  const { t, lang } = useI18n()
  const de = lang === 'de'
  const prefs = useHentaiPrefs()
  const field = saved ? 'saved' : 'favorites'
  const [sort, setSort] = useState('added')
  const [focus, setFocus] = useState<string>()
  const [term, setTerm] = useState('')
  const [localOnly, setLocalOnly] = useState(false)
  const search = useRef<HTMLInputElement>(null)
  useMarks()
  const blocked = blockedTags('hentais')
  const excluded = new Set(blocked.map(tagKey))
  const available = items.filter(x => !x.genres.some(t => excluded.has(tagKey(t))))
  const catalog = useQuery({
    queryKey: ['hentai', 'home'], queryFn: ({ signal }) => hentaiApi.home(signal),
    retry: false, enabled: prefs.online, staleTime: 600000, refetchOnWindowFocus: false,
  })
  const online = prefs.online ? catalog.data?.popular ?? [] : []
  const rows = new Map<string, Pick>()
  for (const media of prefs[field]) {
    if (isBlocked(media, blocked)) continue
    const id = String(media.id)
    rows.set(id, { id, media, title: mediaTitle(media, lang), to: hubLink(media.id),
      poster: prefs.online ? mediaCover(media) : undefined, bg: prefs.online ? catalogImage(media.bannerImage) : undefined,
      year: media.startDate?.year ?? media.seasonYear ?? undefined, score: (media.averageScore ?? 0) / 10,
      date: (media as Media & { addedAt?: number }).addedAt ?? 0 })
  }
  for (const [key, group] of groupTitles(available)) {
    const first = group[0]!
    const aid = localAniId(first)
    const id = aid ? String(aid) : 'local:' + key
    const linked = rows.get(id)
    if (!linked && !(saved ? savedAt(group) : isFav(group))) continue
    rows.set(id, { id, title: first.title, to: !localOnly && prefs.online && aid ? '/hentais/online/' + aid : details(first),
      poster: coverOf(first), bg: linked?.bg || image(first),
      year: Number(first.info.Year) || linked?.year, score: Number(first.info.Rating) || linked?.score || 0,
      date: Math.max(linked?.date ?? 0, saved ? savedAt(group) : 0), entries: group, media: linked?.media })
  }
  const all = [...rows.values()]
  const words = fold(term).split(/\s+/).filter(Boolean)
  const filtered = localOnly || words.length > 0
  const localCount = all.filter(x => x.entries).length
  const list = all.filter(x => (!localOnly || x.entries) && (!words.length || matches(x, words)))
    .sort((a, b) => sort === 'title' ? a.title.localeCompare(b.title, lang, { numeric: true, sensitivity: 'base' })
      : sort === 'rating' ? b.score - a.score : b.date - a.date)
  const shown = useGrowing(list.length, JSON.stringify([field, sort, localOnly, term]))
  const picks = list.slice(0, 6)
  const spot = picks.find(x => x.id === focus) ?? picks[0]
  const name = saved ? t('nav.watchlist') : de ? 'Favoriten' : 'Favourites'
  const icon = saved ? 'bookmark' : 'star'
  const ideas = online.filter(m => !rows.has(String(m.id)) && !isBlocked(m, blocked))
  const discovery = (!rows.size || !filtered) && !!ideas.length && <div className="shelves" ref={cardTilt}><Row title={de ? 'Beliebt auf AniList' : 'Popular on AniList'}>
    {ideas.map(m => <HentaiCard key={m.id} media={m} />)}
  </Row></div>
  function remove(p: Pick) {
    const group = p.entries
    const fromList = group && saved && savedAt(group) ? toggleSave(group) : null
    const fromFav = group && !saved && isFav(group)
    if (fromFav) toggleFav(group)
    const prior = getHentaiPrefs()[field]
    const removed = prior.find(m => m.id === p.media?.id)
    if (removed) setHentaiPrefs({ [field]: prior.filter(m => m.id !== removed.id) })
    setFocus(undefined)
    if (rows.size === 1) {
      setTerm('')
      setLocalOnly(false)
    }
    showUndo(t('hist.removed', { title: p.title }), () => {
      if (group && !savedAt(group)) fromList?.()
      if (fromFav && !isFav(group)) toggleFav(group)
      // Restore one title only. Adds and removals made during the toast survive.
      const current = getHentaiPrefs()[field]
      if (!removed || current.some(m => m.id === removed.id)) return
      const next = prior[prior.indexOf(removed) + 1]
      const at = current.findIndex(m => m.id === next?.id)
      const updated = current.slice()
      updated.splice(at < 0 ? updated.length : at, 0, removed)
      setHentaiPrefs({ [field]: updated })
    })
  }
  if (!rows.size) return <div className="home pg lx">
    <ListEmpty icon={icon} title={name} text={saved ? (de ? 'Mit „Merken“ legst du Titel für später ab.' : 'Save a title to watch later.')
      : de ? 'Mit dem Stern fügst du Titel zu deinen Favoriten hinzu.' : 'Use the star to add your favourites.'}
      bg={catalogImage(ideas[0]?.bannerImage) ?? null} art={ideas.map(mediaCover).filter((x): x is string => !!x).slice(0, 3)}>
      <Link className="btn btn-primary btn-lg" to="/hentais/search"><Icon name="search" size={18} />{de ? 'Titel entdecken' : 'Discover titles'}</Link>
    </ListEmpty>{discovery}
  </div>
  const next = spot?.entries && upNext(spot.entries)
  const text = spot?.entries ? seriesText(spot.entries, lang) : plain(spot?.media?.description ?? null)
  const searchLabel = de ? name + ' durchsuchen' : 'Search ' + name.toLowerCase()
  const removeLabel = saved ? t('save.removeTitle') : de ? 'Aus Favoriten entfernen' : 'Remove from favourites'
  return <div className="home pg lx hh-list">
    {spot ? <section className="lx-spot">
      <div className={'lx-spot-bg' + (spot.bg ? '' : ' is-poster')} key={spot.id} aria-hidden="true">
        {(spot.bg || spot.poster) && <img src={spot.bg || spot.poster} alt="" />}
      </div>
      <div className="lx-spot-body">
        <h1 className="lx-kicker"><Icon name={icon} size={15} />{name}<span className="lx-kicker-n">{t('hstat.titleCount', { n: rows.size })}</span></h1>
        <h2 className="lx-spot-title"><Link to={spot.to}>{spot.title}</Link></h2>
        <p className="lx-spot-meta">
          {!!spot.year && <span>{spot.year}</span>}
          {spot.entries ? <span>{de ? 'Lokal' : 'Local'}</span> : <span>AniList</span>}
          {!!spot.score && <span className="lx-rating"><Icon name="star" size={13} solid />{formatRating(spot.score)}</span>}
        </p>
        {text && <p className="lx-spot-text">{text}</p>}
        <div className="lx-actions">
          <Link className="btn btn-primary btn-lg" to={spot.to}><Icon name="info" size={18} />{t('common.details')}</Link>
          {next && <Link className="btn btn-glass btn-lg" to={play(next.item)}><Icon name="play" size={18} />{next.mode === 'resume' ? t('card.resume') : t('common.play')}</Link>}
          <button type="button" className="btn btn-round lx-remove" onClick={() => remove(spot)} title={removeLabel} aria-label={removeLabel + ' · ' + spot.title}><Icon name="close" size={18} /></button>
        </div>
      </div>
      {list.length > 1 && <div className="lx-picks" role="group" aria-label={name} ref={dragRef}>
        {picks.map(x => <button type="button" className="lx-pick" key={x.id} aria-label={x.title} aria-pressed={spot.id===x.id} onClick={() => setFocus(x.id)}>
          {x.poster ? <img src={x.poster} alt="" /> : <Icon name="layers" size={20} />}
        </button>)}
      </div>}
    </section> : <section className="lx-spot hh-no-hit">
      <div className="lx-spot-body">
        <h1 className="lx-kicker"><Icon name={icon} size={15} />{name}</h1>
        <h2 className="row-title">{de ? 'Keine passenden Titel' : 'No matching titles'}</h2>
        <button type="button" className="btn btn-glass" onClick={() => {
          setTerm('')
          setLocalOnly(false)
          search.current?.focus()
        }}>{de ? 'Filter zurücksetzen' : 'Reset filters'}</button>
      </div>
    </section>}
    <div className="lx-bar">
      <h2 className="row-title" aria-live="polite">
        {filtered ? de ? 'Treffer' : 'Results' : name}
        <small>{filtered ? list.length + ' / ' + rows.size : rows.size}</small>
      </h2>
      <label className="hh-list-search">
        <Icon name="search" size={17} />
        <input type="search" ref={search} value={term} placeholder={searchLabel} aria-label={searchLabel}
          autoComplete="off" spellCheck={false} maxLength={160}
          onChange={event => { setTerm(event.target.value); setFocus(undefined) }} />
      </label>
      {((localCount > 0 && localCount < rows.size) || localOnly) && <button type="button" className="hh-list-local"
        aria-pressed={localOnly} onClick={() => { setLocalOnly(!localOnly); setFocus(undefined) }}>
        <Icon name={localOnly ? 'check' : 'folder'} size={16} />{de ? 'Nur lokal' : 'Local only'} <span>{localCount}</span>
      </button>}
      {rows.size > 1 && <label className="lx-sort"><span className="sr-only">{t('wl.sortLabel')}</span>
        <select value={sort} onChange={e => { setSort(e.target.value); setFocus(undefined) }}>
          <option value="added">{saved ? t('wl.sortAdded') : de ? 'Standard' : 'Default'}</option>
          <option value="title">{t('wl.sortTitle')}</option><option value="rating">{t('wl.sortRating')}</option>
        </select><Icon name="down" size={15} />
      </label>}
    </div>
    <div className="shelves" ref={cardTilt}>
      <section className="row" aria-label={name}><div className="row-track lx-grid">
        {list.slice(0, shown).map(x => <article key={x.id} className="card">
          <Link className="card-link" to={x.to}>
            <div className="card-poster">
              {x.poster ? <img src={x.poster} loading="lazy" alt="" /> : <span className="hc-placeholder"><Icon name="layers" size={28} /></span>}
              {x.entries && <span className="hc-local"><Icon name="folder" size={13} />{de ? 'Lokal' : 'Local'}</span>}
            </div>
            <h3 className="card-title">{x.title}</h3>
            <p className="card-meta">{x.year || ''}{!!x.score && <span className="now-rating"><Icon name="star" size={13} />{formatRating(x.score)}</span>}</p>
          </Link>
          <HubActions items={x.entries} media={x.media} />
        </article>)}
      </div></section>
    </div>
    {discovery}
  </div>
}
