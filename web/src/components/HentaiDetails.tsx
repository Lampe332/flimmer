import { plain, isOnlineDone, toggleOnlineDone } from '../lib/hubMarks'
import { HubActions } from './HubActions'
import HentaiCast from './HentaiCast'
import { showUndo } from './Toasts'
import { useQuery } from '@tanstack/react-query'
import { useEffect, useState, type PointerEvent } from 'react'
import { Link, useNavigate } from 'react-router'
import { useI18n } from '../i18n'
import { formatClock, formatDate, formatRating, formatRuntime } from '../lib/format'
import { hentaiApi, isBlocked, localAniId, mediaCover, tagKey, mediaTitle, type Media } from '../lib/hentaiApi'
import { toggleOnlineFavorite, toggleOnlineSave, useHentaiPrefs } from '../lib/hentaiPrefs'
import { collectionOf, coverOf, details, play, seriesText, type Entry } from '../lib/localLibrary'
import { blockedTags, position, upNext, useMarks } from '../lib/localMarks'
import { CatalogArt, browseLink, TagLinks } from './HentaiHome'
import HentaiEpisodeGuide from './HentaiEpisodeGuide'
import { titleStep } from './HentaiSpotlight'
import { FavButton, LocalSaveButton } from './LocalMarks'
import LocalRoom from './LocalRoom'
import Icon from './Icon'
import Row from './Row'
import Overview from './Overview'
import { canTilt, cardTilt, tiltDrop, tiltMove, tiltRelease } from '../lib/tilt'
import '../local.css'
import '../hentai-home.css'
import '../hub-title.css'

function release(date: Media['startDate']) {
  if (!date?.year) return null
  if (!date.month || !date.day) return String(date.year)
  return formatDate([date.year, String(date.month).padStart(2, '0'), String(date.day).padStart(2, '0')].join('-') + 'T12:00:00')
}

// The relations payload contains only a title and artwork. Request full metadata
// only after the viewer settles on a related title, sharing the normal detail cache.
type Related = NonNullable<Media['relations']>['edges'][number]['node']
function RelatedCard({ node, items }: { node: Related; items: Entry[] }) {
  const { lang } = useI18n()
  const { online } = useHentaiPrefs()
  const [interested, setInterested] = useState(false)
  const [load, setLoad] = useState(false)
  useEffect(() => {
    if (!interested || load) return
    const delay = window.setTimeout(() => setLoad(true), 240)
    return () => window.clearTimeout(delay)
  }, [interested, load])
  const { data } = useQuery({
    queryKey: ['hentai', 'title', node.id], queryFn: ({ signal }) => hentaiApi.title(node.id, signal),
    enabled: online && load, staleTime: 600000, retry: false, refetchOnWindowFocus: false,
  })
  return <article className="card hc-card" onPointerEnter={() => setInterested(true)} onPointerLeave={() => setInterested(false)}
    onFocus={() => setInterested(true)} onBlur={() => setInterested(false)}>
    <Link to={'/hentais/online/' + node.id} className="card-link">
      <div className="card-poster"><CatalogArt src={online ? mediaCover(node) : undefined} /></div>
      <h3 className="card-title">{mediaTitle(node, lang)}</h3>
    </Link>
    {data && <HubActions media={data} items={items} />}
  </article>
}

const lean = (e: PointerEvent<HTMLElement>) => {
  if (e.pointerType === 'mouse' && canTilt()) tiltMove(e.currentTarget, e.clientX, e.clientY, { max: 8, grow: 0.03 })
}

