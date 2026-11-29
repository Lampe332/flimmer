import { useNavigate } from 'react-router'
import HistoryStats from '../components/HistoryStats'
import Icon from '../components/Icon'
import { ErrorState, PageLoader } from '../components/States'
import { useI18n } from '../i18n'
import { useIsPhone } from '../lib/platform'
import { useHistory } from '../lib/progress'
import { useTitle } from '../lib/title'
import '../lists.css'

/** Watch statistics as a page of its own, opened from the history. */
export default function Stats() {
  const { t } = useI18n()
  useTitle(t('hstat.title'))
  const navigate = useNavigate()
  const phone = useIsPhone()
  const history = useHistory()

  // opened from a link outside there is nothing to go back to: then Back leads to the history
  const back = () => ((window.history.state as { idx?: number } | null)?.idx ? navigate(-1) : navigate('/verlauf'))

  if (history.error) return <ErrorState error={history.error} onRetry={() => void history.refetch()} />
  if (history.isPending) return <PageLoader />

  const latest = history.data.find((h) => h.item.backdrop || h.still)

  if (phone) {
    return (
      <div className="home pg lx st st-phone">
        <div className="mpage-bar st-mbar">
          <button type="button" className="mpage-back" onClick={back} aria-label={t('stats.back')}>
            <Icon name="arrowLeft" size={22} />
          </button>
          <h1 className="mpage-title">{t('hstat.title')}</h1>
        </div>
        <HistoryStats all={history.data} />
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
      <HistoryStats all={history.data} />
    </div>
  )
}
