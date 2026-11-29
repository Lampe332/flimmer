import { Link, useNavigate } from 'react-router'
import HistoryStats, { STATS_MIN } from '../components/HistoryStats'
import Icon from '../components/Icon'
import { ListEmpty } from '../components/ListKit'
import { CoverShelf, useTrending } from '../components/ResultGrid'
import { ErrorState, PageLoader } from '../components/States'
import { useI18n } from '../i18n'
import { useIsPhone } from '../lib/platform'
import { useQuery } from '@tanstack/react-query'
import { api } from '../lib/api'
import { useTitle } from '../lib/title'
import '../lists.css'

/** Watch statistics as a page of its own, opened from the history. */
export default function Stats() {
  const { t } = useI18n()
  useTitle(t('hstat.title'))
  const navigate = useNavigate()
  const phone = useIsPhone()
  // S12: the whole history, not only the last 500 entries of /api/history
  const full = useQuery({ queryKey: ['history', 'stats'], queryFn: () => api.historyStats(), staleTime: 10_000 })
  const history = { ...full, data: full.data?.entries }
  const trending = useTrending()

  // opened from a link outside there is nothing to go back to: then Back leads to the history
  const back = () => ((window.history.state as { idx?: number } | null)?.idx ? navigate(-1) : navigate('/verlauf'))

  if (history.error) return <ErrorState error={history.error} onRetry={() => void history.refetch()} />

  // while loading, the page head is already there (it needs no data), so the page does not jump up under the header later
  const data = history.data
  const latest = data?.find((h) => h.item.backdrop || h.still)
  const art = trending.filter((i) => i.backdrop).slice(0, 3)
  // too little history: a real empty state with a way forward instead of one line over a blank page
  const body = !data ? (
    <PageLoader />
  ) : data.length < STATS_MIN ? (
    <div className="st-void">
      <ListEmpty
        icon="chart"
        title={t('stats.emptyTitle')}
        text={t('stats.emptyText', { n: data.length, total: STATS_MIN })}
        bg={latest?.item.backdrop ?? art[0]?.backdrop ?? null}
        art={art.map((i) => i.backdrop ?? '')}
        wide
      >
        <Link to="/filme" className="btn btn-primary btn-lg">
          <Icon name="film" size={18} />
          {t('wl.discoverMovies')}
        </Link>
        <Link to="/verlauf" className="btn btn-glass btn-lg">
          <Icon name="clock" size={18} />
          {t('nav.history')}
        </Link>
      </ListEmpty>
      <CoverShelf title={t('search.trending')} items={trending.slice(0, 12)} showType />
    </div>
  ) : (
    <HistoryStats all={data} />
  )

  if (phone) {
    return (
      <div className="home pg lx st st-phone">
        <div className="mpage-bar st-mbar">
          <button type="button" className="mpage-back" onClick={back} aria-label={t('stats.back')}>
            <Icon name="arrowLeft" size={22} />
          </button>
          <h1 className="mpage-title">{t('hstat.title')}</h1>
        </div>
        {body}
      </div>
    )
  }

  return (
    <div className="home pg lx st">
      <section className="lx-stage st-stage">
        {latest && (
          <div className="lx-spot-bg" aria-hidden="true">
            <img src={latest.item.backdrop ?? latest.still ?? ''} alt="" decoding="async" />
          </div>
        )}
        <div className="lx-stage-body">
          <button type="button" className="btn btn-glass st-back" onClick={back}>
            <Icon name="arrowLeft" size={18} />
            {t('stats.back')}
          </button>
          <h1 className="lx-stage-title">{t('hstat.title')}</h1>
          <p className="lx-stage-sub">{t('stats.sub')}</p>
        </div>
      </section>
      {body}
    </div>
  )
}
