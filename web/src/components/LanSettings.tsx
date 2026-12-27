import { useEffect, useRef, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useI18n } from '../i18n'
import { ApiError } from '../lib/api'
import { lanApi, sessionApi, useSession, type LanDevice, type LanPairing, type LanState } from '../lib/session'
import { ago } from '../lib/syncText'
import { PrefRow } from './Controls'
import Icon, { type IconName } from './Icon'
import { useTick } from './SyncBadge'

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

/** A device that connects again keeps its id, but not the time. */
const key = (d: LanDevice) => `${d.id} ${d.created_at}`

/** Windows blocks phones and tablets until the user allows Flimmer once. */
function Firewall({ onDone, onSkip }: { onDone: (next: LanState) => void; onSkip: () => void }) {
  const { t } = useI18n()
  const allow = useMutation({ mutationFn: lanApi.firewall, onSuccess: onDone })
  const declined = allow.error instanceof ApiError && allow.error.code === 'declined'
  return (
    <div className="lan-gate" role="group" aria-labelledby="lan-gate">
      <h3 id="lan-gate">{t('lan.fwTitle')}</h3>
      <p className="field-hint">{t('lan.fwText', { button: t('lan.allow') })}</p>
      {allow.isError && (
        <p className="field-error" role="alert">
          {declined ? t('lan.fwDeclined', { button: t('lan.allow') }) : t('lan.fwFailed', { button: t('lan.fwSkip') })}
        </p>
      )}
      <div className="sync-pair-actions">
        <button type="button" className="btn btn-primary" disabled={allow.isPending} onClick={() => allow.mutate()}>
          {allow.isPending ? t('lan.fwWait') : t('lan.allow')}
        </button>
        <button type="button" className="sync-link" onClick={onSkip}>
          {t('lan.fwSkip')}
        </button>
      </div>
    </div>
  )
}

/** The two ways in: scan the code, or tap this PC in the app. The PIN is only for the rest. */
function Connect({ p, blocked, onAllow, onClose }: { p: LanPairing | null; blocked: boolean; onAllow: () => void; onClose: () => void }) {
  const { t } = useI18n()
  const name = useSession().data?.name
  if (!p?.qr)
    return (
      <p className="lan-opening" role="status">
        <span className="spinner" aria-hidden="true" />
        {t('sync.opening')}
      </p>
    )
  return (
    <div className="lan-pairing" role="group" aria-label={t('lan.pairStart')}>
      <img className="lan-qr" src={`data:image/svg+xml;utf8,${encodeURIComponent(p.qr)}`} alt={t('lan.pairQr')} width={240} height={240} />
      <div className="lan-pairing-text">
        <h3>{t('lan.scan')}</h3>
        <p>{t('lan.orTap', { menu: t('sync.stNoneHint'), pc: name || t('sync.pcUnnamed') })}</p>
        <p className="field-hint">{t('lan.sameWifi')}</p>
        {blocked && (
          <p className="field-hint">
            {t('lan.fwMissing')}{' '}
            <button type="button" className="sync-link" onClick={onAllow}>
              {t('lan.allow')}
            </button>
          </p>
        )}
        <div className="lan-pairing-foot">
          <span className="lan-pin-row">
            {t('sync.pinIs')}
            <output className="lan-pin">
              {p.pin.slice(0, 3)} {p.pin.slice(3)}
            </output>
          </span>
          <button type="button" className="sync-link" onClick={onClose}>
            {t('lan.pairClose')}
          </button>
        </div>
      </div>
    </div>
  )
}

