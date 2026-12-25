import { useEffect, useRef, useState } from 'react'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { useI18n } from '../i18n'
import { connectToPc, resetConnecting, useConnecting } from '../lib/pcConnect'
import { SYNC_KEY, askLan, lanAllowed, refreshSynced, syncApi, useSyncStatus, type FoundPc, type SyncStatus } from '../lib/sync'
import { errorText, host, lastErrorText, syncState } from '../lib/syncText'
import ConnectResult from './ConnectResult'
import { Toggle } from './Controls'
import Icon from './Icon'
import PinInput from './PinInput'
import { SyncLine } from './SyncBadge'

/** The search looks this often by itself, with a pause between, then waits for a tap. */
const ROUNDS = 6
const PAUSE_MS = 3000

/** Not connected yet: the PC is found by itself, then the PIN. The first-run flow uses it without the sync intro (`setup`). */
export function Pairing({ revoked, hub, setup, onConnected }: { revoked: boolean; hub: string | null; setup?: boolean; onConnected?: (s: SyncStatus) => void }) {
  const { t } = useI18n()
  const qc = useQueryClient()
  const c = useConnecting()
  const [chosen, setChosen] = useState<string | null>(null)
  const [manual, setManual] = useState(false)
  const [address, setAddress] = useState('')
  const [pin, setPin] = useState('')
  const [round, setRound] = useState(1)
  // After "Anderer PC" a single hit is not picked again by itself.
  const choose = useRef(false)
  const search = useMutation({ mutationFn: syncApi.discover })
  const { mutate: look } = search
  // Finding and connecting need the home network: ask for it when the page opens.
  useEffect(() => {
    askLan()
    resetConnecting()
  }, [])
  const found: FoundPc[] = search.data ?? []
  const searching = !chosen && !manual
  useEffect(() => {
    if (searching) look()
  }, [searching, round, look])
  useEffect(() => {
    if (!searching || search.isPending || search.isIdle) return
    if (found.length === 1 && !choose.current) return setChosen(found[0]!.url)
    if (found.length > 0) return
    if (!lanAllowed()) {
      // Android still asks for the home network: tries before the answer do not count.
      const wait = window.setInterval(() => {
        if (!lanAllowed()) return
        window.clearInterval(wait)
        if (round === 1) look()
        else setRound(1)
      }, 400)
      return () => window.clearInterval(wait)
    }
    if (round >= ROUNDS) return
    const timer = window.setTimeout(() => setRound((n) => n + 1), PAUSE_MS)
    return () => window.clearTimeout(timer)
  }, [searching, search.isPending, search.isIdle, search.data, round])

  const vars = { area: t('einst.devices'), button: t('lan.pairStart') }
  const target = manual ? address.trim() : chosen
  const busy = c.phase === 'connecting'
  const connect = async (code: string) => {
    if (!target || code.length !== 6 || busy) return
    const s = await connectToPc(qc, target, code)
    if (!s) return setPin('')
    onConnected?.(s)
    // The form gives way to the short status: close the keyboard and show it from its top.
    ;(document.activeElement as HTMLElement | null)?.blur()
    window.scrollTo({ top: 0 })
  }
  const back = (toManual: boolean) => {
    resetConnecting()
    setPin('')
    setChosen(null)
    setManual(toManual)
    setRound(1)
  }
  const gaveUp = searching && !search.isPending && !search.isIdle && found.length === 0
  const pc = found.find((x) => x.url === chosen)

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
          {found.length > 0 && !search.isPending ? (
            <>
              <h3 className="field-label">{t('sync.pick')}</h3>
              <ul className="sync-pcs" role="list">
                {found.map((x) => (
                  <li key={x.url}>
                    <button type="button" className="sync-pc" onClick={() => setChosen(x.url)}>
                      <Icon name="app" size={24} />
                      <span className="sync-pc-text">
                        <span className="pref-label">{x.name ?? t('sync.pcUnnamed')}</span>
                        <span className="field-hint">{host(x.url)}</span>
                      </span>
                      <Icon name="right" size={18} />
                    </button>
                  </li>
                ))}
              </ul>
            </>
          ) : (
            <div className="sync-look" role="status">
              <Icon name={gaveUp && round >= ROUNDS ? 'app' : 'search'} size={24} />
              <span className="sync-pc-text">
                <span className="pref-label">{!lanAllowed() || (gaveUp && round >= ROUNDS) ? t('sync.notFound') : t('sync.lookFor')}</span>
                <span className="field-hint">
                  {!lanAllowed() ? t('sync.errLocalNetwork') : round > 1 || gaveUp ? t('sync.notFoundHint', vars) : t('sync.findHint', vars)}
                </span>
              </span>
            </div>
          )}
          <div className="sync-pair-actions">
            {gaveUp && round >= ROUNDS && (
              <button type="button" className="btn btn-primary" onClick={() => (setRound(1), look())}>
                {t('sync.searchAgain')}
              </button>
            )}
            <button type="button" className="sync-link" onClick={() => back(true)}>
              {t('sync.byAddress')}
            </button>
          </div>
        </>
      )}
      {!searching && (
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
                <span className="pref-label">{pc?.name ?? t('sync.pcUnnamed')}</span>
                <span className="field-hint">{host(chosen ?? '')}</span>
              </span>
              <button
                type="button"
                className="sync-link"
                onClick={() => {
                  choose.current = true
                  back(false)
                }}
              >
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
              <button type="button" className="sync-link" onClick={() => back(false)}>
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
