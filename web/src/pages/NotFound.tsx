import { Link } from 'react-router'
import { useTrending } from '../components/ResultGrid'
import { PageStage } from '../components/States'
import { useI18n } from '../i18n'
import { useTitle } from '../lib/title'

/** A wrong address: the stage of any other page, a big quiet 404 and two ways back. */
export default function NotFound() {
  const { t } = useI18n()
  useTitle(t('nf.title'))
  const trending = useTrending()
  const backdrop = trending.find((i) => i.backdrop)?.backdrop ?? null
  return (
    <div className="home browse pg pg-notfound">
      <PageStage
        icon="film"
        kicker="404"
        title={t('nf.title')}
        sub={t('nf.text')}
        backdrop={backdrop}
        side={
          <span className="pg-404" aria-hidden="true">
            404
          </span>
        }
      >
        <div className="pg-actions">
          <Link to="/" className="btn btn-primary btn-lg">
            {t('common.toHome')}
          </Link>
          <Link to="/suche" className="btn btn-glass btn-lg">
            {t('nf.search')}
          </Link>
        </div>
      </PageStage>
    </div>
  )
}
