import { useMemo, useState } from 'react'
import { Link } from 'react-router'
import Icon from '../components/Icon'
import { countKinds, liveKind, useGrowing, type Kind } from '../components/ListKit'
import { KindPills, StageEmpty } from '../components/ListStage'
import { LocalWatchlist, useLocalCount } from '../components/LocalShelves'
import PosterCard from '../components/PosterCard'
import { CoverShelf, useTrending } from '../components/ResultGrid'
import { CardSkeletons, ErrorState } from '../components/States'
import { useI18n } from '../i18n'
import { playStartPath, titlePath, type Item } from '../lib/api'
import { dragRef } from '../lib/dragScroll'
import { formatRating, locale, typeLabel } from '../lib/format'
import { cardTilt } from '../lib/tilt'
import { useTitle } from '../lib/title'
import { useWatchlist, useWatchToggle } from '../lib/watchlist'
import '../lists.css'

type Sort = 'added' | 'title' | 'rating'
const keyOf = (i: Item) => `${i.type}-${i.id}`

export default function Watchlist() {
  const { t } = useI18n()
  const { data, isPending, error, refetch } = useWatchlist()
  const trending = useTrending()
  const local = useLocalCount('saved')
  useTitle(t('nav.watchlist'))
  const [kind, setKind] = useState<Kind>('all')
  const [sort, setSort] = useState<Sort>('added')
  const [spotKey, setSpotKey] = useState<string | null>(null)

  const list = useMemo(() => data ?? [], [data])
  const counts = countKinds(list.map((i) => i.type))
  const k = liveKind(kind, counts)
  const shown = useMemo(() => {
    const f = k === 'all' ? list : list.filter((i) => i.type === k)
    if (sort === 'title') return [...f].sort((a, b) => a.title.localeCompare(b.title, locale()))
    if (sort === 'rating') return [...f].sort((a, b) => (b.rating ?? 0) - (a.rating ?? 0))
    return f
  }, [list, k, sort])
  const cards = useGrowing(shown.length, `${k}:${sort}`)
  const ideas = useMemo(() => {
    const saved = new Set(list.map(keyOf))
    return trending.filter((i) => !saved.has(keyOf(i))).slice(0, 12)
  }, [list, trending])
  const pool = shown.length ? shown : list
  const spot = pool.find((i) => keyOf(i) === spotKey) ?? pool.find((i) => i.backdrop) ?? pool[0]

  if (error) {
    return (
      <div className="home pg lx">
        <ErrorState error={error} onRetry={() => void refetch()} />
      </div>
    )
  }

  if (isPending || local === null) {
    return (
      <div className="home pg lx">
        <div className="lx-spot is-loading" aria-hidden="true" />
        <div className="shelves">
          <section className="row">
            <div className="row-track lx-grid">
              <CardSkeletons count={12} />
            </div>
          </section>
        </div>
      </div>
    )
  }

  if (list.length === 0 || !spot) {
    const art = trending.filter((i) => i.poster).slice(0, 3)
    if (local > 0) {
      return (
        <div className="home pg lx">
          <section className="lx-stage">
            <div className="lx-stage-body">
              <h1 className="lx-stage-title">{t('nav.watchlist')}</h1>
            </div>
          </section>
          <div className="shelves" ref={cardTilt}><LocalWatchlist /></div>
          <CoverShelf title={t('search.trending')} items={trending.slice(0, 12)} />
        </div>
      )
    }
    return (
      <div className="home pg lx">
        <StageEmpty
          icon="bookmark"
          title={t('wl.emptyTitle')}
          text={t('wl.emptyText')}
          bg={trending.find((i) => i.backdrop)?.backdrop ?? null}
          art={art.map((i) => i.poster ?? '')}
        >
          <Link to="/filme" className="btn btn-primary btn-lg">
            <Icon name="film" size={18} />
            {t('wl.discoverMovies')}
          </Link>
          <Link to="/serien" className="btn btn-glass btn-lg">
            <Icon name="tv" size={18} />
            {t('wl.discoverTv')}
          </Link>
        </StageEmpty>
        <CoverShelf title={t('search.trending')} items={trending.slice(0, 12)} />
      </div>
    )
  }

  return (
    <div className="home pg lx">
      <Spotlight item={spot} picks={pool.slice(0, 6)} total={list.length} onPick={(i) => setSpotKey(keyOf(i))} />

      <div className="shelves" ref={cardTilt}><LocalWatchlist /></div>

      <div className="lx-bar">
        <KindPills value={k} counts={counts} onChange={setKind} />
        <Link to="/listen" className="lx-lists">
          <Icon name="layers" size={16} />
          {t('liste.tabLists')}
        </Link>
        <label className="lx-sort">
          <span>{t('wl.sortLabel')}</span>
          <select value={sort} onChange={(e) => setSort(e.target.value as Sort)}>
            <option value="added">{t('wl.sortAdded')}</option>
            <option value="title">{t('wl.sortTitle')}</option>
            <option value="rating">{t('wl.sortRating')}</option>
          </select>
          <Icon name="down" size={15} />
        </label>
      </div>

      <div className="shelves" ref={cardTilt}>
        <section className="row" aria-label={t('nav.watchlist')}>
          <div className="row-track lx-grid">
            {shown.slice(0, cards).map((item) => (
              <PosterCard key={keyOf(item)} item={item} showType />
            ))}
          </div>
        </section>
      </div>

      <CoverShelf title={t('search.trending')} items={ideas} />
    </div>
  )
}

