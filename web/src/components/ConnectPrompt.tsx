import { useQueryClient } from '@tanstack/react-query'
import { useI18n } from '../i18n'
import { useConnectLink } from '../lib/connectLink'
import { connectToPc, resetConnecting, useConnecting } from '../lib/pcConnect'
import { askLan, useSyncStatus } from '../lib/sync'
import { errorText, host } from '../lib/syncText'
import ConnectResult from './ConnectResult'
import Sheet from './Sheet'

/** After scanning the PC's QR code: asks before it connects, because any page can open such a link. */
export default function ConnectPrompt() {
  const { t } = useI18n()
  const qc = useQueryClient()
  const [link, close] = useConnectLink()
  const c = useConnecting()
  const status = useSyncStatus(!!link).data
  const pc = link?.name || t('sync.askPc')
  const other = status?.connected && link && status.hub_url && host(status.hub_url) !== link.url && c.phase !== 'pulling' && c.phase !== 'done'
  const busy = c.phase === 'connecting'
  const connected = c.phase === 'pulling' || c.phase === 'done'
  const leave = () => {
    resetConnecting()
    close()
  }
  return (
    <Sheet open={!!link} onClose={leave} title={t('sync.askTitle', { pc })} className="connect-ask">
      {link && (
        <div className="connect-ask-body">
          {connected ? (
            <ConnectResult />
          ) : (
            <>
              <p className="connect-ask-addr">{link.url}</p>
              <p className="field-hint">{t('sync.askText')}</p>
              {other && <p className="field-hint">{t('sync.askSwitch', { pc: status.hub_name ?? t('sync.pcUnnamed') })}</p>}
              {c.phase === 'error' && (
                <p className="field-error" role="alert">
                  {errorText(c.error, t)}
                </p>
              )}
            </>
          )}
          <div className="connect-ask-actions">
            {connected ? (
              <button type="button" className="btn btn-primary" onClick={leave}>
                {t('sync.askDone')}
              </button>
            ) : (
              <>
                <button type="button" className="btn btn-glass" onClick={leave}>
                  {t('common.cancel')}
                </button>
                <button
                  type="button"
                  className="btn btn-primary"
                  disabled={busy}
                  onClick={() => {
                    askLan()
                    void connectToPc(qc, link.url, link.pin)
                  }}
                >
                  {busy ? t('sync.connecting') : t('sync.askYes')}
                </button>
              </>
            )}
          </div>
        </div>
      )}
    </Sheet>
  )
}
