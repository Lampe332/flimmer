import { memo, useEffect, type ReactNode, type SyntheticEvent } from 'react'
import { useQuery } from '@tanstack/react-query'
import { Link } from 'react-router'
import Icon from '../components/Icon'
import { TopCard } from '../components/PosterCard'
import { useI18n } from '../i18n'
import { api, playPath, titlePath, type ContinueEntry, type DiscoverSort, type Item, type ListKind, type MediaType, type NewEpisode } from '../lib/api'
import type { CalendarEntry, FreeHit } from '../lib/extra'
import { formatDate, formatRating, typeLabel } from '../lib/format'
import { phoneImage } from '../lib/platform'
import { usePrefs } from '../lib/prefs'
import { ratio, remaining, useContinue } from '../lib/progress'
import { useSeen } from '../lib/seen'
import { useWatchToggle } from '../lib/watchlist'
import { DOT, know, useOpenSheet } from './home-press'

export const uid = (i: Item) => `${i.type}-${i.id}`

const markIn = (img: HTMLImageElement | null) => {
  if (img?.complete && img.naturalWidth) img.dataset.in = ''
}
const onIn = (e: SyntheticEvent<HTMLImageElement>) => (e.currentTarget.dataset.in = '')
const onGone = (e: SyntheticEvent<HTMLImageElement>) => (e.currentTarget.style.visibility = 'hidden')

/** A picture in its fixed frame: w342 for covers, w780 for landscape. The frame keeps its room before it loads. */
export function Pic({ src, kind, first }: { src: string | null | undefined; kind: 'poster' | 'wide'; first?: boolean }) {
  const url = phoneImage(src, kind)
  if (!url)
    return (
      <span className="pst-nopic" aria-hidden="true">
        <Icon name="film" size={26} />
      </span>
    )
  return (
    <img
      ref={markIn}
      className="pst-img"
      src={url}
      alt=""
      loading={first ? 'eager' : 'lazy'}
      fetchPriority={first ? 'high' : undefined}
      decoding="async"
      draggable={false}
      onLoad={onIn}
      onError={onGone}
    />
  )
}

/** Watched share per title from the continue list, read once per row instead of once per card. */
export function useShares(): Map<string, number> {
  const { data } = useContinue()
  const out = new Map<string, number>()
  data?.forEach((e) => {
    if (!e.up_next && e.duration > 0 && e.position > 0) out.set(uid(e.item), ratio(e.position, e.duration))
  })
  return out
}

/** The phone's cover: 2:3 picture, watched share under it, title, then year left and rating right. */
export const Cover = memo(function Cover({ item, share }: { item: Item; share?: number }) {
  const { t } = useI18n()
  const rating = formatRating(item.rating)
  return (
    <Link to={titlePath(item)} className="pst-cover" draggable={false}>
      <span className="pst-frame pst-23">
        <Pic src={item.poster} kind="poster" />
      </span>
      <span className="pst-share">{share !== undefined && <i style={{ transform: `scaleX(${share})` }} />}</span>
      <span className="pst-name">{item.title}</span>
      <span className="pst-facts">
        <span>{item.year ?? typeLabel(item.type)}</span>
        {rating && (
          <span className="pst-star" aria-label={t('card.rating', { r: rating })}>
            <Icon name="star" size={12} />
            {rating}
          </span>
        )}
      </span>
    </Link>
  )
})

/** `from`: place of the first one in a growing grid, so that new ones are added below and none is moved. */
export function CoverSkeletons({ count = 4, from = 0 }: { count?: number; from?: number }) {
  return (
    <>
      {Array.from({ length: count }, (_, n) => (
        <span key={from + n} className="pst-cover" aria-hidden="true">
          <span className="pst-frame pst-23 skel" />
          <span className="pst-share" />
          <span className="pst-name pst-line" />
          <span className="pst-facts pst-line" />
        </span>
      ))}
    </>
  )
}

function WideSkeletons({ className }: { className: string }) {
  return (
    <>
      {[0, 1].map((n) => (
        <span key={n} className={className} aria-hidden="true">
          <span className="pst-frame pst-169 skel" />
          <span className="pst-share" />
          <span className="pst-name pst-line" />
          <span className="pst-facts pst-line" />
        </span>
      ))}
    </>
  )
}

export function Shelf({ title, more, action, className = '', children }: { title: string; more?: string; action?: ReactNode; className?: string; children: ReactNode }) {
  const { t } = useI18n()
  return (
    <section className={`pst-shelf ${className}`} aria-label={title}>
      <div className="pst-head">
        <h2>{title}</h2>
        {action}
        {more && (
          <Link to={more} className="pst-more" aria-label={t('hstart.allOf', { title })}>
            {t('hstart.all')}
            <Icon name="right" size={16} />
          </Link>
        )}
      </div>
      {children}
    </section>
  )
}

