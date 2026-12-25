import { useQuery } from '@tanstack/react-query'
import { Link } from 'react-router'
import HistoryStats, { STATS_MIN } from '../components/HistoryStats'
import { LibraryPage, ListEmpty } from '../components/ListKit'
import { CoverShelf, useTrending } from '../components/ResultGrid'
import { ErrorState } from '../components/States'
import { useI18n } from '../i18n'
import { api } from '../lib/api'
import { useTitle } from '../lib/title'

/** Watch statistics over the whole history, not only the last entries of /api/history. */
export default function Stats() {
  const { t } = useI18n()
  useTitle(t('hstat.title'))
  const { data, error, refetch } = useQuery({ queryKey: ['history', 'stats'], queryFn: () => api.historyStats(), staleTime: 10_000 })
  const trending = useTrending()
  const list = data?.entries

  if (error) {
    return (
      <LibraryPage title={t('hstat.title')} back={{ to: '/verlauf', label: t('liste.tabHistory') }}>
        <ErrorState error={error} onRetry={() => void refetch()} />
      </LibraryPage>
    )
  }
  if (!list) {
    return (
      <LibraryPage title={t('hstat.title')} back={{ to: '/verlauf', label: t('liste.tabHistory') }}>
        <div className="ml-bar is-loading" />
        <div className="ms is-loading" aria-hidden="true" />
      </LibraryPage>
    )
  }
  if (list.length < STATS_MIN) {
    return (
      <LibraryPage title={t('hstat.title')} back={{ to: '/verlauf', label: t('liste.tabHistory') }}>
        <ListEmpty
          title={t('stats.emptyTitle')}
          text={t('stats.emptyText', { n: list.length, total: STATS_MIN })}
          art={trending.flatMap((i) => i.poster ?? [])}
        >
          <Link to="/filme" className="btn btn-primary">
            {t('wl.discoverMovies')}
          </Link>
          <Link to="/verlauf" className="btn btn-glass">
            {t('nav.history')}
          </Link>
        </ListEmpty>
        <div className="ml-shelf"><CoverShelf title={t('search.trending')} items={trending.slice(0, 12)} /></div>
      </LibraryPage>
    )
  }
  return (
    <LibraryPage title={t('hstat.title')} back={{ to: '/verlauf', label: t('liste.tabHistory') }}>
      <HistoryStats all={list} />
    </LibraryPage>
  )
}
