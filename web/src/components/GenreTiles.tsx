import { useQueries, useQuery } from '@tanstack/react-query'
import { Link } from 'react-router'
import { useI18n } from '../i18n'
import { api, type MediaType } from '../lib/api'
import { useSeen } from '../lib/seen'
import { WideImg } from './PosterCard'
import Row from './Row'

/** The genres on the tiles, in this order (those the server does not know are left out). */
const WANT: Record<MediaType, number[]> = {
  movie: [28, 35, 878, 27, 53, 16, 18, 10749, 80, 14],
  tv: [10759, 35, 10765, 80, 18, 16, 9648, 99, 10751, 10764],
}

/** Genres as picture tiles: each shows a backdrop of a popular title of that genre and leads to its list. */
export default function GenreTiles({ type }: { type: MediaType }) {
  const { t } = useI18n()
  const [ref, seen] = useSeen<HTMLDivElement>()
  const genres = useQuery({ queryKey: ['genres', type], queryFn: () => api.genres(type), staleTime: Infinity })
  const list = WANT[type].flatMap((id) => {
    const g = genres.data?.find((x) => x.id === id)
    return g ? [g] : []
  })
  const pages = useQueries({
    queries: list.map((g) => ({
      queryKey: ['home-list', type, 'popular', g.id],
      queryFn: () => api.list(type, 'popular', 1, g.id),
      enabled: seen,
      staleTime: 10 * 60_000,
    })),
  })
  // no picture twice: a hit film often leads several genres
  const used = new Set<string>()
  const tiles = list.map((g, n) => {
    const hit = pages[n]?.data?.results.find((i) => i.backdrop && !used.has(i.backdrop))
    if (hit?.backdrop) used.add(hit.backdrop)
    return { id: g.id, name: g.name, backdrop: hit?.backdrop ?? null }
  })
  const page = type === 'movie' ? '/filme' : '/serien'
  return (
    <div ref={ref} className="shelf-slot">
      {tiles.length > 0 && (
        <Row title={t('home.genres')} look="tiles">
          {tiles.map((g) => (
            <article key={g.id} className="card card-wide card-tile">
              <Link to={`${page}?genre=${g.id}`} className="card-link">
                <div className="card-poster">
                  {g.backdrop && <WideImg src={g.backdrop} alt="" />}
                  <span className="tile-name">{g.name}</span>
                </div>
              </Link>
            </article>
          ))}
        </Row>
      )}
    </div>
  )
}