export default function HentaiDetails({ items, id }: { items: Entry[]; id: number }) {
  const { lang, t } = useI18n()
  const de = lang === 'de'
  const navigate = useNavigate()
  const { online, saved, favorites } = useHentaiPrefs()
  useMarks()
  const blocked = blockedTags('hentais')
  const valid = Number.isSafeInteger(id) && id > 0
  const query = useQuery({
    queryKey: ['hentai', 'title', id], queryFn: ({ signal }) => hentaiApi.title(id, signal),
    enabled: valid && online, retry: false, staleTime: 10 * 60_000, refetchOnWindowFocus: false,
  })
  const local = items.filter(x => collectionOf(x) === 'hentais' && localAniId(x) === id &&
    !x.genres.some(tag => blocked.some(b => tagKey(b) === tagKey(tag)))).sort((a, b) => a.episode - b.episode)
  const first = local[0]
  const savedItem = saved.find(m => m.id === id)
  const favorite = favorites.find(m => m.id === id)
  const media = (online && query.data) || savedItem || favorite
  const back = <button className="hc-back" type="button" onClick={() => {
    if (window.history.state?.idx > 0) void navigate(-1)
    else void navigate('/hentais', { replace: true })
  }}><Icon name="arrowLeft" size={19} />{t('player.back')}</button>

  if (!valid || !media || media.id !== id || isBlocked(media, blocked)) {
    const loading = query.isLoading && online
    return <section className="hc-detail hc-loading">{back}
      <div className="hc-note" role="status">
        {!valid ? de ? 'Ungültiger Titel.' : 'Invalid title.'
          : loading ? de ? 'Titel wird geladen …' : 'Loading title…'
            : media ? de ? 'Titel ausgeblendet.' : 'Title hidden.'
              : !online ? de ? 'Der Online-Katalog ist ausgeschaltet.' : 'The online catalog is off.'
                : de ? 'Titel aktuell nicht verfügbar.' : 'Title currently unavailable.'}
        {first && <Link className="btn btn-glass" to={details(first)}>{de ? 'Lokale Folgen' : 'Local episodes'}</Link>}
        {valid && online && query.isError && <button className="btn btn-glass" onClick={() => void query.refetch()}>{de ? 'Neu laden' : 'Reload'}</button>}
        {!online && <Link className="btn btn-glass" to="/hentais/settings">{de ? 'Einstellungen' : 'Settings'}</Link>}
      </div>
    </section>
  }
  const title = mediaTitle(media, lang)
  const aliases = [...new Set([media.title.native, media.title.romaji, media.title.english, ...media.synonyms].filter(value => value && value !== title))]
  const description = (de && first && seriesText(local, lang)) || plain(media.description) || (first && seriesText(local, lang))
  const poster = (online && mediaCover(media)) || (first && coverOf(first))
  const next = first && upNext(local)
  const relations = blocked.length ? [] : media.relations?.edges.filter(e => e.node.type === 'ANIME' && e.node.isAdult) ?? []
  const staff = media.staff?.nodes.map(node => node.name?.full || node.name?.native).filter(Boolean) ?? []
  const labels: Record<string, string> = de
    ? { FINISHED: 'Abgeschlossen', RELEASING: 'Laufend', NOT_YET_RELEASED: 'Angekündigt', CANCELLED: 'Abgebrochen', HIATUS: 'Pausiert' }
    : { FINISHED: 'Finished', RELEASING: 'Releasing', NOT_YET_RELEASED: 'Upcoming', CANCELLED: 'Cancelled', HIATUS: 'On hiatus' }
  const score = media.averageScore ? formatRating(media.averageScore / 10) : null
  const year = media.startDate?.year ?? media.seasonYear
  const runtime = formatRuntime(media.duration)
  const status = media.status && labels[media.status]
  const facts = [
    [t('detail.factOriginal'), media.title.native],
    [t('detail.factFirstAired'), release(media.startDate)],
    [t('detail.factLastAired'), release(media.endDate) !== release(media.startDate) && release(media.endDate)],
    [t('detail.factRuntime'), runtime],
    [t('detail.factStatus'), status],
    [de ? 'Datenquelle' : 'Source', 'AniList · #' + media.id],
  ]
  const done = isOnlineDone(id)
  const doneLabel = t(done ? 'mark.unwatched' : 'mark.watched')
  const favLabel = favorite ? de ? 'Aus Favoriten entfernen' : 'Remove from favourites' : de ? 'Zu Favoriten' : 'Add to favourites'
  const page = <>
      {back}
      <div className="dt-stage hc-title">
        <div className="local-poster" ref={el => { if (el) return () => tiltDrop(el) }}
          onPointerMove={lean} onPointerLeave={e => tiltRelease(e.currentTarget)}>
          <div className="card-poster"><div className="series-art is-portrait"><CatalogArt src={poster || undefined} eager /></div></div>
        </div>
        <div className="dt-body">
          <div className="dt-head">
            <h1 className={'dt-title ' + titleStep(title)}>{title}</h1>
            {aliases.length > 0 && <p className="hc-subtitle">{aliases.slice(0, 3).join(' · ')}</p>}
            <ul className="hero-facts dt-facts">
              {media.format && <li className="dt-type"><Link to={browseLink('format', media.format)}>{media.format}</Link></li>}
              {year && <li><Link to={browseLink('year', String(year))}>{year}</Link></li>}
              {status && media.status && <li><Link to={browseLink('status', media.status)}>{status}</Link></li>}
              {!!media.episodes && <li>{t('hstat.epCount', { n: media.episodes })}</li>}
              {runtime && <li>{runtime}</li>}
              {score && <li className="hero-rating"><Icon name="star" size={14} solid />{score}</li>}
            </ul>
          </div>
          {description && <Overview text={description} />}
          {online && <TagLinks media={media} limit={5} />}
          <div className="actions dt-actions hc-actions">
            {next && <Link className="btn btn-primary btn-lg dt-play" to={play(next.item)}>
              <Icon name={next.mode === 'again' ? 'refresh' : 'play'} size={20} />
              {next.mode === 'resume' ? t('card.resume') : next.mode === 'play' ? t('common.play') : de ? 'Nochmal ansehen' : 'Watch again'}
              {next.mode !== 'again' && <span>{t('player.episodeN', { e: next.item.episode })}</span>}
              {next.mode === 'resume' && <span className="btn-note">{formatClock(position(next.item.id))}</span>}
            </Link>}
            {first && !savedItem ? <LocalSaveButton items={local} /> :
              <button type="button" className="btn btn-glass btn-lg" aria-pressed={!!savedItem} onClick={() => toggleOnlineSave(media)}>
                <Icon name="bookmark" size={18} solid={!!savedItem} />{savedItem ? t('save.saved') : t('save.save')}
              </button>}
            <div className="dt-rounds">
              {first && !favorite ? <FavButton items={local} className="btn-round" /> :
                <button type="button" className="btn-round hub-star" aria-pressed={!!favorite} aria-label={favLabel} title={favLabel} onClick={() => toggleOnlineFavorite(media)}>
                  <Icon name="star" size={20} solid={!!favorite} />
                </button>}
              <button type="button" className={'btn-round' + (done ? ' is-seen' : '')} aria-pressed={done} aria-label={doneLabel} title={doneLabel}
                onClick={() => showUndo(done ? de ? 'Als ungesehen markiert' : 'Marked as unwatched' : de ? 'Als gesehen markiert' : 'Marked as watched', toggleOnlineDone(id))}>
                <Icon name="check" size={20} />
              </button>
            </div>
          </div>
        </div>
      </div>
      <HentaiEpisodeGuide media={media} items={local} filtered={!!blocked.length} />
      <section className="dt-info">
        <div className="dt-info-text">
          <h2 className="row-title">{t('detail.aboutShow')}</h2>
          <dl className="dt-sheet">
            {facts.map(([label, value]) => value && <div key={String(label)} className="dt-fact"><dt>{label}</dt><dd>{value}</dd></div>)}
          </dl>
          <dl className="dt-crew">
            {!!media.studios?.nodes.length && <div className="dt-crew-item"><dt>{de ? 'Produktion' : 'Production'}</dt><dd>{media.studios.nodes.map((s, i) => <span key={s.id ?? s.name}>
              {i > 0 && ', '}<Link className="hc-studio-link" to={'/hentais/search?' + new URLSearchParams({ studio: s.name, ...(s.id ? { studioId: String(s.id) } : {}) })}>{s.name}</Link>
            </span>)}</dd></div>}
            {!!staff.length && <div className="dt-crew-item"><dt>{de ? 'Mitwirkende' : 'Staff'}</dt><dd>{[...new Set(staff)].join(', ')}</dd></div>}
          </dl>
          {online && <TagLinks media={media} />}
        </div>
      </section>
      <div className="shelves" ref={cardTilt}>
        {online && <HentaiCast key={media.id} media={media} />}
        {!!relations.length && <Row title={de ? 'Verwandte Titel' : 'Related titles'}>
          {relations.map(({ node }) => <RelatedCard key={node.id} node={node} items={items.filter(x => localAniId(x) === node.id)} />)}
        </Row>}
      </div>
  </>
  return poster
    ? <LocalRoom art={poster} collection="hentais" className="hc-detail hub-title">{page}</LocalRoom>
    : <div className="home browse pg dt local hc-detail hub-title">{page}</div>
}
