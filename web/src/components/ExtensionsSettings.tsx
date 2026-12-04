import { lazy, Suspense, useMemo, useState, type FormEvent } from 'react'
import { useSearchParams } from 'react-router'
import { Segmented } from './Controls'
import Icon from './Icon'
import { useI18n } from '../i18n'
import { ApiError } from '../lib/api'
import { useSession } from '../lib/session'
import {
  useExtAction,
  useExtLinks,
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

const errText = (e: unknown) => (e instanceof ApiError || e instanceof Error ? e.message : String(e))

/** "github.com/user/repo" without a scheme still counts; anything that is no http(s) address does not. */
function cleanLink(raw: string): string | null {
  const v = raw.trim()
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

  return (
    <div className="prefs-sec ext" id="sec-erweiterungen">
      {device && (
        <p className="ext-sync">
          <Icon name="refresh" size={15} />
          {t('ext.syncNote')}
        </p>
      )}
      <LinkManager links={links.data} loading={links.isPending} failed={links.isError} sources={market.data?.sources} />
      <section className="set-card pref-card pref-group ext-main" aria-label={t('pref.extensions')}>
        <div className="ext-bar">
          <Segmented<Tab>
            label={t('pref.extensions')}
            value={tab}
            onChange={setTab}
            options={[
              { id: 'market', label: t('ext.tabMarket') },
              { id: 'installed', label: t('ext.tabInstalled'), count: installed.data?.length ?? 0 },
              { id: 'updates', label: t('ext.tabUpdates'), count: updates.length || undefined },
              ...(device ? [] : [{ id: 'builder' as const, label: t('ext.tabBuilder') }]),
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
            <MarketTab offers={market.data?.extensions} loading={market.isPending} error={market.error} lastCheck={market.data?.lastCheck ?? null} />
          ) : (
            !links.isPending && <NoLinks />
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
    </div>
  )
}

function NoLinks() {
  const { t } = useI18n()
  return (
    <div className="ext-empty">
      <span className="ext-empty-ico" aria-hidden="true">
        <Icon name="layers" size={24} />
      </span>
      <div>
        <h3 className="ext-empty-title">{t('ext.emptyTitle')}</h3>
        <p className="ext-empty-text">{t('ext.emptyText')}</p>
      </div>
    </div>
  )
}

function LinkManager({ links, loading, failed, sources }: { links?: string[]; loading: boolean; failed: boolean; sources?: { link: string; ok: boolean; error?: string | null; count: number }[] }) {
  const { t } = useI18n()
  const save = useSetLinks()
  const [draft, setDraft] = useState('')
  const [problem, setProblem] = useState<string | null>(null)
  const list = links ?? []
  const add = (e: FormEvent) => {
    e.preventDefault()
    const link = cleanLink(draft)
    if (!link) return setProblem(t('ext.linkBad'))
    if (list.some((l) => l.replace(/\/$/, '').toLowerCase() === link.toLowerCase())) return setProblem(t('ext.linkDup'))
    setProblem(null)
    save.mutate([...list, link], { onSuccess: () => setDraft('') })
  }
  return (
    <section className="set-card pref-card pref-group ext-links" aria-labelledby="ext-links-title">
      <h3 className="pref-group-title" id="ext-links-title">
        {t('ext.links')}
      </h3>
      <p className="field-hint ext-lead">{t('ext.linksHint')}</p>
      <form className="ext-add" onSubmit={add}>
        <label className="ext-add-label" htmlFor="ext-link">
          {t('ext.linkLabel')}
        </label>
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
        {(problem || save.isError) && (
          <p className="field-error" id="ext-link-err" role="alert">
            {problem ?? t('ext.failed', { error: errText(save.error) })}
          </p>
        )}
      </form>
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
                        {t('ext.linkFailed', { error: s.error ?? '' })}
                      </>
                    )}
                  </span>
                </span>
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
              </li>
            )
          })}
        </ul>
      )}
    </section>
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

/** Name, author, version, language: the row's text, the same in both tabs. */
function ExtText({ x, version }: { x: { name: string; author: string; lang: string; description: string; type: ExtKind }; version: string }) {
  const { t } = useI18n()
  return (
    <div className="ext-text">
      <span className="ext-name">{x.name}</span>
      <span className="ext-meta">
        {[x.author && t('ext.by', { author: x.author }), t('ext.version', { v: version }), x.lang && x.lang.toUpperCase()].filter(Boolean).join(' · ')}
      </span>
      {x.description && <span className="ext-desc">{x.description}</span>}
    </div>
  )
}

