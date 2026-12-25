import { useEffect, useRef, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useI18n } from '../i18n'
import { formatClock } from '../lib/format'
import { lanApi, sessionApi, type LanDevice, type LanState } from '../lib/session'
import { ago } from '../lib/syncText'
import { PrefRow, Toggle } from './Controls'
import Icon, { type IconName } from './Icon'
import { useTick } from './SyncBadge'

/** Nothing arrived for this long after the code opened: show what usually blocks it. */
const STUCK_MS = 25_000

/** The device's name is all the PC knows: "SM-X910" or "Tab" is a tablet, "Chrome auf Windows" a computer. */
function deviceIcon(d: LanDevice): IconName {
  if (/windows|mac|linux/i.test(d.name)) return 'app'
  return /tab|pad|SM-[XTP]\d/i.test(d.name) ? 'tablet' : 'phone'
}

function Device({ d, onRemove, busy }: { d: LanDevice; onRemove: () => void; busy: boolean }) {
  const { t } = useI18n()
  const [ask, setAsk] = useState(false)
  return (
    <li className="lan-device">
      <Icon name={deviceIcon(d)} size={24} />
      <span className="lan-device-text">
        <span className="pref-label">{d.name}</span>
        <span className="field-hint">
          {d.app ? (d.last_sync ? t('sync.devSynced', { when: ago(d.last_sync, t) }) : t('lan.deviceNotSynced')) : t('sync.devSeen', { when: ago(d.last_seen, t) })}
        </span>
      </span>
      {!ask ? (
        <button type="button" className="lan-x" aria-label={t('sync.devRemove', { name: d.name })} title={t('lan.deviceRemove')} onClick={() => setAsk(true)}>
          <Icon name="trash" size={18} />
        </button>
      ) : (
        <span className="pref-confirm-row" role="group" aria-label={t('lan.deviceRemoveAsk')}>
          <span className="pref-confirm">{t('lan.deviceRemoveAsk')}</span>
          <button type="button" className="btn btn-danger btn-s" disabled={busy} autoFocus onClick={onRemove}>
            {t('lan.deviceRemoveYes')}
          </button>
          <button type="button" className="btn btn-glass btn-s" onClick={() => setAsk(false)}>
            {t('common.cancel')}
          </button>
        </span>
      )}
    </li>
  )
}

function Devices({ list, busy, onRemove }: { list: LanDevice[]; busy: boolean; onRemove: (id: string) => void }) {
  useTick(1000)
  return (
    <ul className="lan-devices">
      {list.map((x) => (
        <Device key={x.id} d={x} busy={busy} onRemove={() => onRemove(x.id)} />
      ))}
    </ul>
  )
}

/** QR code, PIN and the three steps of an open pairing. The server counts the time; the page only shows it. */
function PairingBox({ lan, onClose }: { lan: LanState; onClose: () => void }) {
  const { t } = useI18n()
  const p = lan.pairing
  const [left, setLeft] = useState(p?.expires_in ?? 0)
  const [stuck, setStuck] = useState(false)
  useEffect(() => {
    setLeft(p?.expires_in ?? 0)
    const timer = window.setInterval(() => setLeft((n) => Math.max(0, n - 1)), 1000)
    return () => window.clearInterval(timer)
  }, [p?.pin, p?.expires_in])
  useEffect(() => {
    const timer = window.setTimeout(() => setStuck(true), STUCK_MS)
    return () => window.clearTimeout(timer)
  }, [])
  if (!p) return null
  return (
    <div className="lan-pairing" role="group" aria-label={t('lan.pairStart')}>
      {p.qr && <img className="lan-qr" src={`data:image/svg+xml;utf8,${encodeURIComponent(p.qr)}`} alt={t('lan.pairQr')} width={240} height={240} />}
      <div className="lan-pairing-text">
        <ol className="lan-steps">
          <li>{t('sync.step1')}</li>
          <li>{t('sync.step2')}</li>
          <li>{t('sync.step3')}</li>
        </ol>
        <p className="lan-pin-row">
          <span className="lan-pin-label">{t('sync.pinIs')}</span>
          <output className="lan-pin" aria-live="polite">
            {p.pin.slice(0, 3)} {p.pin.slice(3)}
          </output>
        </p>
        <p className="lan-pairing-foot">
          <span className="field-hint">{t('lan.pairExpires', { time: formatClock(left) })}</span>
          <button type="button" className="sync-link" onClick={onClose}>
            {t('lan.pairClose')}
          </button>
        </p>
      </div>
      {lan.url && <p className="field-hint lan-noapp">{t('sync.noApp', { url: lan.url })}</p>}
      {stuck && (
        <div className="lan-stuck" role="status">
          <h3 className="pref-label">{t('sync.stuck')}</h3>
          <ul>
            <li>{t('sync.stuck1')}</li>
            <li>{t('sync.stuck2')}</li>
            <li>{t('sync.stuck3')}</li>
          </ul>
        </div>
      )}
    </div>
  )
}

