import { useEffect, useRef, useState } from 'react'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { useI18n, type Key } from '../i18n'
import { ApiError } from '../lib/api'
import { locale } from '../lib/format'
import { SYNC_KEY, askLan, lanAllowed, refreshSynced, syncApi, useSyncStatus, type FoundPc, type SyncStatus } from '../lib/sync'
import { PrefRow } from './Controls'
import Icon from './Icon'

type T = (k: Key, vars?: Record<string, string | number>) => string

/** "vor 3 Minuten" / "3 minutes ago"; under a minute "gerade eben". */
function ago(ms: number, t: T): string {
  const s = Math.max(0, (Date.now() - ms) / 1000)
  if (s < 45) return t('sync.justNow')
  const rtf = new Intl.RelativeTimeFormat(locale(), { numeric: 'auto' })
  if (s < 3600) return rtf.format(-Math.max(1, Math.round(s / 60)), 'minute')
  if (s < 86400) return rtf.format(-Math.round(s / 3600), 'hour')
  return rtf.format(-Math.round(s / 86400), 'day')
}

/** `192.168.1.20:43300` from `http://192.168.1.20:43300`. */
const host = (url: string) => url.replace(/^https?:\/\//, '').replace(/\/$/, '')

/** The phone's model from the WebView's user agent ("Pixel 8"), for the PC's device list. */
function deviceName(): string | undefined {
  const m = /Android [\d.]+; ([^;)]+)/.exec(navigator.userAgent)?.[1]?.replace(/ Build\/.*$/, '').trim()
  return m && m !== 'K' ? m : undefined
}

/** Unreachable: on Android 17 often only because the home network is not allowed for Flimmer. */
const unreachable = (t: T) => t(lanAllowed() ? 'sync.errUnreachable' : 'sync.errLocalNetwork')

function errorText(e: unknown, t: T): string {
  const vars = { area: t('lan.title'), button: t('lan.pairStart') }
  if (!(e instanceof ApiError)) return t('sync.errOther')
  switch (e.code) {
    case 'wrong_pin':
      return t('sync.errPin')
    case 'closed':
      return t('sync.errClosed', vars)
    case 'locked': {
      // The server names the wait as "try again in m:ss".
      const time = /in (\d+:\d{2})/.exec(e.message)?.[1]
      return time ? t('sync.errLockedFor', { ...vars, time }) : t('sync.errLocked', vars)
    }
    case 'self_pair':
      return t('sync.errSelf')
    case 'full':
      return t('sync.errFull')
    case 'hub_unreachable':
      return unreachable(t)
    case 'hub_too_old':
      return t('sync.errOld')
    case 'hub_refused':
    case 'pair_failed':
      return t('sync.errRefused')
  }
  if (e.status === 0) return unreachable(t)
  if (e.status === 400) return t('sync.errAddress')
  return t('sync.errOther')
}

/** Why the last round failed, in the user's language (the server's `last_error` is English). */
function lastErrorText(s: SyncStatus, t: T): string {
  switch (s.last_error_code) {
    case 'unreachable':
    case 'timeout':
    case 'network':
      return unreachable(t)
    case 'refused':
      return t('sync.errHubRefused', { area: t('lan.title') })
    case undefined:
    case null:
      return s.last_error ?? ''
  }
  return t('sync.errOther')
}

