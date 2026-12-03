import { Link } from 'react-router'
import { useI18n } from '../i18n'
import { playStartPath, titlePath, type Item } from '../lib/api'
import { useSeen } from '../lib/seen'
import Icon from './Icon'
import SaveButton from './SaveButton'
import { StageFacts, StageImg, StageTitle } from './Stage'

/** One title across the whole window, between two shelves. Its picture loads when it comes near. */
export default function Billboard({ item }: { item: Item }) {
  const { t } = useI18n()
  const [ref, seen] = useSeen<HTMLElement>()
  return (
    <section ref={ref} className="billboard" aria-label={item.title}>
      <div className="billboard-stage" aria-hidden="true">
        {seen && item.backdrop && <StageImg src={item.backdrop} className="billboard-img" />}
        <div className="billboard-shade" />
      </div>
      <div className="billboard-body">
        <h2 className="billboard-title">
          <Link to={titlePath(item)}>
            <StageTitle item={item} />
          </Link>
        </h2>
        <StageFacts item={item} />
        {item.overview && <p className="billboard-overview">{item.overview}</p>}
        <div className="actions stage-actions">
          <Link to={playStartPath(item)} className="btn btn-primary btn-lg">
            <Icon name="play" size={20} />
            {t('common.play')}
          </Link>
          <Link to={titlePath(item)} className="btn btn-glass btn-lg hero-details">
            <Icon name="info" size={18} />
            <span className="hero-details-label">{t('common.details')}</span>
          </Link>
          <SaveButton item={item} variant="round" />
        </div>
      </div>
    </section>
  )
}
