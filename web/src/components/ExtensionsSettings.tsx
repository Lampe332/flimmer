import { lazy, Suspense, useEffect, useId, useMemo, useState, type FormEvent, type ReactNode } from 'react'
import { useMutation } from '@tanstack/react-query'
import { useSearchParams } from 'react-router'
import { Segmented } from './Controls'
import { Waiting } from './Guide'
import Icon from './Icon'
import { useClip } from '../lib/clip'
import { useI18n } from '../i18n'
import { errorText } from '../lib/errors'
import { useSession } from '../lib/session'
import {
  extApi,
  useDropAsk,
  useExtAction,
  useExtDetails,
  useExtLinks,
  useHostAsks,
  useInstalled,
  useMarketplace,
  usePending,
  useSetLinks,
  useUpdateAll,
  type ExtKind,
  type Installed,
  type Offer,
  type Pending,
} from '../lib/extensions'
import '../extensions.css'
import { locale } from '../lib/format'

/** The builder (and its CodeMirror) is fetched only when its tab opens. */
const ExtensionBuilder = lazy(() => import('./ExtensionBuilder'))

type Tab = 'market' | 'installed' | 'updates' | 'builder'
type KindFilter = 'all' | ExtKind
const KINDS: ExtKind[] = ['stream-provider', 'torrent-provider']

/** "github.com/user/repo" and "user/repo" count too; anything that is no http(s) address does not. */
export function cleanLink(raw: string): string | null {
  const v = raw.trim().replace(/^([\w-]+\/[\w.-]+)$/, (m) => (m.split('/')[0]!.includes('.') ? m : `github.com/${m}`))
  if (!v) return null
  try {
    const u = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(v) ? v : `https://${v}`)
    if ((u.protocol !== 'https:' && u.protocol !== 'http:') || !u.hostname.includes('.') && u.hostname !== 'localhost' && !/^\d/.test(u.hostname)) return null
    return u.href.replace(/\/$/, '')
  } catch {
    return null
  }
}

/**
 * Settings > Extensions: the marketplace links on top, then Marketplace / Installed / Updates. Every device installs on
 * its own server; links and installed extensions sync with the PC in both directions.
 */
export default function ExtensionsSettings() {
  const { t } = useI18n()
  const device = useSession().data?.role === 'device'
  const links = useExtLinks()
  const installed = useInstalled()
  const pending = usePending()
  const hasLinks = (links.data?.length ?? 0) > 0
  const market = useMarketplace(hasLinks)
  const [params, setParams] = useSearchParams()
  const updates = (installed.data ?? []).filter((x) => x.updateAvailable)
  const fallback: Tab = !hasLinks && (installed.data?.length ?? 0) > 0 ? 'installed' : 'market'
  const asked = params.get('tab')
  // paired devices may not use the builder (the server answers 403), so they never get its tab
  const tab: Tab = asked === 'installed' || asked === 'updates' || asked === 'market' || (asked === 'builder' && !device) ? asked : fallback
  const setTab = (v: Tab) => {
    const next = new URLSearchParams(params)
    next.set('tab', v)
    setParams(next, { replace: true })
  }

  const count = installed.data?.length ?? 0
  const build = !device && tab !== 'builder' && (
    <button type="button" className="link-btn ext-build" onClick={() => setTab('builder')}>
      {t('setup.build')}
    </button>
  )

  // Nothing here yet: one thing to do, no tabs around it.
  if (tab !== 'builder' && !hasLinks && !count && !links.isPending && !installed.isPending && !Object.keys(pending.data ?? {}).length)
    return (
      <div className="prefs-sec ext" id="sec-erweiterungen">
        <section className="ext-first" aria-labelledby="ext-first-title">
          <h3 className="ext-empty-title" id="ext-first-title">
            {t('setup.sourcesTitle')}
          </h3>
          <p className="ext-empty-text">{t('setup.sourcesText')}</p>
          <LinkManager bare links={links.data} loading={links.isPending} failed={links.isError} />
        </section>
        {build}
      </div>
    )

  return (
    <div className="prefs-sec ext" id="sec-erweiterungen">
      {device && (
        <p className="ext-sync">
          <Icon name="refresh" size={15} />
          {t('ext.syncNote')}
        </p>
      )}
      <LinkManager links={links.data} loading={links.isPending} failed={links.isError} sources={market.isPlaceholderData ? undefined : market.data?.sources} />
      <section className="set-card pref-card pref-group ext-main" aria-label={t('pref.extensions')}>
        <div className="ext-bar">
          <Segmented<Tab>
            label={t('pref.extensions')}
            value={tab}
            onChange={setTab}
            options={[
              { id: 'market', label: t('ext.tabMarket') },
              { id: 'installed', label: t('ext.tabInstalled'), count },
              // updates and the builder only take room when there is something to see
              ...(updates.length || tab === 'updates' ? [{ id: 'updates' as const, label: t('ext.tabUpdates'), count: updates.length || undefined }] : []),
              ...(tab === 'builder' ? [{ id: 'builder' as const, label: t('ext.tabBuilder') }] : []),
            ]}
          />
          {updates.length > 0 && <UpdateAll ids={updates.map((x) => x.id)} />}
        </div>
        {tab === 'builder' ? (
          <Suspense
            fallback={
              <p className="scan-waiting ext-wait" role="status">
                <span className="bars" aria-hidden="true" />
              </p>
            }
          >
            <ExtensionBuilder onShowInstalled={() => setTab('installed')} />
          </Suspense>
        ) : tab === 'market' ? (
          hasLinks ? (
            <MarketTab offers={market.data?.extensions} loading={market.isPending} old={market.isPlaceholderData} error={market.isPlaceholderData ? null : market.error} lastCheck={market.data?.lastCheck ?? null} />
          ) : (
            !links.isPending && <p className="ext-none">{t('setup.sourcesText')}</p>
          )
        ) : (
          <InstalledTab
            list={tab === 'updates' ? updates : installed.data}
            loading={installed.isPending}
            error={installed.error}
            updates={tab === 'updates'}
            pending={pending.data ?? {}}
            offers={market.data?.extensions}
          />
        )}
      </section>
      {build}
    </div>
  )
}

