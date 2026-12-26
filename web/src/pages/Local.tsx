import '../hub-classic.css'
import HentaiEpisodeText from '../components/HentaiEpisodeText'
import { CatalogArt } from '../components/HentaiHomeArt'
import LocalDelete from '../components/LocalDelete'
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type PointerEvent } from 'react'
import { useQuery } from '@tanstack/react-query'
import { Link, Navigate, useLocation, useNavigate, useNavigationType, useParams, useSearchParams } from 'react-router'
import { useTitle } from '../lib/title'
import { useI18n } from '../i18n'
import { formatClock, formatDate, formatRuntime } from '../lib/format'
import Overview from '../components/Overview'
import { api } from '../lib/api'
import { getPrefs } from '../lib/prefs'
import { EpisodeNav, PlayerHeading, useAutoFullscreen } from '../components/player/PlayerDeck'
import VideoPlayer from '../components/player/VideoPlayer'
import Icon from '../components/Icon'
import { useFocusReturn } from '../components/PosterCard'
import { EmptyState, ErrorState, PageLoader, PageStage } from '../components/States'
import LocalFilterBar, { ActiveFilters, useFilterText } from '../components/LocalFilterBar'
import { HubActions } from '../components/HubActions'
import { LikeButton } from '../components/LikedEpisodes'
import { DoneButton, FavButton, LocalSaveButton } from '../components/LocalMarks'
import LocalRoom, { keepScroll } from '../components/LocalRoom'
import { applyFilter, isFiltered, readFilter, toRows, writeFilter, type Filter } from '../lib/localFilter'
import {
  base, type Collection, collectionOf, coverOf, description, details, episodeArt, episodePoster, type Entry, groupTitles, hasCover, image,
  names, play, release, season, seriesText, tagsOf, titleId, useLibrary,
} from '../lib/localLibrary'
import { useEpisodeTracking } from '../lib/hentaiAccount'
import { useHentaiPrefs } from '../lib/hentaiPrefs'
import { useDiscreet } from '../lib/localTab'
import { allDone, blockedTags, isDone, lastWatched, position, remember, savedAt, setBlockedTags, share, upNext, useMarks } from '../lib/localMarks'
import { canTilt, cardTilt, tiltDrop, tiltMove, tiltRelease } from '../lib/tilt'
import '../local.css'

const icons = { local: 'folder', hentais: 'layers' } as const

function episodeLabel(items: Entry[], item: Entry, t: ReturnType<typeof useI18n>['t']) {
  return season(items[0]!) !== season(items[items.length - 1]!)
    ? t('player.episodeLabel', { s: season(item), e: item.episode })
    : t('player.episodeN', { e: item.episode })
}

function Meter({ item }: { item: Entry }) {
  const at = position(item.id)
  if (!at) return null
  return <span className="progress-bar" aria-hidden="true">
    <span style={{ transform: `scaleX(${Math.min(1, at / item.duration)})` }} />
  </span>
}

function Watch({ item, items }: { item: Entry; items: Entry[] }) {
  useAutoFullscreen()
  const { t } = useI18n()
  const navigate = useNavigate()
  const track = useEpisodeTracking(collectionOf(item) === 'hentais' ? item.anilistId : undefined, item.episode)
  const quiet = useHentaiPrefs().privateMode && collectionOf(item) === 'hentais'
  const log = useQuery({ queryKey: ['history', 'settings'], queryFn: api.historySettings }).data?.paused === false
  const [startAt] = useState(() => {
    const at = position(item.id)
    return at > 0 && at < item.duration - 4 ? Math.max(0, at - getPrefs().resumeBack) : 0
  })
  const discreet = useDiscreet() && collectionOf(item) === 'hentais'
  const file = base + item.id
  const label = (entry: Entry) => episodeLabel(items, entry, t)
  // in order over all seasons
  const prev = items[items.indexOf(item) - 1]
  const next = items[items.indexOf(item) + 1]
  const go = (entry: Entry) => () => void navigate(play(entry), { replace: true })

  return (
    <LocalRoom art={episodeArt(item)} collection={collectionOf(item)} className="local-watch">
    <div className={`player-page pdeck${prev || next ? ' is-tv' : ''}`}>
      <PlayerHeading backTo={details(item)} backdrop={file + '.webp'} title={item.title} episode={label(item)} />
      <div className="player-layout">
        <div className="player-main">
          <div className="stage has-video">
            <VideoPlayer
              streamId={'local:' + item.id}
              discreet={discreet}
              sourceKey="local"
              kind="mp4"
              localFile={{ url: file + '.mp4', englishVtt: item.subtitles ? file + '.en.vtt' : undefined, burnedInSubtitles: item.burnedInSubtitles }}
              variants={[]}
              title={item.title}
              subtitle={label(item)}
              artwork={file + '.webp'}
              backTo={details(item)}
              startAt={startAt}
              resumeHint={startAt || undefined}
              onTime={() => undefined}
              onExpired={() => undefined}
              onSave={quiet ? undefined : (seconds, duration) => {
                remember(item, seconds, duration, log)
                if (log) track(seconds, duration)
              }}
              next={next ? { label: label(next), still: image(next), go: go(next) } : undefined}
            />
          </div>
          {(prev || next) && <EpisodeNav prev={prev && go(prev)} next={next && go(next)} />}
          <WatchInfo item={item} items={items} />
        </div>
      </div>
    </div>
    </LocalRoom>
  )
}

