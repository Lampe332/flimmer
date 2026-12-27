import { useEffect, useRef, useState } from 'react'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { useI18n } from '../i18n'
import { askPc, cancelAsk, connectToPc, resetConnecting, useConnecting } from '../lib/pcConnect'
import { SYNC_KEY, askLan, lanAllowed, refreshSynced, syncApi, useSyncStatus, type FoundPc, type SyncStatus } from '../lib/sync'
import { errorText, host, lastErrorText, syncState } from '../lib/syncText'
import ConnectResult from './ConnectResult'
import { Toggle } from './Controls'
import Icon from './Icon'
import PinInput from './PinInput'
import { SyncLine } from './SyncBadge'

/** The search goes on as long as the page is open, with a growing pause. */
const FIRST_PAUSE = 2000
const LONGEST_PAUSE = 10_000

/** Looks for PCs in the home network while `on`. `looked` = at least one search is through. */
function useSearch(on: boolean) {
  const [s, setS] = useState({ pcs: [] as FoundPc[], network: 'ok' as 'ok' | 'none', allowed: true, looked: false })
  useEffect(() => {
    if (!on) return
    let stop = false
    let timer = 0
    let pause = FIRST_PAUSE
    let empty = 0
    const again = (ms: number) => {
      timer = window.setTimeout(() => void look(), ms)
    }
    const look = async () => {
      // Android still asks for the home network, or the user said no: go on once it is allowed.
      const allowed = lanAllowed()
      setS((x) => (x.allowed === allowed ? x : { ...x, allowed }))
      if (!allowed) return again(400)
      if (document.hidden) return again(1000)
      const found = await syncApi.discover().catch(() => null)
      if (stop) return
      empty = found?.pcs.length ? 0 : empty + 1
      setS((x) => ({
        ...x,
        // One empty search does not take a PC away the user is about to tap.
        pcs: found?.pcs.length ? [...found.pcs].sort((a, b) => a.url.localeCompare(b.url)) : empty < 2 ? x.pcs : [],
        network: found?.network ?? 'ok',
        looked: true,
      }))
      again(pause)
      pause = Math.min(pause * 1.5, LONGEST_PAUSE)
    }
    void look()
    return () => {
      stop = true
      window.clearTimeout(timer)
    }
  }, [on])
  return s
}

/** Not connected yet: the PC is found by itself, one tap here and one click there. The first-run flow uses it without
 *  the sync intro (`setup`). */
