import { useI18n } from '../i18n'
import { useConnecting } from '../lib/pcConnect'
import Icon from './Icon'

/** "Verbunden, 124 Titel übernommen", or that they are still coming. */
export default function ConnectResult() {
  const { t } = useI18n()
  const c = useConnecting()
  if (c.phase === 'idle' || c.phase === 'connecting') return null
  const count = c.phase === 'done' ? c.count : null
  const text = c.phase === 'pulling' ? t('sync.pulling') : !count ? t('sync.donePlain') : count === 1 ? t('sync.doneOne') : t('sync.doneCount', { n: count })
  return (
    <p className="connect-result" role="status">
      <Icon name="check" size={18} stroke={2.4} />
      {text}
    </p>
  )
}