/** Below the player: what is on, and the other episodes beside it. On its own, so a saved position does not draw the player again. */
function WatchInfo({ item, items }: { item: Entry; items: Entry[] }) {
  const { t, lang } = useI18n()
  useMarks()
  const text = description(item, lang) || seriesText(items, lang)
  const tags = tagsOf([item])
  return (
    <>
      <section className={`now-info lw-info${items.length > 1 ? '' : ' is-alone'}`}>
        <Link className="lw-cover" to={details(item)} aria-label={item.title} title={item.title}>
          <div className="card-poster">
            <div className="series-art is-portrait">
              <img key={item.id} src={episodeArt(item)} alt="" decoding="async" onError={e => {
                if (e.currentTarget.getAttribute('src') !== image(item)) e.currentTarget.src = image(item)
              }} />
            </div>
          </div>
        </Link>
        <div className="lw-body">
          <h2 className="lw-title">{episodeLabel(items, item, t)}</h2>
          <ul className="hero-facts">
            <li>{item.info.Brand}</li>
            <li>{release(item)}</li>
            <li>{formatClock(item.duration)}</li>
            <li>{item.info.Quality}</li>
            {item.info.Rating && <li className="hero-rating"><Icon name="star" size={14} />{item.info.Rating}</li>}
          </ul>
          {text && (collectionOf(item) === 'hentais'
            ? <HentaiEpisodeText text={text} />
            : <p className="lw-text">{text}</p>)}
          {!!tags.length && <TagLinks tags={tags} page={collectionOf(item)} />}
          <div className="lw-actions">
            {collectionOf(item) === 'hentais' && <LikeButton item={item} />}
            <LocalSaveButton items={items} />
            <FavButton items={items} className="btn-round" />
          </div>
        </div>
      </section>
      {items.length > 1 && (
        <section className="lw-eps" aria-label={t('detail.episodes')}>
          <h2 className="row-title">{t('detail.episodes')}</h2>
          <ol
            ref={el => {
              const on = el?.querySelector<HTMLElement>('[aria-current]')
              if (el && on) el.scrollTop = on.offsetTop - (el.clientHeight - on.offsetHeight) / 2
            }}
          >
            {items.map(x => (
              <li key={x.id} className={collectionOf(x) === 'hentais' ? 'lw-like-row' : undefined}>
                <Link to={play(x)} replace aria-current={x === item ? 'true' : undefined}>
                  <span className="episode-still">
                    {collectionOf(x) === 'hentais' ? <CatalogArt src={episodePoster(x)} fallback={[image(x), coverOf(x)]} />
                      : <img src={image(x)} alt="" loading="lazy" decoding="async" />}
                    <Meter item={x} />
                  </span>
                  <span className="lw-ep">
                    <b>{episodeLabel(items, x, t)}</b>
                    <span className={isDone(x.id) && x !== item ? 'is-seen' : undefined}>
                      {x === item ? (lang === 'de' ? 'Läuft gerade' : 'Now playing') : isDone(x.id) ? t('ep.seen') : formatClock(x.duration)}
                    </span>
                  </span>
                </Link>
                {collectionOf(x) === 'hentais' && <LikeButton item={x} />}
              </li>
            ))}
          </ol>
        </section>
      )}
    </>
  )
}