export function Pairing({ revoked, hub, setup, onConnected }: { revoked: boolean; hub: string | null; setup?: boolean; onConnected?: (s: SyncStatus) => void }) {
  const { t } = useI18n()
  const qc = useQueryClient()
  const c = useConnecting()
  /** The PC that was tapped; `pinForm` types the PIN for it, or for an address when none was. */
  const [pc, setPc] = useState<FoundPc | null>(null)
  const [pinForm, setPinForm] = useState(false)
  const [address, setAddress] = useState('')
  const [pin, setPin] = useState('')
  const searching = !pc && !pinForm
  const search = useSearch(searching)
  // Finding and connecting need the home network: ask for it when the page opens.
  useEffect(() => {
    askLan()
    resetConnecting()
    return cancelAsk
  }, [])

  const vars = { area: t('einst.devices'), button: t('lan.pairStart') }
  const manual = pinForm && !pc
  const target = manual ? address.trim() : pc?.url
  const busy = c.phase === 'connecting'
  const finish = (s: SyncStatus | null) => {
    if (!s) return setPin('')
    onConnected?.(s)
    // The form gives way to the short status: close the keyboard and show it from its top.
    ;(document.activeElement as HTMLElement | null)?.blur()
    window.scrollTo({ top: 0 })
  }
  const connect = async (code: string) => {
    if (!target || code.length !== 6 || busy) return
    finish(await connectToPc(qc, target, code))
  }
  const pick = async (x: FoundPc) => {
    setPc(x)
    // An older Flimmer on the PC cannot be asked, only the PIN works there.
    if (!x.ask) return setPinForm(true)
    finish(await askPc(qc, x.url))
  }
  const back = (byHand = false) => {
    cancelAsk()
    resetConnecting()
    setPin('')
    if (byHand) setAddress(pc?.url ?? search.pcs[0]?.url ?? '')
    setPc(null)
    setPinForm(byHand)
  }
  const pcName = pc?.name || t('sync.pcUnnamed')
  const byHand = (
    <button type="button" className="sync-link" onClick={() => back(true)}>
      {t('sync.byAddress')}
    </button>
  )

  return (
    <div className="sync-pair">
      {revoked && (
        <p className="field-error" role="alert">
          {hub ? t('sync.revokedBy', { pc: hub }) : t('sync.revoked')}
        </p>
      )}
      {searching && (
        <>
          {!setup && <p className="field-hint">{t('sync.intro')}</p>}
          {search.allowed && search.pcs.length > 0 ? (
            <ul className="sync-pcs" role="list">
              {search.pcs.map((x) => (
                <li key={x.url} className="sync-pc">
                  <Icon name="app" size={28} />
                  <span className="sync-pc-text">
                    <span className="sync-pc-name">{x.name || t('sync.pcUnnamed')}</span>
                    {search.pcs.length > 1 && <span className="field-hint">{host(x.url)}</span>}
                  </span>
                  <button type="button" className="btn btn-primary" aria-label={t('sync.askTitle', { pc: x.name || t('sync.pcUnnamed') })} onClick={() => void pick(x)}>
                    {t('sync.askYes')}
                  </button>
                </li>
              ))}
            </ul>
          ) : (
            <div className="sync-look">
              {search.allowed && <span className="spinner" aria-hidden="true" />}
              <div className="sync-pc-text" role="status">
                <span className="sync-pc-name">{t(search.allowed ? 'sync.lookFor' : 'sync.notAllowed')}</span>
                {!search.allowed ? (
                  <span className="field-hint">{t('sync.errLocalNetwork')}</span>
                ) : search.network === 'none' ? (
                  <span className="field-hint">{t('sync.noWifi')}</span>
                ) : (
                  search.looked && (
                    <>
                      <span className="sync-look-step">{t('sync.notFoundHint', vars)}</span>
                      <span className="field-hint">{t('lan.sameWifi')}</span>
                    </>
                  )
                )}
              </div>
            </div>
          )}
          <div className="sync-pair-actions">{byHand}</div>
        </>
      )}
      {pc && !pinForm && (
        <div className="sync-wait">
          {c.phase === 'error' ? (
            <>
              <h3>{pcName}</h3>
              <p className="field-error" role="alert">
                {errorText(c.error, t)}
              </p>
              <div className="sync-pair-actions">
                <button type="button" className="btn btn-primary" onClick={() => void pick(pc)}>
                  {t('sync.askAgain')}
                </button>
                <button type="button" className="btn btn-glass" onClick={() => back()}>
                  {t('sync.back')}
                </button>
                {byHand}
              </div>
            </>
          ) : (
            <>
              <div role="status">
                {c.phase === 'asking' && c.code ? (
                  <>
                    <p className="lan-code">{c.code}</p>
                    <h3>{t('sync.waitTitle', { button: t('lan.allow') })}</h3>
                    <p className="field-hint">{t('sync.waitHint', { pc: pcName })}</p>
                  </>
                ) : (
                  <p className="lan-opening">
                    <span className="spinner" aria-hidden="true" />
                    {t('sync.connecting')}
                  </p>
                )}
              </div>
              <button type="button" className="btn btn-glass" onClick={() => back()}>
                {t('common.cancel')}
              </button>
            </>
          )}
        </div>
      )}
      {pinForm && (
        <form
          className="sync-pin-form"
          onSubmit={(e) => {
            e.preventDefault()
            void connect(pin)
          }}
        >
          {manual ? (
            <label className="sync-address">
              <span className="field-label">{t('sync.address')}</span>
              <input
                className="input"
                type="url"
                inputMode="url"
                autoComplete="off"
                spellCheck={false}
                placeholder="192.168.1.20:43300"
                value={address}
                onChange={(e) => {
                  setAddress(e.target.value)
                  resetConnecting()
                }}
              />
              <span className="field-hint">{t('sync.addressHint', vars)}</span>
            </label>
          ) : (
            <div className="sync-target">
              <Icon name="app" size={24} />
              <span className="sync-pc-text">
                <span className="sync-pc-name">{pcName}</span>
                <span className="field-hint">{host(pc?.url ?? '')}</span>
              </span>
              <button type="button" className="sync-link" onClick={() => back()}>
                {t('sync.otherPc')}
              </button>
            </div>
          )}
          <div className="sync-pin-field">
            <label htmlFor="sync-pin" className="pref-label">
              {t('sync.typePin')}
            </label>
            <PinInput
              id="sync-pin"
              key={manual ? 'address' : 'found'}
              label={t('sync.typePin')}
              value={pin}
              disabled={busy}
              invalid={c.phase === 'error'}
              onChange={(next) => {
                setPin(next)
                resetConnecting()
              }}
              onFull={(code) => void connect(code)}
            />
            {c.phase === 'error' ? (
              <p className="field-error" role="alert">
                {errorText(c.error, t)}
              </p>
            ) : (
              <p className="field-hint">{t('sync.pinWhere', vars)}</p>
            )}
          </div>
          <div className="sync-pair-actions">
            <button type="submit" className="btn btn-primary" disabled={!target || pin.length !== 6 || busy}>
              {busy ? t('sync.connecting') : t('sync.askYes')}
            </button>
            {manual && (
              <button type="button" className="sync-link" onClick={() => back()}>
                {t('sync.bySearch')}
              </button>
            )}
          </div>
        </form>
      )}
    </div>
  )
}

