import type { ReactNode } from 'react'
import { useQuery } from '@tanstack/react-query'
import { Link } from 'react-router'
import { useGenrePictures } from '../components/GenreTiles'
import { api, type MediaType } from '../lib/api'
import { useSeen } from '../lib/seen'
import { Pic } from './home-cards'

const WANT: Record<MediaType, number[]> = {
  movie: [28, 35, 878, 27, 53, 16, 18, 10749],
  tv: [10759, 35, 10765, 80, 18, 16, 9648, 99],
}

/** Genres as picture tiles in two columns. The tiles stand in their final size before names and pictures are here. */
export default function GenreGrid({ type, count = 8, children }: { type: MediaType; count?: number; children?: ReactNode }) {
  const [ref, near] = useSeen<HTMLDivElement>('700px 0px')
  const names = useQuery({ queryKey: ['genres', type], queryFn: () => api.genres(type), staleTime: Infinity, enabled: near })
  const ids = WANT[type].slice(0, count)
  const hits = useGenrePictures(type, ids, near)
  return (
    <div ref={ref} className="pst-genres">
      {ids.map((id, n) => (
        <Link key={id} to={`/${type === 'movie' ? 'filme' : 'serien'}?genre=${id}`} className="pst-genre" draggable={false}>
          {hits[n]?.backdrop && <Pic src={hits[n]?.backdrop} kind="wide" />}
          <span className="pst-genre-name">{names.data?.find((g) => g.id === id)?.name}</span>
        </Link>
      ))}
      {children}
    </div>
  )
}
