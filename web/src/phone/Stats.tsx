import { Link } from 'react-router'
import { useQuery } from '@tanstack/react-query'
import HistoryStats, { STATS_MIN } from '../components/HistoryStats'
import { useI18n } from '../i18n'
import { api } from '../lib/api'
import { useTitle } from '../lib/title'
import { Failed, ListFrame, RowSkeletons } from './liste-kopf'
import { EmptyState } from './ui'
import '../lists.css'

const KEYS = [['history', 'stats']] as const

/** The figures of the PC page (components/HistoryStats) in one column; liste.css holds what the phone changes. */
export default function PhoneStats() {
  const { t } = useI18n()
  useTitle(t('liste.tabStats'))
  const stats = useQuery({ queryKey: ['history', 'stats'], queryFn: () => api.historyStats() })
  return (
    <ListFrame view="stats" keys={KEYS}>
      {stats.isPending ? (
        <RowSkeletons n={4} wide />
      ) : stats.isError && !stats.data ? (
        <Failed onRetry={() => void stats.refetch()} />
      ) : stats.data.entries.length < STATS_MIN ? (
        <EmptyState icon="chart" title={t('hliste.statsEmpty')} text={t('hliste.statsEmptyText')}>
          <Link className="p-btn" to="/">
            {t('hliste.toHome')}
          </Link>
        </EmptyState>
      ) : (
        <div className="hl-stats">
          <HistoryStats all={stats.data.entries} />
        </div>
      )}
    </ListFrame>
  )
}
