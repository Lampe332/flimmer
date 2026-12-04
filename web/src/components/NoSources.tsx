import { Link } from 'react-router'
import Icon from './Icon'
import { useI18n } from '../i18n'
import { useSession } from '../lib/session'
import '../extensions.css'

/**
 * Flimmer ships without sources: where a scan or a torrent search has nothing installed to ask, this says so and leads
 * to the marketplace. A paired device installs nothing itself (the PC does), so it only says where.
 */
export default function NoSources({ kind, compact = false }: { kind: 'stream' | 'torrent'; compact?: boolean }) {
  const { t } = useI18n()
  const device = useSession().data?.role === 'device'
  return (
    <div className={`nosrc${compact ? ' is-compact' : ''}`} role="status">
      <span className="nosrc-ico" aria-hidden="true">
        <Icon name={kind === 'stream' ? 'globe' : 'download'} size={compact ? 20 : 24} />
      </span>
      <div className="nosrc-body">
        <p className="nosrc-title">{t(kind === 'stream' ? 'ext.noStreamTitle' : 'ext.noTorrentTitle')}</p>
        <p className="nosrc-text">{device ? t('ext.onPc') : t(kind === 'stream' ? 'ext.noStreamText' : 'ext.noTorrentText')}</p>
        {!device && (
          <Link to="/einstellungen/erweiterungen?tab=market" className="btn btn-primary btn-s nosrc-btn">
            <Icon name="layers" size={15} />
            {t('ext.toMarket')}
          </Link>
        )}
      </div>
    </div>
  )
}