export function CoverRow({ items }: { items: Item[] | undefined }) {
  const shares = useShares()
  if (items) know(items)
  return (
    <div className="pst-track">
      {items ? items.filter((i) => i.poster).map((i) => <Cover key={uid(i)} item={i} share={shares.get(uid(i))} />) : <CoverSkeletons />}
    </div>
  )
}

export type Src = { list: ListKind; genre?: number; sort?: Exclude<DiscoverSort, 'popular'> }

/**
 * A shelf with its own list: heading and empty frames stand from the start in their final size, the list is asked
 * for only when the shelf is near the window. A list that fails or is empty takes its shelf away (below the fold).
 */
export function ListShelf({ type, src, title, more, top }: { type: MediaType; src: Src; title: string; more?: string; top?: boolean }) {
  const [ref, near] = useSeen<HTMLDivElement>('900px 0px')
  const q = useQuery({
    queryKey: ['home-list', type, src.list, src.genre ?? null, ...(src.sort ? [src.sort] : [])],
    queryFn: () => api.list(type, src.list, 1, src.genre ?? null, src.sort),
    staleTime: 10 * 60_000,
    enabled: near,
  })
  const items = q.data?.results
  if (q.isError || items?.length === 0) return null
  return (
    <div ref={ref} className={`pst-slot${top ? ' is-top' : ''}`}>
      <Shelf title={title} more={more} className={top ? 'row-top' : ''}>
        {top ? <TopRow items={items} /> : <CoverRow items={near ? items : undefined} />}
      </Shelf>
    </div>
  )
}

/** Places 1 to 10 with the large numerals of the desktop. */
function TopRow({ items }: { items: Item[] | undefined }) {
  const ten = items?.filter((i) => i.backdrop || i.poster).slice(0, 10)
  if (ten) know(ten)
  return (
    <div className="pst-track row-track">
      {ten
        ? ten.map((i, n) => <TopCard key={uid(i)} item={i} rank={n + 1} />)
        : [0, 1].map((n) => <span key={n} className="card card-wide card-top pst-frame pst-169 skel" aria-hidden="true" />)}
    </div>
  )
}

/** Today's titles as large cards that snap: the film's own logo on the picture, facts and "save" below. */
export function SpotRail({ items }: { items: Item[] | undefined }) {
  if (items) know(items)
  return (
    <div className="pst-track pst-rail">
      {items
        ? items.map((i, n) => <SpotCard key={uid(i)} item={i} first={n === 0} />)
        : [0, 1].map((n) => (
            <span key={n} className="pst-spot" aria-hidden="true">
              <span className="pst-frame pst-43 skel" />
              <span className="pst-spot-foot" />
            </span>
          ))}
    </div>
  )
}

export function SpotCard({ item, first, blurb }: { item: Item; first?: boolean; blurb?: boolean }) {
  const { t } = useI18n()
  const { saved, toggle } = useWatchToggle(item)
  const rating = formatRating(item.rating)
  useEffect(() => know([item]), [item])
  return (
    <article className="pst-spot">
      <Link to={titlePath(item)} className="pst-spot-link" draggable={false} aria-label={item.title}>
        <span className={`pst-frame ${blurb ? 'pst-169' : 'pst-43'}`}>
          <Pic src={item.backdrop ?? item.poster} kind="wide" first={first} />
          <span className="pst-shade" />
          {item.logo_path ? (
            <img className="pst-logo" src={item.logo_path} alt="" decoding="async" loading={first ? 'eager' : 'lazy'} draggable={false} />
          ) : (
            <span className="pst-logo-text">{item.title}</span>
          )}
        </span>
      </Link>
      <div className="pst-spot-foot">
        <p>
          <span>{typeLabel(item.type)}</span>
          {item.year && <span>{item.year}</span>}
          {rating && (
            <span className="pst-star" aria-label={t('card.rating', { r: rating })}>
              <Icon name="star" size={13} />
              {rating}
            </span>
          )}
        </p>
        <button type="button" className={`pst-icon${saved ? ' is-on' : ''}`} onClick={toggle} aria-pressed={saved} aria-label={t(saved ? 'save.removeLabel' : 'save.addLabel', { title: item.title })}>
          <Icon name={saved ? 'check' : 'bookmark'} size={22} />
        </button>
      </div>
      {blurb && item.overview && <p className="pst-blurb">{item.overview}</p>}
    </article>
  )
}

const Dots = () => (
  <svg width="20" height="20" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
    <circle cx="12" cy="5" r="1.9" />
    <circle cx="12" cy="12" r="1.9" />
    <circle cx="12" cy="19" r="1.9" />
  </svg>
)

export function ContinueRow({ entries }: { entries: ContinueEntry[] | undefined }) {
  return (
    <div className={`pst-track${entries?.length === 1 ? ' is-single' : ''}`}>
      {entries ? entries.map((e) => <ContinueCard key={uid(e.item)} entry={e} />) : <WideSkeletons className="pst-wide" />}
    </div>
  )
}

