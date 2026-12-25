import { memo, useEffect, type FocusEvent, type KeyboardEvent, type PointerEvent, type SyntheticEvent } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { Link, useLocation, useNavigationType } from 'react-router'
import { useI18n } from '../i18n'
import { api, playStartPath, titlePath, type ContinueEntry, type Item } from '../lib/api'
import { formatRating, typeLabel } from '../lib/format'
import { phoneImage } from '../lib/platform'
import { know } from '../phone/home-press'
import { usePreview } from './CardPreview'
import Icon from './Icon'
import SaveButton from './SaveButton'
import WatchedChip from './WatchedChip'
import DismissChip from './DismissChip'

type Props = { item: Item; showType?: boolean }

/**
 * Poster cards are min(39vw, 160px) in a phone row (100 to 180 px in a phone grid), 140 px on a tablet and 150 to
 * 290 px on a desktop: w342 covers them at 1x, the browser takes w500 on denser screens. The sizes value errs on the
 * wide side (the large card setting) so a poster is never drawn too small.
 */
const POSTER_SIZES = '(max-width: 760px) 190px, 290px'
const posterSet = (url: string) =>
  url.includes('/t/p/w500/') ? `${url.replace('/t/p/w500/', '/t/p/w342/')} 342w, ${url} 500w` : undefined

/** The picture fades in once decoded (data-in); a cached one is marked at once, so it never flashes. */
/** A picture that fails (offline, gone from TMDB) is hidden, so the card's own ground shows instead of a broken icon. */
const hideBroken = (e: SyntheticEvent<HTMLImageElement>) => {
  e.currentTarget.style.visibility = 'hidden'
}
const markIn = (img: HTMLImageElement | null) => {
  if (img?.complete && img.naturalWidth) img.dataset.in = ''
}
function PosterImg({ src }: { src: string }) {
  return (
    <img
      ref={markIn}
      className="card-img"
      onLoad={(e) => (e.currentTarget.dataset.in = '')}
      onError={hideBroken}
      src={src}
      srcSet={posterSet(src)}
      sizes={POSTER_SIZES}
      alt=""
      loading="lazy"
      decoding="async"
      width={500}
      height={750}
    />
  )
}

/**
 * Share of the title already watched, read from the continue list the home page loads anyway. Never fetches on its
 * own (enabled: false): a card shows the bar only where that list is already in the cache.
 */
function useWatched(item: Item) {
  return useQuery({
    queryKey: ['continue'],
    queryFn: api.continueList,
    enabled: false,
    select: (list: ContinueEntry[]) => {
      const e = list.find((c) => c.item.id === item.id && c.item.type === item.type)
      return e && !e.up_next && e.duration > 0 && e.position > 0 ? Math.min(1, e.position / e.duration) : null
    },
  }).data
}

/**
 * Wide cards are `--wide-w` wide (264 to 400 px on a desktop, 250 on a phone): w780 covers them up to 1.9x, the
 * browser takes w1280 on denser screens. On a phone phoneImage already hands out w780 alone (no set).
 */
const WIDE_SIZES = '(max-width: 760px) 250px, clamp(260px, 27vw, 500px)'
const wideSet = (url: string | undefined) =>
  url?.includes('/t/p/w1280/') ? `${url.replace('/t/p/w1280/', '/t/p/w780/')} 780w, ${url} 1280w` : undefined

/** Backdrop of a wide card (also the watch cards) in the size it is drawn at. */
export function WideImg({ src, alt }: { src: string; alt: string }) {
  const url = phoneImage(src, 'wide')
  return (
    <img
      src={url}
      srcSet={wideSet(url)}
      sizes={WIDE_SIZES}
      alt={alt}
      onError={hideBroken}
      loading="lazy"
      decoding="async"
      width={1280}
      height={720}
    />
  )
}

/** Load the title page's data while the pointer rests on a card, so the click opens it instantly. */
function useWarm(item: Item) {
  const qc = useQueryClient()
  return () =>
    void qc.prefetchQuery({ queryKey: ['title', item.type, item.id], queryFn: () => api.title(item.type, item.id) })
}