/** "Geräte" in the PC's settings: one button that switches on whatever is needed, then the connected devices. */
export function LanSettings() {
  const { t } = useI18n()
  const qc = useQueryClient()
  // The connect area stays open until a device is in or the user closes it; a PIN that runs out is replaced quietly.
  const [connecting, setConnecting] = useState(false)
  const [skipped, setSkipped] = useState(false)
  const [added, setAdded] = useState<string | null>(null)
  const known = useRef<Set<string> | null>(null)
  const lastPairing = useRef<LanPairing | null>(null)
  const lan = useQuery({
    queryKey: ['lan'],
    queryFn: lanApi.get,
    retry: false,
    staleTime: 0,
    refetchInterval: (q) => (connecting || q.state.data?.pairing ? 1500 : q.state.data?.devices.length ? 5000 : 15000),
  })
  const refresh = async (next?: LanState) => {
    if (!next) return qc.invalidateQueries({ queryKey: ['lan'] })
    // An older answer still on its way must not take the new one back.
    await qc.cancelQueries({ queryKey: ['lan'] })
    qc.setQueryData(['lan'], next)
  }
  const turn = useMutation({ mutationFn: (v: { enabled: boolean; ip: string | null }) => lanApi.put(v.enabled, v.ip), onSettled: () => refresh() })
  const pairing = useMutation({
    mutationFn: lanApi.pairingStart,
    onSuccess: async (next) => {
      if (!next.pairing) setConnecting(false)
      await refresh(next)
    },
    onError: () => setConnecting(false),
  })
  const close = useMutation({ mutationFn: lanApi.pairingStop, onSettled: () => refresh() })
  const remove = useMutation({ mutationFn: lanApi.deviceRemove, onSettled: () => refresh() })

  const d = lan.data
  const blocked = d?.firewall === 'ask' || d?.firewall === 'blocked'
  const gate = connecting && blocked && !skipped
  const { mutate: open, isPending: opening } = pairing
  const { mutate: stop } = close
  useEffect(() => {
    if (!d) return
    const before = known.current
    known.current = new Set(d.devices.map(key))
    // The page was opened again while a code is still valid.
    if (!before && d.pairing) return setConnecting(true)
    const fresh = before && d.devices.find((x) => !before.has(key(x)))
    if (fresh) {
      setAdded(fresh.name)
      setConnecting(false)
      if (d.pairing) stop()
      return
    }
    if (connecting && !gate && !d.pairing && !opening) open()
  }, [d, connecting, gate, opening, open, stop])

  if (!d) return lan.isError ? <p className="field-error">{t('pref.failed')}</p> : <p className="field-hint">{t('common.loading')}</p>
  if (d.pairing) lastPairing.current = d.pairing
  else if (!connecting) lastPairing.current = null
  const noNetwork = d.enabled && d.candidates.length === 0
  const bindFailed = d.enabled && !noNetwork && !!d.error
  const noPairing = pairing.isSuccess && !pairing.data.pairing && !noNetwork && !bindFailed
  const failed = turn.isError || pairing.isError || close.isError || remove.isError || noPairing
  return (
    <>
      {gate ? (
        <Firewall
          onDone={(next) => {
            setSkipped(true)
            void refresh(next)
          }}
          onSkip={() => setSkipped(true)}
        />
      ) : connecting ? (
        <Connect
          p={lastPairing.current}
          blocked={blocked}
          onAllow={() => setSkipped(false)}
          onClose={() => {
            setConnecting(false)
            stop()
          }}
        />
      ) : (
        <div className="lan-start">
          {added ? (
            <p className="connect-result" role="status">
              <Icon name="check" size={18} stroke={2.4} />
              {t('lan.added', { name: added })}
            </p>
          ) : (
            <p className="field-hint">{t('sync.pcIntro')}</p>
          )}
          <button
            type="button"
            className={`btn btn-lg ${added ? 'btn-glass' : 'btn-primary'}`}
            onClick={() => {
              setAdded(null)
              setSkipped(false)
              setConnecting(true)
            }}
          >
            <Icon name="plus" size={18} />
            {t(added ? 'lan.pairMore' : 'lan.pairStart')}
          </button>
        </div>
      )}
      {noNetwork && <p className="field-error">{t('lan.noNetwork')}</p>}
      {bindFailed && <p className="field-error">{t('lan.bindFailed')}</p>}
      {failed && (
        <p className="field-error" role="alert">
          {t('pref.failed')}
        </p>
      )}
      {d.devices.length > 0 && (
        <div className="lan-list">
          <h3 className="field-label">{t('lan.devices')}</h3>
          {!d.enabled && <p className="field-hint">{t('lan.accessOff', { button: t('lan.pairStart') })}</p>}
          <Devices list={d.devices} busy={remove.isPending} onRemove={(id) => remove.mutate(id)} />
        </div>
      )}
      {(d.enabled || d.devices.length > 0) && (
        <details className="lan-more">
          <summary>
            <Icon name="right" size={16} />
            {t('sync.more')}
          </summary>
          {d.enabled && d.url && (
            <PrefRow label={t('lan.address')} hint={t('lan.addressHint')}>
              <code className="lan-url">{d.url}</code>
            </PrefRow>
          )}
          {d.enabled && d.candidates.length > 1 && (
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
          <PrefRow label={t('lan.access')} hint={t('lan.accessHint')}>
            <button
              type="button"
              className="btn btn-glass btn-s"
              disabled={turn.isPending}
              onClick={() => {
                setConnecting(false)
                setAdded(null)
                turn.mutate({ enabled: !d.enabled, ip: d.ip })
              }}
            >
              {t(d.enabled ? 'lan.turnOff' : 'lan.turnOn')}
            </button>
          </PrefRow>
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