function ContinueCard({ entry }: { entry: ContinueEntry }) {
  const { t } = useI18n()
  const open = useOpenSheet()
  const { item } = entry
  const code = entry.season !== null && entry.episode !== null ? t('hstart.code', { s: entry.season, e: entry.episode }) : null
  const line = [code, entry.up_next ? t('watch.nextTag') : remaining(entry.position, entry.duration)].filter(Boolean).join(DOT)
  // the spoiler guard: a still of an episode not seen yet is blurred
  const spoil = usePrefs().spoiler && !!entry.up_next && !item.backdrop && !!entry.still
  return (
    <article className="pst-wide pst-resume">
      <Link
        to={playPath(item.type, item.id, entry.season ?? 1, entry.episode ?? 1)}
        data-entry={`${item.type}/${item.id}`}
        draggable={false}
        aria-label={`${item.title}, ${line}, ${t('common.play')}`}
      >
        <span className={`pst-frame pst-169${spoil ? ' is-hidden' : ''}`}>
          <Pic src={item.backdrop ?? entry.still ?? item.poster} kind="wide" />
          <span className="pst-play" aria-hidden="true">
            <Icon name="play" size={22} />
          </span>
        </span>
        <span className="pst-share">{!entry.up_next && <i style={{ transform: `scaleX(${ratio(entry.position, entry.duration)})` }} />}</span>
        <span className="pst-name">{item.title}</span>
        <span className="pst-facts">
          <span>{line}</span>
        </span>
      </Link>
      <button type="button" className="pst-icon" onClick={() => open({ item, entry })} aria-label={t('hstart.more', { title: item.title })}>
        <Dots />
      </button>
    </article>
  )
}

export function EpisodeRow({ episodes }: { episodes: NewEpisode[] | undefined }) {
  const { t } = useI18n()
  const spoiler = usePrefs().spoiler
  if (episodes) know(episodes.map((e) => e.item))
  return (
    <div className="pst-track">
      {episodes ? (
        episodes.map((e) => (
          <Link key={uid(e.item)} to={titlePath(e.item)} className="pst-wide" draggable={false}>
            <span className={`pst-frame pst-169${spoiler && !e.item.backdrop && e.still ? ' is-hidden' : ''}`}>
              <Pic src={e.item.backdrop ?? e.still ?? e.item.poster} kind="wide" />
            </span>
            <span className="pst-share" />
            <span className="pst-name">{e.item.title}</span>
            <span className="pst-facts">
              <span>{[e.count > 1 ? t('watch.newCount', { n: e.count }) : t('hstart.code', { s: e.season, e: e.episode }), formatDate(e.air_date)].filter(Boolean).join(DOT)}</span>
            </span>
          </Link>
        ))
      ) : (
        <WideSkeletons className="pst-wide" />
      )}
    </div>
  )
}

export function SoonRow({ list }: { list: { entry: CalendarEntry; date: string }[] | undefined }) {
  const { t } = useI18n()
  const spoiler = usePrefs().spoiler
  if (list) know(list.map((e) => e.entry.item))
  return (
    <div className="pst-track">
      {list ? (
        list.map(({ entry: e, date }) => (
          <Link key={uid(e.item)} to={titlePath(e.item)} className="pst-wide" draggable={false}>
            <span className={`pst-frame pst-169${spoiler && !e.item.backdrop && e.still ? ' is-hidden' : ''}`}>
              <Pic src={e.item.backdrop ?? e.still} kind="wide" />
            </span>
            <span className="pst-share" />
            <span className="pst-name">{e.item.title}</span>
            <span className="pst-facts">
              <span>{[e.season != null && e.episode != null ? t('hstart.code', { s: e.season, e: e.episode }) : null, formatDate(date)].filter(Boolean).join(DOT)}</span>
            </span>
          </Link>
        ))
      ) : (
        <WideSkeletons className="pst-wide" />
      )}
    </div>
  )
}

export function FreeRow({ hits }: { hits: (FreeHit & { item: Item })[] | undefined }) {
  const { t } = useI18n()
  if (hits) know(hits.map((h) => h.item))
  return (
    <div className="pst-track">
      {hits ? (
        hits.map((h) => (
          <Link key={uid(h.item)} to={titlePath(h.item)} className="pst-wide" draggable={false}>
            <span className="pst-frame pst-169">
              <Pic src={h.item.backdrop ?? h.item.poster} kind="wide" />
            </span>
            <span className="pst-share" />
            <span className="pst-name">{h.item.title}</span>
            <span className="pst-facts">
              <span>{[h.channel, h.minutes > 0 ? t('hstart.minutes', { m: h.minutes }) : null].filter(Boolean).join(DOT)}</span>
            </span>
          </Link>
        ))
      ) : (
        <WideSkeletons className="pst-wide" />
      )}
    </div>
  )
}