/** Warm-up plus the expanded preview, as one set of handlers for the card's root. */
export function useCardHandlers(item: Item) {
  const warm = useWarm(item)
  const p = usePreview(item)
  know([item])
  return {
    ...p,
    onPointerEnter: (e: PointerEvent<HTMLElement>) => {
      warm()
      p.onPointerEnter(e)
    },
    onFocus: (e: FocusEvent<HTMLElement>) => {
      warm()
      p.onFocus(e)
    },
    // Space on the focused card opens it like Enter, instead of scrolling the page (buttons keep their own Space)
    onKeyDown: (e: KeyboardEvent<HTMLElement>) => {
      const a = e.target as HTMLElement
      if (e.key !== ' ' || e.repeat || !a.matches('a.card-link')) return
      e.preventDefault()
      a.click()
    },
  }
}

/** Round play button in the middle of the artwork: straight to the player, skipping the title page. */
function PlayChip({ item }: { item: Item }) {
  const { t } = useI18n()
  return (
    <span className="card-play-area">
      <Link
        to={playStartPath(item)}
        className="card-play"
        aria-label={t('card.play', { title: item.title })}
        title={item.type === 'tv' ? t('card.playTv') : t('common.play')}
      >
        <Icon name="play" size={20} />
      </Link>
    </span>
  )
}

function PosterCard({ item, showType }: Props) {
  const { t } = useI18n()
  const rating = formatRating(item.rating)
  const watched = useWatched(item)
  const on = useCardHandlers(item)
  return (
    <article className="card" {...on}>
      <Link to={titlePath(item)} className="card-link">
        <div className="card-poster">
          {item.poster ? (
            <PosterImg src={item.poster} />
          ) : (
            <div className="card-noposter" aria-hidden="true">
              <Icon name="film" size={28} />
            </div>
          )}
          <span className="card-shade" aria-hidden="true" />
          {watched != null && (
            <span className="card-progress" aria-hidden="true">
              <span style={{ width: `${Math.max(4, watched * 100).toFixed(1)}%` }} />
            </span>
          )}
        </div>
        <h3 className="card-title">{item.title}</h3>
        <p className="card-meta">
          <span className="card-year">{item.year ?? t('card.noYear')}</span>
          {showType && <span className="card-type">{typeLabel(item.type)}</span>}
          {rating && (
            <span className="card-score" aria-label={t('card.rating', { r: rating })}>
              <Icon name="star" size={11} />
              {rating}
            </span>
          )}
        </p>
      </Link>
      <PlayChip item={item} />
      <SaveButton item={item} variant="chip" />
      <WatchedChip item={item} />
      <DismissChip item={item} />
    </article>
  )
}

export default memo(PosterCard)

/** Landscape card on the backdrop, used for the trending shelf. */
export const WideCard = memo(function WideCard({ item }: { item: Item }) {
  useI18n() // re-render on a language switch (type label, number format)
  const rating = formatRating(item.rating)
  const on = useCardHandlers(item)
  return (
    <article className="card card-wide" {...on}>
      <Link to={titlePath(item)} className="card-link">
        <div className="card-poster">
          {item.backdrop ? (
            <WideImg src={item.backdrop} alt="" />
          ) : (
            <div className="card-noposter" aria-hidden="true">
              <Icon name="film" size={28} />
            </div>
          )}
          <div className="card-wide-text">
            <h3 className="card-title">{item.title}</h3>
            <p className="card-meta">
              <span className="card-type">{typeLabel(item.type)}</span>
              {item.year && <span>{item.year}</span>}
              {rating && (
                <span className="card-wide-rating">
                  <Icon name="star" size={11} />
                  {rating}
                </span>
              )}
            </p>
          </div>
        </div>
      </Link>
      <PlayChip item={item} />
      <SaveButton item={item} variant="chip" />
      <WatchedChip item={item} />
      <DismissChip item={item} />
    </article>
  )
})

export function WideSkeletons({ count = 5 }: { count?: number }) {
  return (
    <>
      {Array.from({ length: count }, (_, i) => (
        <div key={i} className="card card-wide card-skel" aria-hidden="true">
          <div className="card-poster skel" />
        </div>
      ))}
    </>
  )
}