/** Connected: the state, what went wrong, sync now, the settings switch, disconnect. */
function Connected({ s }: { s: SyncStatus }) {
  const { t } = useI18n()
  const qc = useQueryClient()
  const [ask, setAsk] = useState(false)
  useEffect(() => resetConnecting, [])
  const now = useMutation({
    mutationFn: syncApi.now,
    onSuccess: (next) => {
      qc.setQueryData(SYNC_KEY, next)
      refreshSynced(qc)
    },
  })
  const prefs = useMutation({ mutationFn: syncApi.prefs, onSettled: () => qc.invalidateQueries({ queryKey: SYNC_KEY }) })
  const off = useMutation({ mutationFn: syncApi.disconnect, onSuccess: () => qc.invalidateQueries({ queryKey: SYNC_KEY }) })
  const shown: SyncStatus = now.isPending ? { ...s, running: true } : s
  const state = syncState(shown)

  return (
    <>
      <ConnectResult />
      <SyncLine s={shown} />
      {(state === 'off' || state === 'problem') && (
        <p className="field-hint" role={state === 'problem' ? 'alert' : undefined}>
          {lastErrorText(s, t)}
        </p>
      )}
      {now.isError && (
        <p className="field-error" role="alert">
          {errorText(now.error, t)}
        </p>
      )}
      {s.sync_prefs !== undefined && (
        <Toggle label={t('sync.prefs')} hint={t('sync.prefsHint')} checked={prefs.isPending ? !!prefs.variables : s.sync_prefs} disabled={prefs.isPending} onChange={(on) => prefs.mutate(on)} />
      )}
      {(prefs.isError || off.isError) && (
        <p className="field-error" role="alert">
          {t('pref.failed')}
        </p>
      )}
      <div className="pref-actions">
        <button type="button" className="btn btn-primary btn-s" disabled={state === 'running'} onClick={() => now.mutate()}>
          <Icon name="refresh" size={15} />
          {t('sync.now')}
        </button>
        {!ask ? (
          <button type="button" className="sync-link" onClick={() => setAsk(true)}>
            {t('sync.disconnect')}
          </button>
        ) : (
          <span className="pref-confirm-row" role="group" aria-label={t('sync.disconnectAsk')}>
            <span className="pref-confirm">{t('sync.disconnectAsk')}</span>
            <button type="button" className="btn btn-danger btn-s" disabled={off.isPending} autoFocus onClick={() => off.mutate()}>
              {t('sync.disconnect')}
            </button>
            <button type="button" className="btn btn-glass btn-s" onClick={() => setAsk(false)}>
              {t('common.cancel')}
            </button>
          </span>
        )}
      </div>
    </>
  )
}

/** "Mit PC synchronisieren" in the Android app's settings. */
export function SyncSettings() {
  const { t } = useI18n()
  const qc = useQueryClient()
  const status = useSyncStatus()
  const running = !!status.data && syncState(status.data) === 'running'
  // A round ended: show its rows.
  const was = useRef(running)
  useEffect(() => {
    if (was.current && !running) refreshSynced(qc)
    was.current = running
  }, [running, qc])

  if (status.isPending) return <p className="field-hint">{t('sync.loading')}</p>
  if (status.isError || !status.data) return <p className="field-error">{t('pref.failed')}</p>
  return status.data.connected ? <Connected s={status.data} /> : <Pairing revoked={!!status.data.revoked} hub={status.data.hub_name} />
}
