import { Link } from 'react-router'
import PosterCard from '../components/PosterCard'
import { CoverShelf, useTrending } from '../components/ResultGrid'
import { CardSkeletons, EmptyState, ErrorState, PageStage } from '../components/States'
import { useI18n } from '../i18n'
import { cardTilt } from '../lib/tilt'
import { useTitle } from '../lib/title'
import { useWatchlist } from '../lib/watchlist'

export default function Watchlist() {
  const { t } = useI18n()
  const { data, isPending, error, refetch } = useWatchlist()
  const trending = useTrending()
  useTitle(t('nav.watchlist'))
  const n = data?.length ?? 0
  const backdrop = data?.find((i) => i.backdrop)?.backdrop ?? null

  return (
    <div className="home browse pg pg-watchlist">
      <PageStage
        icon="bookmark"
        kicker={n > 0 ? t('wl.count', { n }) : t('nav.watchlist')}
        title={t('nav.watchlist')}
        sub={t('wl.sub')}
        backdrop={backdrop}
      />
      {error ? (
        <ErrorState error={error} onRetry={() => void refetch()} />
      ) : isPending ? (
        <div className="shelves bw-shelves pg-shelves">
          <section className="row bw-results">
            <div className="row-track bw-grid">
              <CardSkeletons count={12} />
            </div>
          </section>
        </div>
      ) : n === 0 ? (
        <>
          <EmptyState icon="bookmark" title={t('wl.emptyTitle')} text={t('wl.emptyText')}>
            <Link to="/filme" className="btn btn-primary">
              {t('wl.discoverMovies')}
            </Link>
            <Link to="/serien" className="btn btn-glass">
              {t('wl.discoverTv')}
            </Link>
          </EmptyState>
          <CoverShelf title={t('search.trending')} items={trending.slice(0, 12)} showType />
        </>
      ) : (
        <div className="shelves bw-shelves pg-shelves" ref={cardTilt}>
          <section className="row bw-results">
            <div className="row-track bw-grid is-saved-grid">
              {data.map((item) => (
                <PosterCard key={`${item.type}-${item.id}`} item={item} showType />
              ))}
            </div>
          </section>
        </div>
      )}
    </div>
  )
}
