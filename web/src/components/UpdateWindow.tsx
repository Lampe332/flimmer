import { useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { useI18n, type Key } from '../i18n'
import { locale } from '../lib/format'
import { IS_ANDROID_APP, pushBack } from '../lib/platform'
import { formatBytes } from '../lib/torrents'
import { isBusy, retryOf, updateApi, useUpdate, useUpdateCall, type Update, type UpdateError, type UpdateState } from '../lib/update'
import { noteLines, opensByItself } from '../lib/updateRules'
import { Toggle } from './Controls'
import Icon, { type IconName } from './Icon'
import { Mark } from './Logo'

const OPEN = 'flimmer:update'
/** Anything else that is open, the tour included. */
const OTHERS = 'dialog[open], .sheet, .tour, [aria-modal="true"], [role="menu"]'
/** The window waits this long for a quiet moment, again and again. */
const LOOK_MS = 1500

const STATE: Record<UpdateState, { text: Key; icon?: IconName }> = {
  idle: { text: 'update.new', icon: 'download' },
  checking: { text: 'update.checking' },
  downloading: { text: 'update.loading' },
  verifying: { text: 'update.verifying' },
  ready: { text: 'update.ready', icon: 'check' },
  permission: { text: 'update.permission', icon: 'shield' },
  installing: { text: 'update.installing' },
  failed: { text: 'pref.failed', icon: 'warn' },
}
const ERROR: Record<UpdateError, Key> = {
  offline: 'update.eOffline',
  no_digest: 'update.eDigest',
  mismatch: 'update.eMismatch',
  disk: 'update.eDisk',
  install: 'update.eInstall',
}

const share = (u: Update) => (u.total > 0 ? Math.min(1, u.bytes / u.total) : 0)
const percent = (part: number) => new Intl.NumberFormat(locale(), { style: 'percent' }).format(Math.floor(part * 100) / 100)

function Box({ u, onClose }: { u: Update; onClose: () => void }) {
  const { t } = useI18n()
  const run = useUpdateCall()
  const box = useRef<HTMLDialogElement>(null)
  const title = useRef<HTMLHeadingElement>(null)
  const close = useRef(onClose)
  close.current = onClose
  // Android sent the user back without installing: to its permission page, or to a "no".
  const before = useRef(u.state)
  const asked = useRef(false)
  const [back, setBack] = useState<'allow' | 'install' | null>(null)

  useEffect(() => {
    const dialog = box.current
    dialog?.showModal()
    title.current?.focus()
    const release = pushBack(() => close.current())
    return () => {
      dialog?.close()
      release()
    }
  }, [])

  useEffect(() => {
    const was = before.current
    before.current = u.state
    if (u.state === 'permission') asked.current = true
    if (u.state === 'installing') asked.current = false
    if (u.state === 'ready' && (was === 'permission' || was === 'installing')) setBack(asked.current ? 'allow' : 'install')
    else if (u.state !== 'ready') setBack(null)
  }, [u.state])

  const s = u.version ? STATE[u.state] : { text: 'update.current' as Key, icon: 'check' as IconName }
  const loading = u.state === 'downloading'
  const failed = u.state === 'failed'
  const part = share(u)
  const lines = noteLines(u.notes)
  const hint: Key | null = failed
    ? u.error && ERROR[u.error]
    : loading
      ? 'update.hintLoad'
      : u.state === 'permission' || back === 'allow'
        ? 'update.hintAllow'
        : back
          ? 'update.notYet'
          : IS_ANDROID_APP
            ? 'update.hintApp'
            : 'update.hintPc'

  const [label, action]: [Key, () => Promise<Update>] = failed
    ? ['update.retry', retryOf(u.error)]
    : u.state === 'permission' || back === 'allow'
      ? ['update.allow', updateApi.install]
      : u.state === 'ready' || u.state === 'installing'
        ? ['update.install', updateApi.install]
        : ['update.get', updateApi.download]

  return (
    <dialog
      ref={box}
      className="up-win"
      aria-labelledby="up-title"
      onCancel={(e) => {
        e.preventDefault()
        onClose()
      }}
      onClick={(e) => e.target === e.currentTarget && onClose()}
    >
      <div className="up-box">
        <header className="up-head">
          <Mark size={48} />
          <div>
            <h2 id="up-title" ref={title} tabIndex={-1}>
              {t('update.title')}
            </h2>
            <p className="up-versions">
              <span>{t('update.installed', { v: u.current })}</span>
              {u.version && <strong>{t('update.available', { v: u.version })}</strong>}
            </p>
          </div>
          <button type="button" className="icon-btn" onClick={onClose} aria-label={t('laden.close')}>
            <Icon name="close" size={18} />
          </button>
        </header>
        <div className="up-mid">
          <div className={`up-state${failed ? ' is-failed' : ''}`}>
            <p className="up-line">
              {s.icon ? <Icon name={s.icon} size={20} /> : <span className="spinner" aria-hidden="true" />}
              <span role="status">{t(s.text)}</span>
              {loading && <span className="up-pct">{percent(part)}</span>}
            </p>
            {loading && (
              <>
                <div className="up-bar" role="progressbar" aria-label={t('update.loading')} aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.floor(part * 100)}>
                  <span style={{ transform: `scaleX(${part})` }} />
                </div>
                <p className="up-bytes">
                  {formatBytes(u.bytes)} / {formatBytes(u.total)}
                </p>
              </>
            )}
            {u.version && hint && <p className="up-hint">{t(hint)}</p>}
            {run.isError && (
              <p className="field-error" role="alert">
                {t('pref.failed')}
              </p>
            )}
          </div>
          {u.version && (
            <section className="up-notes" aria-labelledby="up-notes" tabIndex={lines.length > 4 ? 0 : undefined}>
              <h3 id="up-notes">{t('update.notes')}</h3>
              {lines.length ? (
                <ul lang="en">
                  {lines.map((l, i) => (
                    <li key={i} className={l.sub ? 'is-sub' : undefined}>
                      {l.text}
                    </li>
                  ))}
                </ul>
              ) : (
                <p className="up-hint">{t('update.noNotes')}</p>
              )}
            </section>
          )}
        </div>
        <footer className="up-actions">
          {loading ? (
            <button type="button" className="btn btn-glass" disabled={run.isPending} onClick={() => run.mutate(updateApi.cancel)}>
              {t('update.cancel')}
            </button>
          ) : (
            <button type="button" className="btn btn-glass" onClick={onClose}>
              {t(u.version ? 'update.later' : 'laden.close')}
            </button>
          )}
          {u.version && !loading && (
            <button type="button" className="btn btn-primary" disabled={run.isPending || isBusy(u)} onClick={() => run.mutate(action)}>
              {t(label)}
            </button>
          )}
        </footer>
      </div>
    </dialog>
  )
}