function TagLinks({ tags, page }: { tags: string[]; page: Collection }) {
  const { t } = useI18n()
  return (
    <ul className="local-genres" aria-label={t('detail.genres')}>
      {tags.map(g => <li key={g}><Link to={`/${page === 'hentais' ? 'hentais/local' : page}?${new URLSearchParams({ tag: g })}`}>{g}</Link></li>)}
    </ul>
  )
}

function SeriesArt({ item }: { item: Entry }) {
  const [failed, setFailed] = useState(false)
  if (!hasCover(item) || failed) return <img src={image(item)} alt="" decoding="async" />
  return (
    <div className={`series-art is-${item.cover!.layout}`}>
      <img src={base + item.cover!.file} alt="" decoding="async" onError={() => setFailed(true)} />
    </div>
  )
}

const lean = (e: PointerEvent<HTMLElement>) => {
  if (e.pointerType === 'mouse' && canTilt()) tiltMove(e.currentTarget, e.clientX, e.clientY, { max: 8, grow: 0.03 })
}

/** One series on the stage: its whole cover upright, in the light it throws into the room (LocalRoom). */
function SeriesStage({ items }: { items: Entry[] }) {
  const { t, lang } = useI18n()
  const first = items[0]!
  const online = useHentaiPrefs().online
  const overview = seriesText(items, lang)
  const next = upNext(items)
  const total = items.reduce((sum, item) => sum + item.duration, 0)
  const genres = tagsOf(items)
  return (
    <div className="dt-stage">
      <div
        className="local-poster"
        aria-hidden="true"
        ref={el => { if (el) return () => tiltDrop(el) }}
        onPointerMove={lean}
        onPointerLeave={e => tiltRelease(e.currentTarget)}
      >
        <div className="card-poster"><SeriesArt item={first} /></div>
      </div>
      <div className="dt-body">
        <div className="dt-head">
          <h1 className="dt-title">{first.title}</h1>
          <ul className="hero-facts dt-facts">
            <li className="dt-type">{first.info.Brand}</li>
            <li>{release(first)}</li>
            {online && collectionOf(first) === 'hentais' && first.anilistId && (
              <li><Link className="hentai-meta-link" to={'/hentais/online/' + first.anilistId}>
                <Icon name="info" size={15} />{lang === 'de' ? 'AniList-Infos' : 'AniList details'}
              </Link></li>
            )}
            <li>{t('hstat.epCount', { n: items.length })}</li>
            <li>{formatRuntime(Math.round(total / 60))}</li>
            {first.info.Rating && <li className="hero-rating"><Icon name="star" size={14} />{first.info.Rating}</li>}
          </ul>
        </div>
        {overview && <Overview text={overview} />}
        {!!genres.length && <TagLinks tags={genres} page={collectionOf(first)} />}
        <div className="actions dt-actions">
          <Link className="btn btn-primary btn-lg dt-play" to={play(next.item)}>
            <Icon name={next.mode === 'again' ? 'refresh' : 'play'} size={20} />
            {next.mode === 'resume' ? t('card.resume') : next.mode === 'play' ? t('common.play') : lang === 'de' ? 'Nochmal ansehen' : 'Watch again'}
            {items.length > 1 && next.mode !== 'again' && <span>{episodeLabel(items, next.item, t)}</span>}
            {next.mode === 'resume' && <span className="btn-note">{formatClock(position(next.item.id))}</span>}
          </Link>
          <LocalSaveButton items={items} />
          <div className="dt-rounds">
            <FavButton items={items} className="btn-round" />
            <DoneButton items={items} name={first.title} className="btn-round" size={20} />
              <LocalDelete items={items} />
          </div>
        </div>
      </div>
    </div>
  )
}