/**
 * The marketplace links. On the PC a copied link lands in the field by itself; adding it stays a click.
 * `bare`: without the card and its title, where the page around it has its own.
 */
export function LinkManager({ links, loading, failed, sources, bare }: { bare?: boolean; links?: string[]; loading: boolean; failed: boolean; sources?: { link: string; ok: boolean; error?: string | null; count: number }[] }) {
  const { t } = useI18n()
  const save = useSetLinks()
  const [draft, setDraft] = useState('')
  const [problem, setProblem] = useState<string | null>(null)
  const [more, setMore] = useState(false)
  const [caught, setCaught] = useState('')
  const [shared, setShared] = useState<string | null>(null)
  // A scanned marketplace code: the link waits in the field until "Add".
  const [params, setParams] = useSearchParams()
  const offered = params.get('add')
  useEffect(() => {
    if (offered === null) return
    setDraft(cleanLink(offered) ?? '')
    setMore(true)
    setParams((p) => (p.delete('add'), p), { replace: true })
  }, [offered, setParams])
  const list = links ?? []
  const has = (link: string) => list.some((l) => l.replace(/\/$/, '').toLowerCase() === link.toLowerCase())
  // the first link has its field open; once there is one, another is the exception
  const form = !list.length || more
  const watching = useClip('link', form && !loading && !draft && !save.isPending, (text) => {
    const link = cleanLink(text)
    if (!link || has(link)) return
    setDraft(link)
    setCaught(link)
  })
  const add = (e: FormEvent) => {
    e.preventDefault()
    const link = cleanLink(draft)
    if (!link) return setProblem(t('ext.linkBad'))
    if (has(link)) return setProblem(t('ext.linkDup'))
    setProblem(null)
    save.mutate([...list, link], { onSuccess: () => (setDraft(''), setMore(false)) })
  }
  return (
    <section className={bare ? 'ext-links' : 'set-card pref-card pref-group ext-links'} aria-label={t('ext.links')}>
      {!bare && (
        <>
          <h3 className="pref-group-title">{t('ext.links')}</h3>
        </>
      )}
      {failed && <p className="field-error">{t('set.saveFailed')}</p>}
      {!loading && list.length > 0 && (
        <ul className="ext-linklist">
          {list.map((l) => {
            const s = sources?.find((x) => x.link === l)
            return (
              <li key={l} className={`ext-link${s && !s.ok ? ' is-bad' : ''}`}>
                <span className="ext-link-text">
                  <span className="ext-link-url" title={l}>
                    {l.replace(/^https?:\/\//, '')}
                  </span>
                  <span className={`ext-link-state${s && !s.ok ? ' is-bad' : ''}`}>
                    {!s ? (
                      <span className="bars" aria-hidden="true" />
                    ) : s.ok ? (
                      t('ext.linkCount', { n: s.count })
                    ) : (
                      <>
                        <Icon name="warn" size={14} />
                        {t(/timed out|request failed|read failed/.test(s.error ?? '') ? 'code.ext_unreachable' : 'extx.noList')}
                      </>
                    )}
                  </span>
                </span>
                {!bare && (
                <button
                  type="button"
                  className="ext-icon-btn is-calm"
                  aria-label={`${t('extx.share')}: ${l}`}
                  title={t('extx.share')}
                  aria-expanded={shared === l}
                  onClick={() => setShared(shared === l ? null : l)}
                >
                  <Icon name="phone" size={17} />
                </button>
                )}
                <button
                  type="button"
                  className="ext-icon-btn"
                  aria-label={t('ext.removeLink', { link: l })}
                  title={t('ext.remove')}
                  disabled={save.isPending}
                  onClick={() => save.mutate(list.filter((x) => x !== l))}
                >
                  <Icon name="trash" size={17} />
                </button>
                {shared === l && <ShareCode link={l} />}
              </li>
            )
          })}
        </ul>
      )}
      {form && (
        <form className="ext-add" onSubmit={add}>
          <div className="ext-add-row">
            <input
              id="ext-link"
              className="input ext-input"
              type="url"
              inputMode="url"
              value={draft}
              onChange={(e) => {
                setDraft(e.target.value)
                setProblem(null)
              }}
              placeholder="https://github.com/user/repo"
              aria-label={t('ext.linkLabel')}
              autoComplete="off"
              spellCheck={false}
              aria-invalid={!!problem}
              aria-describedby={problem ? 'ext-link-err' : undefined}
            />
            <button type="submit" className="btn btn-primary ext-add-btn" disabled={!draft.trim() || save.isPending}>
              <Icon name="plus" size={16} />
              {t('ext.add')}
            </button>
          </div>
          {draft && draft === caught ? (
            <p className="ext-caught" role="status">
              <Icon name="check" size={15} stroke={2.4} />
              {t('setup.fromClip')}
            </p>
          ) : (
            watching && !draft && <Waiting>{t('setup.watchLink')}</Waiting>
          )}
          {(problem || save.isError) && (
            <p className="field-error" id="ext-link-err" role="alert">
              {problem ?? errorText(save.error)}
            </p>
          )}
        </form>
      )}
      {!form && !loading && (
        <button type="button" className="link-btn ext-more" onClick={() => setMore(true)}>
          <Icon name="plus" size={15} />
          {t('setup.addLink')}
        </button>
      )}
    </section>
  )
}

/** The link as a QR code; the Flimmer app that scans it asks before it adds the link. */
function ShareCode({ link }: { link: string }) {
  const { t } = useI18n()
  const code = useMutation({ mutationFn: extApi.share })
  const { mutate } = code
  useEffect(() => mutate(link), [link, mutate])
  return (
    <div className="ext-share" aria-live="polite">
      {code.data?.qr ? (
        <>
          <img src={`data:image/svg+xml;utf8,${encodeURIComponent(code.data.qr)}`} alt={t('extx.share')} width={168} height={168} />
          <p className="field-hint">{t('extx.shareHint')}</p>
        </>
      ) : code.isError ? (
        <p className="field-error">{errorText(code.error)}</p>
      ) : (
        <span className="bars" aria-hidden="true" />
      )}
    </div>
  )
}

function UpdateAll({ ids }: { ids: string[] }) {
  const { t } = useI18n()
  const all = useUpdateAll()
  return (
    <button type="button" className="btn btn-glass btn-s ext-updall" disabled={all.isPending} onClick={() => all.mutate(ids)}>
      {all.isPending ? <span className="bars" aria-hidden="true" /> : <Icon name="refresh" size={15} />}
      {t('ext.updateAll')}
    </button>
  )
}

/** One extension: a tap on its text opens what it is and does; `children` are its buttons. */
function ExtRow({ x, version, offered, off, note, error, children }: {
  x: { id: string; name: string; author: string; lang: string; description: string }
  version: string
  /** The details of the marketplace's version instead of the installed one. */
  offered: boolean
  off?: boolean
  note?: ReactNode
  error?: unknown
  children: ReactNode
}) {
  const { t } = useI18n()
  const [open, setOpen] = useState(false)
  const id = useId()
  const ask = useHostAsks()[x.id]
  return (
    <li className={`ext-row${off ? ' is-off' : ''}`}>
      <div className="ext-main-row">
        <button type="button" className="ext-open" aria-expanded={open} aria-controls={id} onClick={() => setOpen(!open)}>
          <span className="ext-text">
            <span className="ext-name">
              {x.name}
              {x.lang && x.lang !== 'multi' && <span className="ext-lang">{x.lang.toUpperCase()}</span>}
              <Icon name="down" size={15} />
            </span>
            {x.description && <span className="ext-desc">{x.description}</span>}
          </span>
        </button>
        <div className="ext-actions">{children}</div>
      </div>
      {note}
      {ask && <AskHosts id={x.id} version={ask.version} hosts={ask.newHosts} />}
      {!!error && (
        <p className="field-error" role="alert">
          {errorText(error)}
        </p>
      )}
      <div id={id} hidden={!open}>
        {open && <Details id={x.id} offered={offered} about={[version, x.author && t('ext.by', { author: x.author })].filter(Boolean).join(', ')} />}
      </div>
    </li>
  )
}

/** The update names websites the installed version does not: it waits for a yes. */
function AskHosts({ id, version, hosts }: { id: string; version: string; hosts: string[] }) {
  const { t } = useI18n()
  const action = useExtAction()
  const drop = useDropAsk()
  return (
    <div className="ext-asks" role="group" aria-label={t('extx.asks', { v: version })}>
      <p>{t('extx.asks', { v: version })}</p>
      <Hosts list={hosts} />
      <div className="ext-actions">
        <button type="button" className="btn btn-glass btn-s" onClick={() => drop(id)}>
          {t('ext.cancel')}
        </button>
        <button type="button" className="btn btn-primary btn-s" disabled={action.isPending} onClick={() => action.mutate({ do: 'update', id, hosts })}>
          {t('extx.agree')}
        </button>
      </div>
      {action.isError && <p className="field-error">{errorText(action.error)}</p>}
    </div>
  )
}

function Hosts({ list }: { list: string[] }) {
  return (
    <ul className="ext-hosts">
      {list.map((h) => (
        <li key={h}>{h}</li>
      ))}
    </ul>
  )
}

function Details({ id, offered, about }: { id: string; offered: boolean; about: string }) {
  const { t } = useI18n()
  const q = useExtDetails(id, offered, true)
  if (q.isPending)
    return (
      <p className="scan-waiting ext-wait" role="status">
        <span className="bars" aria-hidden="true" />
      </p>
    )
  if (q.isError) return <p className="field-error">{errorText(q.error)}</p>
  const d = q.data
  return (
    <dl className="ext-details">
      <div>
        <dt>{t('setup.about')}</dt>
        <dd>{about}</dd>
      </div>
      {d.changes && (
        <div>
          <dt>{t('extx.changes', { v: d.version })}</dt>
          <dd className="ext-changes">{d.changes}</dd>
        </div>
      )}
      <div>
        <dt>{t('extx.hosts')}</dt>
        <dd>{d.hosts.length ? <Hosts list={d.hosts} /> : t('extx.noHosts')}</dd>
      </div>
      {d.source && (
        <div>
          <dt>{t('ext.tabMarket')}</dt>
          <dd className="ext-src">{d.source.replace(/^https?:\/\//, '')}</dd>
        </div>
      )}
      {d.checked != null && (
        <div>
          <dt>{t('extx.sum')}</dt>
          <dd>{t(d.checked ? 'extx.checked' : 'extx.unchecked')}</dd>
        </div>
      )}
    </dl>
  )
}

function Busy({ on, icon }: { on: boolean; icon: 'refresh' | 'plus' }) {
  return on ? <span className="bars" aria-hidden="true" /> : <Icon name={icon} size={15} />
}

/** An offer with its own install or update, so several can run side by side. */
function OfferRow({ o }: { o: Offer }) {
  const { t } = useI18n()
  const action = useExtAction()
  const busy = action.isPending
  return (
    <ExtRow x={o} version={o.version} offered error={action.error}>
      {o.updateAvailable ? (
        <button type="button" className="btn btn-glass btn-s" disabled={busy} aria-label={`${t('ext.update')}: ${o.name}`} onClick={() => action.mutate({ do: 'update', id: o.id })}>
          <Busy on={busy} icon="refresh" />
          {t('ext.update')}
        </button>
      ) : o.installed ? (
        <span className="ext-done">
          <Icon name="check" size={15} />
          {t('ext.installed')}
        </span>
      ) : (
        <button type="button" className="btn btn-glass btn-s" disabled={busy} aria-label={`${t('ext.install')}: ${o.name}`} onClick={() => action.mutate({ do: 'install', id: o.id })}>
          <Busy on={busy} icon="plus" />
          {t('ext.install')}
        </button>
      )}
    </ExtRow>
  )
}

export function MarketTab({ offers, loading, old, error, lastCheck }: { offers?: Offer[]; loading: boolean; old: boolean; error: unknown; lastCheck: number | null }) {
  const { t } = useI18n()
  const [q, setQ] = useState('')
  const [kind, setKind] = useState<KindFilter>('all')
  const shown = useMemo(() => {
    const words = q.toLocaleLowerCase().split(/\s+/).filter(Boolean)
    return (offers ?? []).filter(
      (o) => (kind === 'all' || o.type === kind) && words.every((w) => `${o.name} ${o.author} ${o.description} ${o.lang}`.toLocaleLowerCase().includes(w)),
    )
  }, [offers, q, kind])
  const kinds = new Set((offers ?? []).map((o) => o.type)).size
  if (loading)
    return (
      <p className="scan-waiting ext-wait" role="status">
        <span className="bars" aria-hidden="true" />
        {t('ext.loading')}
      </p>
    )
  if (error) return <p className="field-error">{errorText(error)}</p>
  return (
    <>
      {old && (
        <p className="scan-waiting ext-wait" role="status">
          <span className="bars" aria-hidden="true" />
          {t('extx.old')}
        </p>
      )}
      {((offers ?? []).length > 6 || kinds > 1) && <div className="ext-tools">
        {(offers ?? []).length > 6 && <span className="ext-search">
          <Icon name="search" size={17} />
          <input type="search" value={q} onChange={(e) => setQ(e.target.value)} placeholder={t('ext.search')} aria-label={t('ext.search')} autoComplete="off" spellCheck={false} />
        </span>}
        {kinds > 1 && <Segmented<KindFilter>
          label={t('ext.kind')}
          value={kind}
          onChange={setKind}
          options={[
            { id: 'all', label: t('ext.all') },
            { id: 'stream-provider', label: t('ext.stream') },
            { id: 'torrent-provider', label: t('ext.torrent') },
          ]}
        />}
      </div>}
      {(offers ?? []).length === 0 ? (
        <p className="ext-none">{t('ext.marketEmpty')}</p>
      ) : shown.length === 0 ? (
        <p className="ext-none">{t('ext.noMatch', { q })}</p>
      ) : (
        KINDS.map((k) => {
          const group = shown.filter((o) => o.type === k)
          if (!group.length) return null
          return (
            <div key={k} className="ext-group">
              <h4 className="ext-group-title">
                <Icon name={k === 'stream-provider' ? 'globe' : 'download'} size={16} />
                {t(k === 'stream-provider' ? 'ext.stream' : 'ext.torrent')}
                <span className="ext-group-n">{group.length}</span>
              </h4>
              {k === 'torrent-provider' && <p className="field-hint">{t('setup.torrentHint')}</p>}
              <ul className="ext-list">
                {group.map((o) => (
                  <OfferRow key={o.id} o={o} />
                ))}
              </ul>
            </div>
          )
        })
      )}
      {lastCheck && <p className="field-hint ext-check">{t('ext.lastCheck', { when: new Date(lastCheck).toLocaleString(locale(), { dateStyle: 'medium', timeStyle: 'short' }) })}</p>}
    </>
  )
}

/** A synced extension's state on this device: waiting for its version in a marketplace, or a retried error. */
function PendingNote({ p }: { p?: Pending }) {
  const { t } = useI18n()
  if (!p) return null
  const bad = p.status === 'error'
  return (
    <span className={`ext-pending${bad ? ' is-bad' : ''}`} title={p.reason}>
      <Icon name={bad ? 'warn' : 'clock'} size={14} />
      {t(bad ? 'ext.pendingError' : 'ext.pendingWaiting', { v: p.version })}
    </span>
  )
}

function InstalledTab({
  list,
  loading,
  error,
  updates,
  pending,
  offers,
}: {
  list?: Installed[]
  loading: boolean
  error: unknown
  updates: boolean
  pending: Record<string, Pending>
  offers?: Offer[]
}) {
  const { t } = useI18n()
  const undo = useExtAction()
  const [removed, setRemoved] = useState<{ id: string; name: string } | null>(null)
  if (loading) return <p className="scan-waiting ext-wait" role="status"><span className="bars" aria-hidden="true" /></p>
  if (error) return <p className="field-error">{errorText(error)}</p>
  const items = list ?? []
  // synced from another device but not here at all yet: a row of its own, without actions
  const missing = updates ? [] : Object.entries(pending).filter(([id]) => !items.some((x) => x.id === id))
  return (
    <>
      <div role="status">
        {removed && !items.some((x) => x.id === removed.id) && (
          <div className="ext-undo">
            <span>{t('extx.removed', { name: removed.name })}</span>
            <button type="button" className="btn btn-glass btn-s" disabled={undo.isPending} onClick={() => undo.mutate({ do: 'restore', id: removed.id }, { onSuccess: () => setRemoved(null) })}>
              {t('extx.undo')}
            </button>
            {undo.isError && <p className="field-error">{errorText(undo.error)}</p>}
          </div>
        )}
      </div>
      {!items.length && !missing.length && <p className="ext-none">{t(updates ? 'ext.noUpdates' : 'ext.noneInstalled')}</p>}
      <ul className="ext-list">
        {items.map((x) => (
          <InstalledRow key={x.id} x={x} pending={pending[x.id]} onRemoved={() => setRemoved(x)} />
        ))}
        {missing.map(([id, p]) => {
          const o = offers?.find((x) => x.id === id)
          return (
            <li key={id} className="ext-row is-off">
              <div className="ext-text">
                <span className="ext-name">{o?.name ?? id}</span>
                <span className="ext-meta">{t('ext.version', { v: p.version })}</span>
              </div>
              <PendingNote p={p} />
            </li>
          )
        })}
      </ul>
    </>
  )
}

function InstalledRow({ x, pending, onRemoved }: { x: Installed; pending?: Pending; onRemoved: () => void }) {
  const { t } = useI18n()
  const action = useExtAction()
  const busy = action.isPending
  return (
    <ExtRow x={x} version={x.version} offered={x.updateAvailable} off={!x.enabled} note={<PendingNote p={pending} />} error={action.error}>
      {x.local && (
        <span className="tag ext-local" title={t('ext.localHint')}>
          {t('ext.local')}
        </span>
      )}
      <span className="tag ext-kind">{t(x.type === 'stream-provider' ? 'ext.stream' : 'ext.torrent')}</span>
      {x.updateAvailable && (
        <button type="button" className="btn btn-glass btn-s" disabled={busy} onClick={() => action.mutate({ do: 'update', id: x.id })}>
          <Busy on={busy && action.variables?.do === 'update'} icon="refresh" />
          {x.latestVersion ? t('ext.updateTo', { v: x.latestVersion }) : t('ext.update')}
        </button>
      )}
      <button type="button" role="switch" className="switch" aria-checked={x.enabled} aria-label={x.name} disabled={busy} onClick={() => action.mutate({ do: 'enable', id: x.id, on: !x.enabled })}>
        <span className="switch-knob" aria-hidden="true" />
      </button>
      <button
        type="button"
        className="ext-icon-btn"
        aria-label={`${t('ext.delete')}: ${x.name}`}
        title={t('ext.delete')}
        disabled={busy}
        onClick={() => {
          onRemoved()
          action.mutate({ do: 'remove', id: x.id })
        }}
      >
        <Icon name="trash" size={17} />
      </button>
    </ExtRow>
  )
}