let shown: string | null = null

/**
 * The window for a new version. It opens once per version by itself, in a quiet moment: not over the player
 * (`blocked`), another window, the tour or a field someone types in. Closing it never stops a download.
 */
export default function UpdateWindow({ blocked }: { blocked: boolean }) {
  const u = useUpdate()
  const { mutate } = useUpdateCall()
  const [open, setOpen] = useState(false)
  const version = !blocked && !open && opensByItself(u, shown) ? u?.version : null

  useEffect(() => {
    const show = () => setOpen(true)
    window.addEventListener(OPEN, show)
    return () => window.removeEventListener(OPEN, show)
  }, [])
  useEffect(() => {
    if (!version) return
    const timer = window.setInterval(() => {
      if (document.hidden || document.querySelector(OTHERS) || document.activeElement?.matches('input, textarea, select')) return
      shown = version
      setOpen(true)
      mutate(() => updateApi.set({ seen: version }))
    }, LOOK_MS)
    return () => window.clearInterval(timer)
  }, [version, mutate])

  return u && open && !blocked ? createPortal(<Box u={u} onClose={() => setOpen(false)} />, document.body) : null
}

/** A small dot where the way to the update leads, as long as there is one. */
export function UpdateDot() {
  const { t } = useI18n()
  const v = useUpdate()?.version
  return v ? <span className="sync-dot is-update" role="img" aria-label={t('update.has', { v })} /> : null
}

/** Settings, "Daten & Info": where this version stands, look for a new one, look by itself. */
export function UpdateRows() {
  const { t } = useI18n()
  const u = useUpdate()
  const run = useUpdateCall()
  const [looked, setLooked] = useState(false)
  if (!u) return null
  const busy = isBusy(u)
  const text = u.error
    ? t(ERROR[u.error])
    : u.state === 'downloading'
      ? `${t('update.loading')}, ${percent(share(u))}`
      : busy
        ? t(STATE[u.state].text)
        : u.version
          ? t('update.has', { v: u.version })
          : t(u.auto || looked ? 'update.current' : 'update.notAuto')
  return (
    <>
      <div className="pref-row">
        <div className="pref-text">
          <span className="pref-label">{t('update.row')}</span>
          <span className="field-hint up-row-state" role="status">
            {busy && <span className="spinner" aria-hidden="true" />}
            {run.isError ? t('pref.failed') : text}
          </span>
        </div>
        <div className="pref-control">
          {u.version && (
            <button type="button" className="btn btn-primary btn-s" onClick={() => window.dispatchEvent(new Event(OPEN))}>
              {t('update.show')}
            </button>
          )}
          <button
            type="button"
            className="btn btn-glass btn-s"
            disabled={busy || run.isPending}
            onClick={() => run.mutate(updateApi.check, { onSuccess: () => setLooked(true) })}
          >
            {t('update.check')}
          </button>
        </div>
      </div>
      <Toggle label={t('update.auto')} hint={t('update.autoHint')} checked={u.auto} onChange={(auto) => run.mutate(() => updateApi.set({ auto }))} />
    </>
  )
}