/** Not connected yet: find the PC, pick it, type the PIN. The first-run flow uses it without the sync intro (`setup`). */
export function Pairing({ revoked, hub, setup, onConnected }: { revoked: boolean; hub: string | null; setup?: boolean; onConnected?: (s: SyncStatus) => void }) {
  const { t } = useI18n()
  const qc = useQueryClient()
  const [chosen, setChosen] = useState<string | null>(null)
  const [manual, setManual] = useState(false)
  const [address, setAddress] = useState('')
  const [pin, setPin] = useState('')
  const pinRef = useRef<HTMLInputElement>(null)
  const search = useMutation({ mutationFn: syncApi.discover })
  // Finding and connecting need the home network: ask for it when the page opens.
  useEffect(askLan, [])
  const found: FoundPc[] = search.data ?? []
  // A single hit is the PC: pick it right away.
  useEffect(() => {
    if (search.data?.length === 1) setChosen(search.data[0]!.url)
  }, [search.data])
  const target = manual ? address.trim() : chosen
  useEffect(() => {
    if (chosen && !manual) pinRef.current?.focus()
  }, [chosen, manual])
  const connect = useMutation({
    mutationFn: () => syncApi.connect(target ?? '', pin, deviceName()),
    onSuccess: (s) => {
      qc.setQueryData(SYNC_KEY, s)
      refreshSynced(qc)
      onConnected?.(s)
      // the form gives way to the short status card: close the keyboard and show the card from its top,
      // otherwise the page stays scrolled down to where the PIN field was and shows only empty space
      ;(document.activeElement as HTMLElement | null)?.blur()
      window.scrollTo({ top: 0 })
    },
  })
  const vars = { area: t('lan.title'), button: t('lan.pairStart') }
  const ready = !!target && pin.length === 6 && !connect.isPending

  return (
    <>
      {revoked && (
        <p className="field-error" role="alert">
          {hub ? t('sync.revokedBy', { pc: hub }) : t('sync.revoked')}
        </p>
      )}
      {!setup && <p className="field-hint sync-intro">{t('sync.intro')}</p>}
      <p className="pref-note">
        <Icon name="app" size={16} />
        {t('sync.how', vars)}
      </p>
      <div className="pref-actions">
        <button
          type="button"
          className="btn btn-primary btn-s"
          disabled={search.isPending}
          onClick={() => {
            setManual(false)
            setChosen(null)
            connect.reset()
            search.mutate()
          }}
        >
          <Icon name="search" size={15} />
          {search.isPending ? t('sync.searching') : search.isSuccess ? t('sync.searchAgain') : t('sync.search')}
        </button>
        <button type="button" className="btn btn-glass btn-s" aria-expanded={manual} onClick={() => setManual((m) => !m)}>
          {t('sync.manual')}
        </button>
      </div>
      {search.isPending && (
        <p className="field-hint" role="status">
          {t('sync.searchingHint')}
        </p>
      )}
      {search.isError && (
        <p className="field-error" role="alert">
          {lanAllowed() ? t('sync.errSearch') : t('sync.errLocalNetwork')}
        </p>
      )}
      {search.isSuccess && !manual && (
        <>
          <h3 className="field-label">{t('sync.found')}</h3>
          {found.length === 0 ? (
            <p className="field-hint" role="status">
              {lanAllowed() ? t('sync.none', vars) : t('sync.errLocalNetwork')}
            </p>
          ) : (
            <ul className="sync-pcs" role="list">
              {found.map((pc) => (
                <li key={pc.url}>
                  <button type="button" className="sync-pc" aria-pressed={chosen === pc.url} onClick={() => setChosen(pc.url)}>
                    <Icon name="app" size={18} />
                    <span className="sync-pc-text">
                      <span className="pref-label">{pc.name ?? t('sync.pcUnnamed')}</span>
                      <span className="field-hint">{host(pc.url)}</span>
                    </span>
                    {chosen === pc.url && <Icon name="check" size={16} stroke={2.2} />}
                  </button>
                </li>
              ))}
            </ul>
          )}
        </>
      )}
      {manual && (
        <PrefRow label={t('sync.address')} hint={t('sync.addressHint', vars)} htmlFor="sync-address">
          <input
            id="sync-address"
            className="input"
            type="url"
            inputMode="url"
            autoComplete="off"
            spellCheck={false}
            placeholder="192.168.1.20:43300"
            value={address}
            onChange={(e) => setAddress(e.target.value)}
          />
        </PrefRow>
      )}
      {target && (
        <form
          className="sync-pin-form"
          onSubmit={(e) => {
            e.preventDefault()
            if (ready) connect.mutate()
          }}
        >
          <PrefRow label={t('sync.pin')} hint={t('sync.pinHint', vars)} htmlFor="sync-pin">
            <input
              ref={pinRef}
              id="sync-pin"
              className="input sync-pin"
              type="text"
              inputMode="numeric"
              pattern="[0-9]*"
              autoComplete="one-time-code"
              maxLength={6}
              placeholder="000000"
              value={pin}
              onChange={(e) => {
                setPin(e.target.value.replace(/\D/g, '').slice(0, 6))
                if (connect.isError) connect.reset()
              }}
            />
          </PrefRow>
          <div className="pref-actions">
            <button type="submit" className="btn btn-primary btn-s" disabled={!ready}>
              <Icon name="check" size={15} />
              {connect.isPending ? t('sync.connecting') : t('sync.connect')}
            </button>
          </div>
        </form>
      )}
      {connect.isError && (
        <p className="field-error" role="alert">
          {errorText(connect.error, t)}
        </p>
      )}
    </>
  )
}