/** Top-10 card: the place as a big outlined numeral, the poster leaning on it. */
export const RankCard = memo(function RankCard({ item, rank }: { item: Item; rank: number }) {
  const { t } = useI18n()
  const on = useCardHandlers(item)
  return (
    <article className="card card-rank" {...on}>
      <span className="rank-num" aria-hidden="true">
        {rank}
      </span>
      <Link to={titlePath(item)} className="card-link">
        <div className="card-poster">
          {item.poster ? (
            <PosterImg src={item.poster} />
          ) : (
            <div className="card-noposter" aria-hidden="true">
              <Icon name="film" size={28} />
            </div>
          )}
        </div>
        <h3 className="sr-only">
          {t('card.rank', { n: rank })}: {item.title}
        </h3>
      </Link>
      <PlayChip item={item} />
      <SaveButton item={item} variant="chip" />
      <WatchedChip item={item} />
    </article>
  )
})

export function RankSkeletons({ count = 6 }: { count?: number }) {
  return (
    <>
      {Array.from({ length: count }, (_, i) => (
        <div key={i} className="card card-rank card-skel" aria-hidden="true">
          <span className="rank-num">{i + 1}</span>
          <div className="card-poster skel" />
        </div>
      ))}
    </>
  )
}

/** Top-10 card: the backdrop with the place as a big numeral in its corner. */
export const TopCard = memo(function TopCard({ item, rank }: { item: Item; rank: number }) {
  const { t } = useI18n()
  const rating = formatRating(item.rating)
  const on = useCardHandlers(item)
  return (
    <article className="card card-wide card-top" {...on}>
      <Link to={titlePath(item)} className="card-link">
        <div className="card-poster">
          {item.backdrop ? (
            <WideImg src={item.backdrop} alt="" />
          ) : (
            <div className="card-noposter" aria-hidden="true">
              <Icon name="film" size={28} />
            </div>
          )}
          <span className="top-num" aria-hidden="true">
            {rank}
          </span>
          <div className="card-wide-text">
            <h3 className="card-title">
              <span className="top-place">{t('card.rank', { n: rank })}: </span>
              {item.title}
            </h3>
            <p className="card-meta">
              <span className="card-type">{typeLabel(item.type)}</span>
              {item.year && <span>{item.year}</span>}
              {rating && (
                <span className="card-wide-rating">
                  <Icon name="star" size={11} />
                  {rating}
                </span>
              )}
            </p>
          </div>
        </div>
      </Link>
      <PlayChip item={item} />
      <SaveButton item={item} variant="chip" />
      <WatchedChip item={item} />
    </article>
  )
})

/** Per page (path and query): the link that last had focus there, so Back puts the keyboard where it left. */
const lastFocus = new Map<string, string>()

/**
 * A page of cards remembers its focused link; coming back to it (Back), focus returns to that link once it is drawn
 * again, without scrolling (the router restores the scroll).
 */
export function useFocusReturn() {
  const { pathname, search } = useLocation()
  const how = useNavigationType()
  const page = pathname + search
  useEffect(() => {
    const keep = (e: globalThis.FocusEvent) => {
      const a = (e.target as Element | null)?.closest?.('main a[href]')
      if (a) lastFocus.set(page, a.getAttribute('href') ?? '')
    }
    document.addEventListener('focusin', keep)
    return () => document.removeEventListener('focusin', keep)
  }, [page])
  useEffect(() => {
    const href = lastFocus.get(page)
    if (how !== 'POP' || !href) return
    let tries = 0
    let frame = 0
    const find = () => {
      const a = document.querySelector<HTMLElement>(`main a[href="${CSS.escape(href)}"]`)
      if (a && document.activeElement === document.body) a.focus({ preventScroll: true })
      else if (!a && ++tries < 120) frame = requestAnimationFrame(find)
    }
    // in the frame, after the scroll is restored: focus() right in the effect forced its own layout of the new page
    frame = requestAnimationFrame(find)
    return () => cancelAnimationFrame(frame)
  }, [page, how])
}