/** "Handy & Tablet im WLAN" in the PC's settings: one switch, then QR code and PIN, then the connected devices. */
export function LanSettings() {
  const { t } = useI18n()
  const qc = useQueryClient()
  const [added, setAdded] = useState<string | null>(null)
  const known = useRef<Set<string> | null>(null)
  // Just switched on: the code opens by itself as soon as the PC has its address.
  const [opening, setOpening] = useState(false)
  const lan = useQuery({
    queryKey: ['lan'],
    queryFn: lanApi.get,
    retry: false,
    // While a pairing is open or the address is still being opened, look again soon.
    refetchInterval: (q) => {
      const d = q.state.data
      return d?.pairing || (d?.enabled && !d.active_ip) ? 1500 : d?.devices.length ? 5000 : 15000
    },
  })
  const refresh = (next?: LanState) => (next ? qc.setQueryData(['lan'], next) : void qc.invalidateQueries({ queryKey: ['lan'] }))
  const turn = useMutation({ mutationFn: (v: { enabled: boolean; ip: string | null }) => lanApi.put(v.enabled, v.ip), onSettled: () => refresh() })
  const pairing = useMutation({ mutationFn: lanApi.pairingStart, onSuccess: (next) => refresh(next) })
  const close = useMutation({ mutationFn: lanApi.pairingStop, onSettled: () => refresh() })
  const remove = useMutation({ mutationFn: lanApi.deviceRemove, onSettled: () => refresh() })

  const d = lan.data
  // A device that appears while the page is open was just paired: say so.
  useEffect(() => {
    if (!d) return
    const ids = new Set(d.devices.map((x) => x.id))
    const fresh = known.current && d.devices.find((x) => !known.current?.has(x.id))
    known.current = ids
    if (fresh) setAdded(fresh.name)
  }, [d])
  const { mutate: open } = pairing
  const reachable = !!d?.enabled && !!d.active_ip
  useEffect(() => {
    if (!opening || !reachable) return
    setOpening(false)
    open()
  }, [opening, reachable, open])

  if (!d) return lan.isError ? <p className="field-error">{t('pref.failed')}</p> : <p className="field-hint">{t('common.loading')}</p>
  const failed = turn.isError || pairing.isError || close.isError || remove.isError
  const noNetwork = d.enabled && d.candidates.length === 0
  const bindFailed = d.enabled && !noNetwork && !!d.error
  return (
    <>
      <p className="field-hint">{t('sync.pcIntro')}</p>
      <Toggle
        label={t('sync.allow')}
        hint={t('sync.allowHint')}
        checked={turn.isPending ? turn.variables.enabled : d.enabled}
        disabled={turn.isPending}
        onChange={(enabled) => {
          setAdded(null)
          setOpening(enabled)
          turn.mutate({ enabled, ip: d.ip })
        }}
      />
      {noNetwork && <p className="field-error">{t('lan.noNetwork')}</p>}
      {bindFailed && <p className="field-error">{t('lan.bindFailed')}</p>}
      {d.enabled && !d.active_ip && !noNetwork && !bindFailed && (
        <p className="field-hint" role="status">
          {t('sync.opening')}
        </p>
      )}
      {d.enabled && d.pairing && <PairingBox key={d.pairing.pin} lan={d} onClose={() => close.mutate()} />}
      {added && !d.pairing && (
        <p className="connect-result" role="status">
          <Icon name="check" size={18} stroke={2.4} />
          {t('lan.added', { name: added })}
        </p>
      )}
      {reachable && !d.pairing && (
        <div className="pref-actions">
          <button
            type="button"
            className="btn btn-primary"
            disabled={pairing.isPending}
            onClick={() => {
              setAdded(null)
              open()
            }}
          >
            <Icon name="plus" size={16} />
            {t('lan.pairStart')}
          </button>
        </div>
      )}
      {failed && (
        <p className="field-error" role="alert">
          {t('pref.failed')}
        </p>
      )}
      {(d.enabled || d.devices.length > 0) && (
        <div className="lan-list">
          <h3 className="field-label">{t('lan.devices')}</h3>
          {d.devices.length === 0 ? <p className="field-hint">{t('lan.noDevices')}</p> : <Devices list={d.devices} busy={remove.isPending} onRemove={(id) => remove.mutate(id)} />}
        </div>
      )}
      {d.enabled && (
        <details className="lan-more">
          <summary>
            <Icon name="right" size={16} />
            {t('sync.more')}
          </summary>
          <PrefRow label={t('lan.address')} hint={t('lan.addressHint')}>
            {d.url && <code className="lan-url">{d.url}</code>}
          </PrefRow>
          {d.candidates.length > 1 && (
            <PrefRow label={t('lan.network')} htmlFor="lan-ip">
              <span className="select">
                <select id="lan-ip" value={d.ip ?? ''} disabled={turn.isPending} onChange={(e) => turn.mutate({ enabled: true, ip: e.target.value || null })}>
                  <option value="">{t('lan.networkAuto')}</option>
                  {d.candidates.map((c) => (
                    <option key={c.ip} value={c.ip}>
                      {c.name ? `${c.ip} (${c.name})` : c.ip}
                    </option>
                  ))}
                </select>
                <Icon name="down" size={14} />
              </span>
            </PrefRow>
          )}
          <p className="field-hint">{t('lan.firewall')}</p>
          <p className="field-hint">{t('lan.install')}</p>
          <p className="field-hint">{t('lan.limits')}</p>
        </details>
      )}
    </>
  )
}

/** What a paired device sees instead of the PC-only settings. */
export function ThisDevice({ name }: { name: string | null }) {
  const { t } = useI18n()
  const qc = useQueryClient()
  const [ask, setAsk] = useState(false)
  const out = useMutation({ mutationFn: sessionApi.logout, onSuccess: () => qc.invalidateQueries() })
  return (
    <>
      <p className="field-hint">{t('lan.thisDeviceText', { name: name ?? '?' })}</p>
      <div className="pref-actions">
        {!ask ? (
          <button type="button" className="btn btn-glass btn-s" onClick={() => setAsk(true)}>
            <Icon name="close" size={15} />
            {t('lan.logout')}
          </button>
        ) : (
          <span className="pref-confirm-row" role="group" aria-label={t('lan.logoutAsk')}>
            <span className="pref-confirm">{t('lan.logoutAsk')}</span>
            <button type="button" className="btn btn-danger btn-s" disabled={out.isPending} autoFocus onClick={() => out.mutate()}>
              {t('lan.logoutYes')}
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