function MarketTab({ offers, loading, error, lastCheck }: { offers?: Offer[]; loading: boolean; error: unknown; lastCheck: number | null }) {
  const { t } = useI18n()
  const action = useExtAction()
  const [q, setQ] = useState('')
  const [kind, setKind] = useState<KindFilter>('all')
  const shown = useMemo(() => {
    const words = q.toLocaleLowerCase().split(/\s+/).filter(Boolean)
    return (offers ?? []).filter(
      (o) => (kind === 'all' || o.type === kind) && words.every((w) => `${o.name} ${o.author} ${o.description} ${o.lang}`.toLocaleLowerCase().includes(w)),
    )
  }, [offers, q, kind])
  if (loading)
    return (
      <p className="scan-waiting ext-wait" role="status">
        <span className="bars" aria-hidden="true" />
        {t('ext.loading')}
      </p>
    )
  if (error) return <p className="field-error">{t('ext.failed', { error: errText(error) })}</p>
  const busy = action.isPending ? action.variables?.id : undefined
  return (
    <>
      <div className="ext-tools">
        <span className="ext-search">
          <Icon name="search" size={17} />
          <input type="search" value={q} onChange={(e) => setQ(e.target.value)} placeholder={t('ext.search')} aria-label={t('ext.search')} autoComplete="off" spellCheck={false} />
        </span>
        <Segmented<KindFilter>
          label={t('ext.kind')}
          value={kind}
          onChange={setKind}
          options={[
            { id: 'all', label: t('ext.all') },
            { id: 'stream-provider', label: t('ext.stream') },
            { id: 'torrent-provider', label: t('ext.torrent') },
          ]}
        />
      </div>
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
              <ul className="ext-list">
                {group.map((o) => (
                  <li key={o.id} className="ext-row">
                    <ExtText x={o} version={o.version} />
                    <div className="ext-actions">
                      {o.updateAvailable ? (
                        <button type="button" className="btn btn-glass btn-s" disabled={!!busy} onClick={() => action.mutate({ do: 'update', id: o.id })}>
                          {busy === o.id ? <span className="bars" aria-hidden="true" /> : <Icon name="refresh" size={15} />}
                          {t('ext.update')}
                        </button>
                      ) : o.installed ? (
                        <span className="ext-done">
                          <Icon name="check" size={15} />
                          {t('ext.installed')}
                        </span>
                      ) : (
                        <button type="button" className="btn btn-primary btn-s" disabled={!!busy} onClick={() => action.mutate({ do: 'install', id: o.id })}>
                          {busy === o.id ? <span className="bars" aria-hidden="true" /> : <Icon name="plus" size={15} />}
                          {t('ext.install')}
                        </button>
                      )}
                    </div>
                  </li>
                ))}
              </ul>
            </div>
          )
        })
      )}
      {action.isError && (
        <p className="field-error" role="alert">
          {t('ext.failed', { error: errText(action.error) })}
        </p>
      )}
      {lastCheck && <p className="field-hint ext-check">{t('ext.lastCheck', { when: new Date(lastCheck * 1000).toLocaleString(locale(), { dateStyle: 'medium', timeStyle: 'short' }) })}</p>}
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
  const action = useExtAction()
  const [ask, setAsk] = useState<string | null>(null)
  if (loading) return <p className="scan-waiting ext-wait" role="status"><span className="bars" aria-hidden="true" /></p>
  if (error) return <p className="field-error">{t('ext.failed', { error: errText(error) })}</p>
  const items = list ?? []
  // synced from another device but not here at all yet: a row of its own, without actions
  const missing = updates ? [] : Object.entries(pending).filter(([id]) => !items.some((x) => x.id === id))
  if (!items.length && !missing.length) return <p className="ext-none">{t(updates ? 'ext.noUpdates' : 'ext.noneInstalled')}</p>
  const busy = action.isPending ? action.variables?.id : undefined
  return (
    <>
      <ul className="ext-list">
        {items.map((x) => (
          <li key={x.id} className={`ext-row${x.enabled ? '' : ' is-off'}`}>
            <div className="ext-col">
              <ExtText x={x} version={x.version} />
              <PendingNote p={pending[x.id]} />
            </div>
            {ask === x.id ? (
              <div className="ext-actions ext-ask" role="group" aria-label={t('ext.deleteAsk', { name: x.name })}>
                <span className="ext-ask-text">{t('ext.deleteAsk', { name: x.name })}</span>
                <button type="button" className="btn btn-glass btn-s" onClick={() => setAsk(null)}>
                  {t('ext.cancel')}
                </button>
                <button
                  type="button"
                  className="btn btn-s ext-danger"
                  disabled={!!busy}
                  onClick={() => action.mutate({ do: 'remove', id: x.id }, { onSettled: () => setAsk(null) })}
                >
                  <Icon name="trash" size={15} />
                  {t('ext.deleteYes')}
                </button>
              </div>
            ) : (
              <div className="ext-actions">
                {x.local && (
                  <span className="tag ext-local" title={t('ext.localHint')}>
                    {t('ext.local')}
                  </span>
                )}
                <span className="tag ext-kind">{t(x.type === 'stream-provider' ? 'ext.stream' : 'ext.torrent')}</span>
                {x.updateAvailable && (
                  <button type="button" className="btn btn-glass btn-s" disabled={!!busy} onClick={() => action.mutate({ do: 'update', id: x.id })}>
                    {busy === x.id ? <span className="bars" aria-hidden="true" /> : <Icon name="refresh" size={15} />}
                    {x.latestVersion ? t('ext.updateTo', { v: x.latestVersion }) : t('ext.update')}
                  </button>
                )}
                <button
                  type="button"
                  role="switch"
                  className="switch"
                  aria-checked={x.enabled}
                  aria-label={x.name}
                  disabled={busy === x.id}
                  onClick={() => action.mutate({ do: 'enable', id: x.id, on: !x.enabled })}
                >
                  <span className="switch-knob" aria-hidden="true" />
                </button>
                <button type="button" className="ext-icon-btn" aria-label={`${t('ext.delete')}: ${x.name}`} title={t('ext.delete')} onClick={() => setAsk(x.id)}>
                  <Icon name="trash" size={17} />
                </button>
              </div>
            )}
          </li>
        ))}
        {missing.map(([id, p]) => {
          const o = offers?.find((x) => x.id === id)
          return (
            <li key={id} className="ext-row is-off">
              <div className="ext-col">
                {o ? (
                  <ExtText x={o} version={p.version} />
                ) : (
                  <div className="ext-text">
                    <span className="ext-name">{id}</span>
                    <span className="ext-meta">{t('ext.version', { v: p.version })}</span>
                  </div>
                )}
                <PendingNote p={p} />
              </div>
            </li>
          )
        })}
      </ul>
      {action.isError && (
        <p className="field-error" role="alert">
          {t('ext.failed', { error: errText(action.error) })}
        </p>
      )}
    </>
  )
}