/** The big banner on top: one saved title with its backdrop, the first covers of the list pick which one. */
function Spotlight({ item, picks, total, onPick }: { item: Item; picks: Item[]; total: number; onPick: (i: Item) => void }) {
  const { t } = useI18n()
  const { toggle } = useWatchToggle(item)
  const rating = formatRating(item.rating)
  // TMDB has no wide picture for some titles (often unreleased ones): their cover stands in.
  const art = item.backdrop ?? item.poster
  return (
    <section className="lx-spot" aria-labelledby="lx-spot-title">
      <div className={`lx-spot-bg${item.backdrop ? '' : ' is-poster'}`} key={keyOf(item)} aria-hidden="true">
        {art && <img src={art} alt="" decoding="async" />}
      </div>
      <div className="lx-spot-body">
        <h1 className="lx-kicker">
          <Icon name="bookmark" size={15} />
          {t('nav.watchlist')}
          <span className="lx-kicker-n">{t('wl.count', { n: total })}</span>
        </h1>
        <h2 id="lx-spot-title" className="lx-spot-title">
          <Link to={titlePath(item)}>{item.title}</Link>
        </h2>
        <p className="lx-spot-meta">
          {item.year && <span>{item.year}</span>}
          <span>{typeLabel(item.type)}</span>
          {rating && (
            <span className="lx-rating">
              <Icon name="star" size={13} solid />
              {rating}
            </span>
          )}
        </p>
        {item.overview && <p className="lx-spot-text">{item.overview}</p>}
        <div className="lx-actions">
          <Link to={playStartPath(item)} className="btn btn-primary btn-lg btn-play">
            <Icon name="play" size={18} />
            {t('common.play')}
          </Link>
          <Link to={titlePath(item)} className="btn btn-glass btn-lg">
            <Icon name="info" size={18} />
            {t('common.details')}
          </Link>
          <button type="button" className="btn btn-round lx-remove" onClick={toggle} aria-label={t('wl.remove')} title={t('wl.remove')}>
            <Icon name="close" size={18} />
          </button>
        </div>
      </div>
      {picks.length > 1 && (
        <div className="lx-picks" role="group" aria-label={t('wl.picks')} ref={dragRef}>
          {picks.map((p) => (
            <button
              key={keyOf(p)}
              type="button"
              className="lx-pick"
              aria-pressed={keyOf(p) === keyOf(item)}
              aria-label={t('wl.pick', { title: p.title })}
              title={p.title}
              onClick={() => onPick(p)}
            >
              {p.poster ? <img src={p.poster} alt="" loading="lazy" decoding="async" /> : <Icon name="film" size={20} />}
            </button>
          ))}
        </div>
      )}
    </section>
  )
}
