import { Link } from 'react-router'
import Icon from './Icon'
import { useI18n } from '../i18n'
import '../extensions.css'

/**
 * Flimmer ships without sources: where a scan or a torrent search has nothing installed to ask, this says so and leads
 * to the marketplace. Every device (PC, phone, tablet, paired or not) installs on its own and syncs with the PC.
 */
export default function NoSources({ kind, compact = false }: { kind: 'stream' | 'torrent'; compact?: boolean }) {
  const { t } = useI18n()
  return (
    <div className={`nosrc${compact ? ' is-compact' : ''}`} role="status">
      <span className="nosrc-ico" aria-hidden="true">
        <Icon name={kind === 'stream' ? 'globe' : 'download'} size={compact ? 20 : 24} />
      </span>
      <div className="nosrc-body">
        <p className="nosrc-title">{t(kind === 'stream' ? 'ext.noStreamTitle' : 'ext.noTorrentTitle')}</p>
        <p className="nosrc-text">{t(kind === 'stream' ? 'ext.noStreamText' : 'ext.noTorrentText')}</p>
        <Link to="/einstellungen/erweiterungen?tab=market" className="btn btn-primary btn-s nosrc-btn">
          <Icon name="layers" size={15} />
          {t('ext.toMarket')}
        </Link>
      </div>
    </div>
  )
}
