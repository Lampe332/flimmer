import { useQueries, useQuery } from '@tanstack/react-query'
import type { CSSProperties, MouseEvent } from 'react'
import { Link } from 'react-router'
import { useI18n } from '../i18n'
import { api, type Item, type MediaType } from '../lib/api'
import { useSeen } from '../lib/seen'
import '../genre-tiles.css'
import Icon from './Icon'
import { WideImg } from './PosterCard'
import Row from './Row'

/** The genres on the tiles, in this order (those the server does not know are left out). */
const WANT: Record<MediaType, number[]> = {
  movie: [28, 35, 878, 27, 53, 16, 18, 10749, 80, 14],
  tv: [10759, 35, 10765, 80, 18, 16, 9648, 99, 10751, 10764],
}

/** A colour of its own per TMDB genre ("r g b"), for the tint on its tile and the dot on its chip. */
const TINT: Record<number, string> = {
  28: '236 84 46', // action
  12: '240 150 52', // adventure
  16: '58 168 255', // animation
  35: '255 194 44', // comedy
  80: '200 46 62', // crime
  99: '78 186 150', // documentary
  18: '168 104 232', // drama
  10751: '255 138 112', // family
  14: '140 96 255', // fantasy
  36: '200 160 104', // history
  27: '214 18 40', // horror
  10402: '242 76 172', // music
  9648: '86 108 226', // mystery
  10749: '255 88 138', // romance
  878: '34 204 232', // science fiction
  10770: '150 152 176', // tv movie
  53: '96 150 184', // thriller
  10752: '138 146 84', // war
  37: '214 128 64', // western
  10759: '238 106 46', // action & adventure
  10762: '255 168 56', // kids
  10763: '104 150 204', // news
  10764: '255 104 186', // reality
  10765: '88 116 255', // sci-fi & fantasy
  10766: '232 116 158', // soap
  10767: '248 178 86', // talk
  10768: '150 128 96', // war & politics
}
/** Lamp-coloured genres (orange to gold) would read as the old accent once another accent is picked: those follow
 * the accent then (styles.css sets --gt-warm for every accent but the default lamp). */
function followsAccent(rgb: string): boolean {
  const [r = 0, g = 0, b = 0] = rgb.split(' ').map(Number)
  const mx = Math.max(r, g, b)
  const mn = Math.min(r, g, b)
  if (mx !== r || mx === mn || (mx - mn) / mx <= 0.3) return false
  const hue = ((g - b) / (mx - mn)) * 60
  return hue >= 20 && hue <= 55
}
export const genreTint = (id: number) => {
  const rgb = TINT[id] ?? '255 184 62'
  return followsAccent(rgb) ? `var(--gt-warm, ${rgb})` : rgb
}

/** One picture per genre, never the same picture twice: a hit often leads several genres. */
export function useGenrePictures(type: MediaType, ids: number[], enabled = true, taken: (string | null)[] = []) {
  const pages = useQueries({
    queries: ids.map((id) => ({
      queryKey: ['home-list', type, 'popular', id],
      queryFn: () => api.list(type, 'popular', 1, id),
      enabled,
      staleTime: 10 * 60_000,
    })),
  })
  const used = new Set(taken.filter((x): x is string => !!x))
  return ids.map((_, n) => {
    const hit = pages[n]?.data?.results.find((i) => i.backdrop && !used.has(i.backdrop)) ?? null
    if (hit?.backdrop) used.add(hit.backdrop)
    return hit
  })
}

type TileProps = {
  to: string
  name: string
  tint: string
  hit?: Item | null
  /** Four pictures in a square: the tile for all genres. */
  quad?: (string | null)[]
  sub?: string
  on?: boolean
  onClick?: (e: MouseEvent<HTMLAnchorElement>) => void
}

/** A genre as a picture tile: the backdrop of its top title under a tint of the genre's own colour. */
export function GenreTile({ to, name, tint, hit, quad, sub, on, onClick }: TileProps) {
  const pics = quad?.filter((x): x is string => !!x) ?? []
  return (
    <article
      className={`card card-wide card-tile gt-tile${on ? ' is-on' : ''}${quad ? ' gt-all' : ''}`}
      style={{ '--tint': tint } as CSSProperties}
    >
      <Link to={to} className="card-link" onClick={onClick} preventScrollReset aria-current={on ? 'true' : undefined}>
        <div className="card-poster">
          {quad ? (
            <span className="gt-quad">
              {pics.slice(0, 4).map((src) => (
                <WideImg key={src} src={src} alt="" />
              ))}
            </span>
          ) : (
            hit?.backdrop && <WideImg src={hit.backdrop} alt="" />
          )}
          <span className="gt-tint" />
          <span className="gt-text">
            <span className="tile-name">{name}</span>
            {(sub ?? hit?.title) && <span className="gt-sub">{sub ?? hit?.title}</span>}
          </span>
          {on && (
            <span className="gt-check" aria-hidden="true">
              <Icon name="check" size={15} />
            </span>
          )}
        </div>
      </Link>
    </article>
  )
}

/** Genres as picture tiles on Home: each leads to its films or shows, filtered on that page. */
export default function GenreTiles({ type }: { type: MediaType }) {
  const { t } = useI18n()
  const [ref, seen] = useSeen<HTMLDivElement>()
  const genres = useQuery({ queryKey: ['genres', type], queryFn: () => api.genres(type), staleTime: Infinity })
  const list = WANT[type].flatMap((id) => {
    const g = genres.data?.find((x) => x.id === id)
    return g ? [g] : []
  })
  const hits = useGenrePictures(
    type,
    list.map((g) => g.id),
    seen,
  )
  const page = type === 'movie' ? '/filme' : '/serien'
  return (
    <div ref={ref} className="shelf-slot">
      {list.length > 0 && (
        <Row title={t('home.genres')} look="tiles">
          {list.map((g, n) => (
            <GenreTile key={g.id} to={`${page}?genre=${g.id}`} name={g.name} tint={genreTint(g.id)} hit={hits[n]} />
          ))}
        </Row>
      )}
    </div>
  )
}