function Episodes({ items }: { items: Entry[] }) {
  const { t, lang } = useI18n()
  const first = items[0]!
  const next = upNext(items)
  const upright = collectionOf(first) === 'hentais'
  // the episode to go on with is lit, but only once there is something to go on with
  const current = next.mode === 'again' || share(items) === 0 ? undefined : next.item
  return (
    <section className="dt-eps" aria-label={t('detail.episodes')}>
      <h2 className="row-title">{t('detail.episodes')}</h2>
      <ol className={`episodes${upright ? ' is-upright' : items.length < 3 ? ' is-few' : ''}`}>
        {items.map(item => {
          const at = position(item.id)
          const done = isDone(item.id)
          const text = description(item, lang)
          const label = episodeLabel(items, item, t)
          const episodeTags = tagsOf([item])
          return (
            <li key={item.id} className="episode-item">
              <Link className={`episode${item === current ? ' is-current' : ''}${done ? ' is-seen' : ''}`} to={play(item)}>
                <div className="episode-still">
                  {upright ? <CatalogArt src={episodePoster(item)} fallback={[image(item), coverOf(item)]} />
                    : <img src={image(item)} alt="" loading="lazy" decoding="async" />}
                  <span className="episode-play" aria-hidden="true"><Icon name="play" size={22} /></span>
                  <span className="local-time">{formatClock(item.duration)}</span>
                  <Meter item={item} />
                </div>
                <div className="episode-text">
                  <h3 className="episode-name">{label}</h3>
                  <p className="episode-meta">
                    {item.info.Rating && <span className="now-rating"><Icon name="star" size={13} />{item.info.Rating}</span>}
                    <span>{item.info.Quality}</span>
                    <span>{release(item)}</span>
                    {item.subtitles ? <span>CC EN</span> : item.burnedInSubtitles && <span>{lang === 'de' ? 'EN im Bild' : 'EN hardcoded'}</span>}
                  </p>
                  {at > 0
                    ? <p className="episode-state">{t('card.resume')} <b>{formatClock(at)}</b></p>
                    : done && <p className="episode-state is-seen">{t('ep.seen')}</p>}
                  {!upright && text && <p className="episode-overview">{text}</p>}
                </div>
              </Link>
              {upright && text && <HentaiEpisodeText text={text} />}
              <DoneButton items={[item]} name={label} className="episode-mark" size={18} />
              {collectionOf(item) === 'hentais' && <LikeButton item={item} />}
              <LocalDelete items={[item]} label={label} />
              {episodeTags.length > 0 && <details className="episode-tags">
                <summary>{t('detail.genres')} · {episodeTags.length}</summary>
                <TagLinks tags={episodeTags} page={collectionOf(item)} />
              </details>}
            </li>
          )
        })}
      </ol>
      {first.series?.source && (
        <p className="local-source">
          {t('pref.source')}: {first.series.source}
          {first.metadataCheckedAt && <time dateTime={first.metadataCheckedAt}>, {formatDate(first.metadataCheckedAt)}</time>}
        </p>
      )}
    </section>
  )
}

export function TitleCard({ items, episode }: { items: Entry[]; episode: boolean }) {
  const { t } = useI18n()
  const first = items[0]!
  const watched = share(items)
  return (
    <article className="card">
      <Link className="card-link" to={episode ? play(first) : details(first)} state={{ fromCollection: collectionOf(first) }}>
        <div className="card-poster">
          {episode ? <img src={episodeArt(first)} alt="" loading="lazy" decoding="async"
            onError={e => { if (e.currentTarget.getAttribute('src') !== image(first)) e.currentTarget.src = image(first) }} />
            : <SeriesArt item={first} />}
          <span className="card-shade" aria-hidden="true" />
          {watched > 0 && !allDone(items) && (collectionOf(first) !== 'hentais' || !!savedAt(items)) && <span className="card-progress" aria-hidden="true">
            <span style={{ width: `${Math.max(4, watched * 100).toFixed(1)}%` }} />
          </span>}
        </div>
        <h2 className="card-title">{first.title}</h2>
        <p className="card-meta">
          <span>{episode ? first.info['Release date']?.slice(0, 4) ?? first.info.Year : first.info.Year}</span>
          <span>{episode ? episodeLabel(items, first, t) : t('hstat.epCount', { n: items.length })}</span>
          {first.info.Rating && <span className="now-rating"><Icon name="star" size={12} />{first.info.Rating}</span>}
        </p>
      </Link>
      {collectionOf(first) === 'hentais' ? <HubActions items={items} episode={episode} /> : <>
        <DoneButton items={items} name={first.title} className="seen-chip" />
        <FavButton items={items} className="local-fav" size={17} />
      </>}
    </article>
  )
}

function TitleDetails({ items }: { items: Entry[] }) {
  const { t } = useI18n()
  const first = items[0]!
  const collection = collectionOf(first)
  const navigate = useNavigate()
  const { state } = useLocation()
  useMarks()
  return (
    <LocalRoom art={coverOf(first)} collection={collection} className="detail">
      <Link
        className="icon-btn dt-back"
        aria-label={t('player.back') + ' · ' + names[collection]}
        to={collection === 'hentais' ? '/hentais/local' : '/local'}
        replace
        onClick={ev => {
          if (state?.fromCollection === collection && window.history.state?.idx > 0) {
            ev.preventDefault()
            void navigate(-1)
          }
        }}
      >
        <Icon name="left" size={20} />
      </Link>
      <SeriesStage items={items} />
      <Episodes items={items} />
    </LocalRoom>
  )
}