/** Connected: which PC, when the last round went through, sync now, disconnect. */
function Connected({ s }: { s: SyncStatus }) {
  const { t } = useI18n()
  const qc = useQueryClient()
  const [ask, setAsk] = useState(false)
  const [, tick] = useState(0)
  useEffect(() => {
    const timer = window.setInterval(() => tick((n) => n + 1), 30_000)
    return () => window.clearInterval(timer)
  }, [])
  const now = useMutation({
    mutationFn: syncApi.now,
    onSuccess: (next) => {
      qc.setQueryData(SYNC_KEY, next)
      refreshSynced(qc)
    },
  })
  const off = useMutation({ mutationFn: syncApi.disconnect, onSuccess: () => qc.invalidateQueries({ queryKey: SYNC_KEY }) })
  const busy = s.running || now.isPending

  return (
    <>
      {/* one block, not a label/value row: on a phone the name would sit far right of its label */}
      <div className="sync-hub">
        <span className="field-hint">{t('sync.connectedTo')}</span>
        <span className="pref-label">{s.hub_name ?? t('sync.pcUnnamed')}</span>
        {s.hub_url && <span className="field-hint">{host(s.hub_url)}</span>}
      </div>
      <p className={busy ? 'field-hint' : 'set-saved'} role="status">
        {!busy && s.last_ok && <Icon name="check" size={15} stroke={2.2} />}
        {busy ? t('sync.running') : s.last_ok ? t('sync.last', { when: ago(s.last_ok, t) }) : t('sync.never')}
      </p>
      {s.last_error && !busy && (
        <p className="field-error" role="alert">
          {t('sync.lastError', { msg: lastErrorText(s, t) })}
        </p>
      )}
      {now.isError && <p className="field-error">{errorText(now.error, t)}</p>}
      <p className="field-hint">{t('sync.auto')}</p>
      <div className="pref-actions">
        <button type="button" className="btn btn-primary btn-s" disabled={busy} onClick={() => now.mutate()}>
          <Icon name="refresh" size={15} />
          {t('sync.now')}
        </button>
        {!ask ? (
          <button type="button" className="btn btn-glass btn-s" onClick={() => setAsk(true)}>
            <Icon name="close" size={15} />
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
  const s = status.data
  // A round runs, or the first one after connecting has not left a result yet.
  const running = !!s && (s.running || (s.connected && !s.last_ok && !s.last_error))
  // Watch it end, then show its rows.
  const was = useRef(running)
  useEffect(() => {
    if (was.current && !running) refreshSynced(qc)
    was.current = running
    if (!running) return
    const timer = window.setTimeout(() => void qc.invalidateQueries({ queryKey: SYNC_KEY }), 1500)
    return () => window.clearTimeout(timer)
  }, [running, status.dataUpdatedAt, qc])

  if (status.isPending) return <p className="field-hint">{t('sync.loading')}</p>
  if (status.isError || !status.data) return <p className="field-error">{t('pref.failed')}</p>
  return status.data.connected ? <Connected s={status.data} /> : <Pairing revoked={!!status.data.revoked} hub={status.data.hub_name} />
}