/** The filter and its address. Typing answers at once from here; the address follows and is read again only when you navigate. */
function useFilter(page: Collection) {
  const [params, setParams] = useSearchParams()
  const { key } = useLocation()
  const how = useNavigationType()
  const [filter, setFilter] = useState(() => readFilter(params, blockedTags(page), page === 'hentais'))
  const seen = useRef(key)
  useEffect(() => {
    if (seen.current === key) return
    seen.current = key
    if (how !== 'REPLACE') setFilter(readFilter(params, blockedTags(page), page === 'hentais'))
  }, [key, how, params, page])
  const change = (patch: Partial<Filter>) => {
    const next = { ...filter, ...patch }
    setFilter(next)
    if (patch.block) setBlockedTags(page, patch.block)
    setParams(writeFilter(next), { replace: true })
  }
  return [filter, change] as const
}

let lastRandom = ''

/** Every series with its cover. The page is lit by the one watched last, else by the first one not finished. */
function Library({ titles, collection }: { titles: Entry[][]; collection: Collection }) {
  const { t, lang } = useI18n()
  const de = lang === 'de'
  const text = useFilterText()
  const marks = useMarks()
  const navigate = useNavigate()
  const [filter, setFilter] = useFilter(collection)
  const rows = useMemo(() => toRows(titles), [titles])
  // `marks` is not read inside, but the status, the favourites and the order come from it
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const result = useMemo(() => applyFilter(rows, filter), [rows, filter, marks])
  const { hits } = result
  // chosen once: neither a filter nor a tick on a cover changes the light while you look at it
  const [leadId] = useState(() => {
    const open = titles.filter(items => !allDone(items))
    const recent = open.filter(items => lastWatched(items) > 0).sort((a, b) => lastWatched(b) - lastWatched(a))
    return titleId((recent[0] ?? open[0] ?? titles[0]!)[0]!)
  })
  const lead = titles.find(items => titleId(items[0]!) === leadId) ?? titles[0]!
  const filtered = isFiltered(filter)
  const area = useRef<HTMLDivElement>(null)
  const head = useRef<HTMLDivElement>(null)
  const list = useRef<HTMLDivElement>(null)
  // a short result keeps the room of the full one (local.css caps it at the window), so the page does not shrink and scroll by itself
  const change = (patch: Partial<Filter>) => {
    const el = list.current
    if (el && (!filtered || !el.style.getPropertyValue('--keep'))) el.style.setProperty('--keep', el.offsetHeight + 'px')
    setFilter(patch)
  }
  useFocusReturn()

  // filtering from far down in the covers: the bar stays where it is and the new result starts right below it
  const was = useRef(filter)
  useLayoutEffect(() => {
    if (was.current === filter) return
    was.current = filter
    const bar = area.current?.querySelector('.lf-bar')
    if (!bar || !head.current) return
    const gap = head.current.getBoundingClientRect().top - bar.getBoundingClientRect().bottom - 14
    if (gap < 0) window.scrollBy({ top: gap, behavior: 'instant' })
  }, [filter])

  // the heart or tick just pressed can take its card out of the result: the keyboard goes on with the next one
  const focused = useRef(-1)
  useLayoutEffect(() => {
    if (focused.current < 0 || document.activeElement !== document.body) return
    const cards = list.current?.querySelectorAll<HTMLElement>('.bw-grid .card-link')
    const next = cards?.[Math.min(focused.current, cards.length - 1)] ?? area.current?.querySelector<HTMLElement>('.lf-search input')
    next?.focus({ preventScroll: true })
  }, [hits])

  const reset = () => change({ q: '', tags: [], block: [], any: false, studio: '', status: 'all' })
  const random = () => {
    const other = hits.filter(row => row.id !== lastRandom)
    const pool = other.length ? other : hits
    const pick = pool[Math.floor(Math.random() * pool.length)]
    if (!pick) return
    lastRandom = pick.id
    keepScroll()
    void navigate(result.episodes ? play(pick.items[0]!) : details(pick.items[0]!), { state: { fromCollection: collection } })
  }
  const count = result.episodes
    ? de ? hits.length + ' von ' + result.total + ' Folgen' : hits.length + ' of ' + result.total + ' episodes'
    : !filtered
    ? t('hstat.titleCount', { n: titles.length })
    : de ? `${hits.length} von ${titles.length} Titel${titles.length === 1 ? '' : 'n'}` : `${hits.length} of ${titles.length} title${titles.length === 1 ? '' : 's'}`
  const noFavs = filter.status === 'fav' && result.status.all > 0 && !filter.q && !filter.tags.length && !filter.block.length && !filter.studio

  return (
    <LocalRoom art={coverOf(lead[0]!)} collection={collection}>
      <h1 className="bw-title local-head">{collection === 'hentais' ? de ? 'Auf diesem PC' : 'On this PC' : names[collection]}</h1>
      <div className={`lf${titles.length <= 4 ? ' is-few' : ''}`} ref={area}>
        <LocalFilterBar name={names[collection]} rows={rows} filter={filter} result={result} onChange={change} onRandom={random} />
        <div className="lf-head" ref={head}>
          <h2 className="row-title" aria-live="polite">{count}</h2>
          <ActiveFilters filter={filter} onChange={change} onReset={reset} />
        </div>
        <div
          className="lf-results"
          ref={list}
          onFocus={e => {
            const card = e.target.matches(':focus-visible') && e.target.closest('.bw-grid > .card')
            focused.current = card ? [...card.parentElement!.children].indexOf(card) : -1
          }}
          onBlur={e => { if (e.relatedTarget) focused.current = -1 }}
        >
          {!hits.length ? (
            <EmptyState
              icon="search"
              title={noFavs ? (de ? 'Noch keine Favoriten' : 'No favourites yet') : t('search.noneTitle')}
              text={noFavs
                ? de ? 'Drück auf das Herz an einem Cover, dann steht die Reihe hier.' : 'Press the heart on a cover and the series will show up here.'
                : result.episodes ? (de ? 'Keine Folge passt zu diesen Tags.' : 'No episode matches these tags.')
                : de ? 'Zu dieser Auswahl passt keine Reihe. Nimm einen Filter weg oder lösch alle.' : 'No series fits this selection. Remove one filter or clear them all.'}
            >
              <button type="button" className="btn btn-primary" onClick={reset}>{text.reset}</button>
            </EmptyState>
          ) : (
            <div className="shelves bw-shelves pg-shelves" ref={cardTilt}>
              <section className="row bw-results">
                <div className="row-track bw-grid">
                  {hits.map(row => <TitleCard key={row.id} items={row.items} episode={result.episodes} />)}
                </div>
              </section>
            </div>
          )}
        </div>
      </div>
    </LocalRoom>
  )
}

export default function Local({ collection = 'local' }: { collection?: Collection }) {
  const { id, titleId: selected } = useParams()
  const { lang } = useI18n()
  const query = useLibrary()
  const entries = useMemo(() => query.data?.filter(item => collectionOf(item) === collection) ?? [], [query.data, collection])
  const titles = useMemo(() => groupTitles(entries), [entries])
  const list = useMemo(() => [...titles.values()], [titles])
  const active = id ? entries.find(x => x.id === id) : undefined
  const items = titles.get(active ? titleId(active) : selected ?? '')
  // without media data Windows shows the page title, so it stays neutral as well
  const discreet = useDiscreet() && collection === 'hentais'
  useTitle(discreet ? undefined : items?.[0]?.title ?? names[collection])

  // Bookmarks created before the library split still open the same title or episode.
  if (collection === 'local' && !items && (id || selected)) {
    const moved = query.data?.find(x => collectionOf(x) === 'hentais' && (id ? x.id === id : titleId(x) === selected))
    if (moved) return <Navigate replace to={id ? play(moved) : details(moved)} />
  }

  if (items && active) return <Watch key={active.id} item={active} items={items} />
  if (items) return <TitleDetails items={items} />
  if (query.isPending) return <PageLoader />
  if (query.isError) return <section className="page"><ErrorState error={query.error} onRetry={() => void query.refetch()} page /></section>
  if (titles.size) return <Library titles={list} collection={collection} />
  return (
    <div className="home browse pg">
      <PageStage
        icon={icons[collection]}
        kicker={lang === 'de' ? 'Auf diesem PC' : 'On this PC'}
        title={names[collection]}
        sub={lang === 'de' ? 'Hier ist noch kein Video. Neue Videos aus deiner Bibliothek stehen dann hier.' : 'No videos here yet. New videos in your library will show up here.'}
      />
    </div>
  )
}
