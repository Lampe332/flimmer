import { lazy, Suspense, useEffect, useMemo, useState, type FormEvent } from 'react'
import { useMutation, type UseMutationResult } from '@tanstack/react-query'
import { Segmented } from './Controls'
import Icon from './Icon'
import { OpenPage } from './SetupParts'
import { useI18n } from '../i18n'
import { ApiError } from '../lib/api'
import { errorText as errText } from '../lib/errors'
import type { Key } from '../i18n'
import { TORRENT_TEMPLATES, type TemplateId } from '../lib/extTemplates'
import { extApi, useInstallLocal, type BuilderManifest, type ExtKind, type ManifestProblem, type RunRequest, type RunResult, type TestLink } from '../lib/extensions'
import { locale } from '../lib/format'

/** CodeMirror is its own chunk: fetched the first time a builder editor is shown. */
const CodeEditor = lazy(() => import('./CodeEditor'))


const STREAM_JSON = `{
  "id": "my-stream",
  "name": "My Stream",
  "version": "1.0.0",
  "type": "stream-provider",
  "author": "you",
  "description": "Opens example.com for movies and shows",
  "lang": "en",
  "data": {
    "no_ads": true,
    "movie": "https://example.com/embed/movie/{tmdb}",
    "tv": "https://example.com/embed/tv/{tmdb}/{s}/{e}"
  }
}
`

interface Meta {
  id: string
  name: string
  version: string
  author: string
  lang: string
  description: string
}
interface Draft {
  meta: Meta
  code: string
  text: string
}

const META0: Meta = { id: 'my-torrent', name: 'My Torrent', version: '1.0.0', author: 'you', lang: 'en', description: 'Searches example.com for torrents' }
const fresh = (k: ExtKind, tpl: TemplateId = 'html'): Draft =>
  k === 'torrent-provider' ? { meta: { ...META0, description: TORRENT_TEMPLATES[tpl].description }, code: TORRENT_TEMPLATES[tpl].code, text: '' } : { meta: META0, code: '', text: STREAM_JSON }
const FIELD = { id: 'bld.fId', name: 'bld.fName', version: 'bld.fVersion', author: 'bld.fAuthor', lang: 'bld.fLang', description: 'bld.fDesc' } as const
const KIND_KEY = 'flimmer.builder.kind'
const draftKey = (k: ExtKind) => `flimmer.builder.${k}`

function loadDraft(k: ExtKind): Draft {
  const base = fresh(k)
  try {
    const raw = localStorage.getItem(draftKey(k))
    if (!raw) return base
    const d = JSON.parse(raw) as Partial<Draft>
    return { meta: { ...base.meta, ...d.meta }, code: typeof d.code === 'string' ? d.code : base.code, text: typeof d.text === 'string' ? d.text : base.text }
  } catch {
    return base
  }
}

/** What a script error most likely means, in the reader's words. */
function hintFor(msg: string): Key | null {
  if (/timed out|interrupted/i.test(msg)) return 'bldx.hintTime'
  if (/request failed|only http/i.test(msg)) return 'bldx.hintNet'
  // QuickJS words a page parsed as JSON and a typo in the code alike, except for the "<" the page starts with.
  if (/JSON|unexpected token: '<'/i.test(msg)) return 'bldx.hintJson'
  if (/SyntaxError|unexpected token|expecting/i.test(msg)) return 'bldx.hintSyntax'
  if (/Provider/.test(msg)) return 'bldx.hintClass'
  if (/list|array/i.test(msg)) return 'bldx.hintArray'
  if (/undefined|null|not a function|not an object/i.test(msg)) return 'bldx.hintMissing'
  return null
}

/** The line of a JSON.parse error: newer engines name it, older ones give the character position. */
function jsonLine(text: string, msg: string): number | null {
  const line = /line (\d+)/i.exec(msg)
  if (line) return Number(line[1])
  const pos = /position (\d+)/i.exec(msg)
  return pos ? text.slice(0, Number(pos[1])).split('\n').length : null
}

function fmtSize(b: number) {
  if (!b || b <= 0) return '–'
  const u = ['B', 'KB', 'MB', 'GB', 'TB']
  const i = Math.min(u.length - 1, Math.floor(Math.log(b) / Math.log(1024)))
  return `${(b / 1024 ** i).toLocaleString(locale(), { maximumFractionDigits: i >= 3 ? 2 : 1 })} ${u[i]}`
}

/** Settings > Extensions > Builder: write a manifest, test it, check it, install it here or export it. */
export default function ExtensionBuilder({ onShowInstalled }: { onShowInstalled: () => void }) {
  const { t } = useI18n()
  const [kind, setKind] = useState<ExtKind>(() => (localStorage.getItem(KIND_KEY) === 'stream-provider' ? 'stream-provider' : 'torrent-provider'))
  useEffect(() => {
    try {
      localStorage.setItem(KIND_KEY, kind)
    } catch {
      /* private mode: the choice just isn't remembered */
    }
  }, [kind])
  return (
    <div className="bld">
      <BuilderPane key={kind} kind={kind} setKind={setKind} onShowInstalled={onShowInstalled} />
      <p className="field-hint bld-submit">
        {t('bld.submit')}{' '}
        <OpenPage page="flimmer_extensions" label="github.com/Lampe332/flimmer-extensions" quiet />
      </p>
    </div>
  )
}

type Built = { manifest: BuilderManifest } | { jsonError: string; line: number | null }

function BuilderPane({ kind, setKind, onShowInstalled }: { kind: ExtKind; setKind: (k: ExtKind) => void; onShowInstalled: () => void }) {
  const { t } = useI18n()
  const torrent = kind === 'torrent-provider'
  const [draft, setDraft] = useState<Draft>(() => loadDraft(kind))
  const [ask, setAsk] = useState(false)
  const [tpl, setTpl] = useState<TemplateId>('html')
  const [jsonShown, setJsonShown] = useState(false)
  const validate = useMutation({ mutationFn: extApi.validate })
  const run = useMutation({ mutationFn: extApi.run })
  const install = useInstallLocal()
  const exported = useMutation({ mutationFn: extApi.exportFile })
  const [invalid, setInvalid] = useState<ManifestProblem[] | null>(null)

  useEffect(() => {
    try {
      localStorage.setItem(draftKey(kind), JSON.stringify(draft))
    } catch {
      /* storage full or blocked: the draft lives until the page closes */
    }
  }, [kind, draft])

  const built = useMemo((): Built => {
    if (torrent) {
      const m = draft.meta
      const opt = (v: string) => (v.trim() ? v.trim() : undefined)
      return {
        manifest: {
          id: m.id.trim(),
          name: m.name.trim(),
          version: m.version.trim(),
          type: kind,
          author: opt(m.author),
          description: opt(m.description),
          lang: opt(m.lang),
          payload: draft.code,
        },
      }
    }
    try {
      return { manifest: JSON.parse(draft.text) as BuilderManifest }
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e)
      return { jsonError: msg, line: jsonLine(draft.text, msg) }
    }
  }, [torrent, kind, draft])

  /** Every edit makes the last check and install answer stale. */
  const edit = (next: (d: Draft) => Draft) => {
    setDraft(next)
    setJsonShown(false)
    setInvalid(null)
    validate.reset()
    install.reset()
  }

  const need = (): BuilderManifest | null => {
    if ('jsonError' in built) {
      setJsonShown(true)
      return null
    }
    return built.manifest
  }

  const doInstall = () => {
    const m = need()
    if (!m) return
    setInvalid(null)
    install.mutate(m, {
      onError: (e) => {
        if (e instanceof ApiError && e.status === 400) extApi.validate(m).then((r) => setInvalid(r.problems), () => setInvalid([]))
      },
    })
  }

  const doExport = () => {
    const m = need()
    if (!m) return
    exported.mutate(m)
  }

  const errorLine = torrent ? (run.data?.error?.line ?? null) : jsonShown && 'jsonError' in built ? built.line : null
  const changed = JSON.stringify(draft) !== JSON.stringify(fresh(kind, tpl))
  /** Nothing of one's own in the draft: another template may replace it without asking. */
  const own = !(Object.keys(TORRENT_TEMPLATES) as TemplateId[]).some((x) => JSON.stringify(fresh(kind, x)) === JSON.stringify(draft))
  const setMeta = (k: keyof Meta, v: string) => edit((d) => ({ ...d, meta: { ...d.meta, [k]: v } }))
  const installErr = install.error
  const taken = installErr instanceof ApiError && installErr.status === 409

  return (
    <>
      <div className="bld-head">
        <Segmented<ExtKind>
          label={t('bld.kind')}
          value={kind}
          onChange={setKind}
          options={[
            { id: 'torrent-provider', label: t('ext.torrent') },
            { id: 'stream-provider', label: t('ext.stream') },
          ]}
        />
        {ask ? (
          <div className="bld-ask" role="group" aria-label={t('bld.templateAsk')}>
            <span className="ext-ask-text">{t('bld.templateAsk')}</span>
            <button type="button" className="btn btn-glass btn-s" onClick={() => setAsk(false)}>
              {t('ext.cancel')}
            </button>
            <button
              type="button"
              className="btn btn-s ext-danger"
              onClick={() => {
                setAsk(false)
                edit(() => fresh(kind, tpl))
                run.reset()
              }}
            >
              {t('bld.template')}
            </button>
          </div>
        ) : (
          <div className="bld-tpl">
          {torrent && (
            <span className="select">
              <select value={tpl} onChange={(e) => setTpl(e.target.value as TemplateId)} aria-label={t('bldx.template')}>
                <option value="html">{t('bldx.tplHtml')}</option>
                <option value="json">{t('bldx.tplJson')}</option>
                <option value="rss">{t('bldx.tplRss')}</option>
                <option value="empty">{t('bldx.tplEmpty')}</option>
              </select>
            </span>
          )}
          <button
            type="button"
            className="btn btn-glass btn-s"
            disabled={!changed}
            onClick={() => {
              if (own) setAsk(true)
              else edit(() => fresh(kind, tpl))
            }}
          >
            <Icon name="refresh" size={15} />
            {t('bld.template')}
          </button>
          </div>
        )}
      </div>

      <div className="bld-grid">
        <div className="bld-col">
          {torrent && (
            <fieldset className="bld-meta">
              <legend className="bld-label">{t('bld.details')}</legend>
              {(['id', 'name', 'version', 'author', 'lang', 'description'] as const).map((k) => (
                <label key={k} className={`bld-field bld-f-${k}`}>
                  <span className="bld-field-name">{t(FIELD[k])}</span>
                  <input
                    className="input ext-input"
                    value={draft.meta[k]}
                    onChange={(e) => setMeta(k, e.target.value)}
                    autoComplete="off"
                    spellCheck={false}
                    title={k === 'id' ? t('bld.idHint') : undefined}
                  />
                </label>
              ))}
            </fieldset>
          )}
          <div className="bld-label" id="bld-ed-label">
            {torrent ? t('bld.code') : t('bld.manifest')}
            <span className="bld-label-sub">{torrent ? 'payload · JavaScript' : 'manifest.json'}</span>
          </div>
          <div className="bld-editor-wrap" aria-labelledby="bld-ed-label">
            <Suspense
              fallback={
                <p className="scan-waiting bld-ed-wait" role="status">
                  <span className="bars" aria-hidden="true" />
                  {t('bld.editorLoading')}
                </p>
              }
            >
              <CodeEditor
                lang={torrent ? 'js' : 'json'}
                value={torrent ? draft.code : draft.text}
                onChange={(v) => edit((d) => (torrent ? { ...d, code: v } : { ...d, text: v }))}
                errorLine={errorLine}
                label={t('bld.editor')}
              />
            </Suspense>
          </div>
          {jsonShown && 'jsonError' in built && (
            <p className="field-error" role="alert">
              {t('bld.jsonBad', { error: built.jsonError })}
            </p>
          )}

          <div className="bld-actions">
            <button
              type="button"
              className="btn btn-glass btn-s"
              disabled={validate.isPending}
              onClick={() => {
                const m = need()
                if (m) validate.mutate(m)
              }}
            >
              {validate.isPending ? <span className="bars" aria-hidden="true" /> : <Icon name="check" size={15} />}
              {t('bld.check')}
            </button>
            <button type="button" className="btn btn-primary btn-s" disabled={install.isPending} onClick={doInstall}>
              {install.isPending ? <span className="bars" aria-hidden="true" /> : <Icon name="plus" size={15} />}
              {t('bld.install')}
            </button>
            <button type="button" className="btn btn-glass btn-s" disabled={exported.isPending} onClick={doExport}>
              <Icon name="download" size={15} />
              {t('bld.export')}
            </button>
          </div>

          <div aria-live="polite">
            {validate.data &&
              (validate.data.ok ? (
                <p className="bld-ok">
                  <Icon name="check" size={15} />
                  {t('bld.checkOk', { id: validate.data.id ?? '' })}
                </p>
              ) : (
                <Problems list={validate.data.problems} />
              ))}
            {validate.isError && <p className="field-error">{errText(validate.error)}</p>}
            {exported.data && (
              <p className="bld-ok">
                <Icon name="check" size={15} />
                {t('pref.exported', { path: exported.data.path })}
              </p>
            )}
            {exported.isError && <p className="field-error">{errText(exported.error)}</p>}
            {install.data && (
              <div className="bld-ok bld-done">
                <span>
                  <Icon name="check" size={15} />
                  {t('bld.installed', { name: install.data.name, v: install.data.version })}
                </span>
                <button type="button" className="btn btn-glass btn-s" onClick={onShowInstalled}>
                  {t('bld.showInstalled')}
                </button>
              </div>
            )}
            {installErr &&
              (taken ? (
                <p className="field-error" role="alert">
                  {t('bld.taken', { id: typeof built === 'object' && 'manifest' in built ? String(built.manifest.id ?? '') : '' })}
                </p>
              ) : invalid ? (
                <>
                  <p className="field-error" role="alert">
                    {t('bld.invalid')}
                  </p>
                  {invalid.length > 0 ? <Problems list={invalid} /> : <p className="field-error">{errText(installErr)}</p>}
                </>
              ) : installErr instanceof ApiError && installErr.status === 400 ? null : (
                <p className="field-error" role="alert">
                  {errText(installErr)}
                </p>
              ))}
          </div>
        </div>

        <section className="bld-col bld-test" aria-labelledby="bld-test-title">
          <h4 className="bld-label" id="bld-test-title">
            {t('bld.testTitle')}
          </h4>
          {torrent ? (
            <TorrentTest run={run} need={need} />
          ) : (
            <StreamTest run={run} need={need} />
          )}
        </section>
      </div>
    </>
  )
}

type RunMutation = UseMutationResult<RunResult, Error, RunRequest>

function Problems({ list }: { list: ManifestProblem[] }) {
  const { t } = useI18n()
  return (
    <div className="bld-problems" role="alert">
      <p className="bld-problems-title">
        <Icon name="warn" size={15} />
        {t('bld.problems', { n: list.length })}
      </p>
      <ul>
        {list.map((p, i) => (
          <li key={`${p.field}-${i}`}>
            <code>{p.field || 'manifest'}</code>
            <span>{p.reason}</span>
          </li>
        ))}
      </ul>
    </div>
  )
}

function Running() {
  const { t } = useI18n()
  return (
    <p className="scan-waiting bld-wait" role="status">
      <span className="bars" aria-hidden="true" />
      {t('bld.running')}
    </p>
  )
}

function TorrentTest({ run, need }: { run: RunMutation; need: () => BuilderManifest | null }) {
  const { t } = useI18n()
  const [query, setQuery] = useState('')
  const submit = (e: FormEvent) => {
    e.preventDefault()
    const m = need()
    if (m && query.trim()) run.mutate({ manifest: m, query: query.trim() })
  }
  const r = run.data
  return (
    <>
      <form className="bld-run" onSubmit={submit}>
        <label className="bld-field bld-grow">
          <span className="bld-field-name">{t('bld.query')}</span>
          <input className="input ext-input" type="search" value={query} onChange={(e) => setQuery(e.target.value)} placeholder={t('bld.queryPh')} autoComplete="off" spellCheck={false} />
        </label>
        <button type="submit" className="btn btn-primary bld-run-btn" disabled={!query.trim() || run.isPending}>
          {run.isPending ? <span className="bars" aria-hidden="true" /> : <Icon name="play" size={15} />}
          {t('bld.test')}
        </button>
      </form>
      <div className="bld-out" aria-live="polite">
        {run.isPending ? (
          <Running />
        ) : run.isError ? (
          <p className="field-error">{errText(run.error)}</p>
        ) : !r ? (
          <p className="ext-none bld-idle">{t('bld.idle')}</p>
        ) : !r.ok && r.problems?.length ? (
          <Problems list={r.problems} />
        ) : (
          <>
            <p className="bld-stats">
              <span className="bld-stat-main">{t('bld.hits', { n: r.hits?.length ?? 0 })}</span>
              {r.ms != null && <span>{t('bld.ms', { ms: r.ms })}</span>}
              {!!r.skipped && <span>{t('bld.skipped', { n: r.skipped })}</span>}
            </p>
            {!!r.skipped && <p className="field-hint">{t('bldx.hintSkipped')}</p>}
            {r.error && (
              <div className="bld-errcard" role="alert">
                <p className="bld-errcard-title">
                  <Icon name="warn" size={16} />
                  {t('bld.scriptError')}
                  {r.error.line != null && (
                    <span className="bld-errcard-at">{r.error.column != null ? t('bld.atCol', { line: r.error.line, col: r.error.column }) : t('bld.atLine', { line: r.error.line })}</span>
                  )}
                </p>
                {hintFor(r.error.message) && <p className="bld-hint">{t(hintFor(r.error.message)!)}</p>}
                <pre className="bld-errcard-msg">{r.error.message}</pre>
              </div>
            )}
            {r.hits && r.hits.length > 0 ? (
              <div className="bld-table-wrap">
                <table className="bld-table">
                  <thead>
                    <tr>
                      <th scope="col">{t('bld.colName')}</th>
                      <th scope="col" className="num">{t('bld.colSize')}</th>
                      <th scope="col" className="num">{t('bld.colSeeds')}</th>
                      <th scope="col" className="num">{t('bld.colPeers')}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {r.hits.map((h, i) => (
                      <tr key={`${h.infohash}-${i}`}>
                        <td className="bld-hit-name" title={h.infohash}>{h.name}</td>
                        <td className="num">{fmtSize(h.size)}</td>
                        <td className="num">{h.no_seeds ? '–' : h.seeders}</td>
                        <td className="num">{h.leechers}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            ) : (
              !r.error && <p className="ext-none">{t('bld.noHits')}</p>
            )}
            <div className="bld-label bld-console-title">{t('bld.console')}</div>
            <div className="bld-console" role="log">
              {r.logs && r.logs.length > 0 ? (
                r.logs.map((l, i) => (
                  <div key={i} className={`bld-log is-${l.level}`}>
                    <span className="bld-log-lvl">{l.level}</span>
                    <span className="bld-log-text">{l.text}</span>
                  </div>
                ))
              ) : (
                <div className="bld-log is-empty">{t('bld.consoleEmpty')}</div>
              )}
            </div>
          </>
        )}
      </div>
    </>
  )
}

function linkState(l: TestLink, t: ReturnType<typeof useI18n>['t']): { cls: string; text: string } {
  if (l.error) return { cls: 'is-bad', text: t('bld.noLink', { error: l.error }) }
  if (l.checkError) return { cls: 'is-bad', text: t('bld.unreachable', { error: l.checkError }) }
  if (l.status != null) return { cls: l.status < 400 ? 'is-good' : 'is-bad', text: `HTTP ${l.status}` }
  return { cls: 'is-dim', text: t('bld.notChecked') }
}

function StreamTest({ run, need }: { run: RunMutation; need: () => BuilderManifest | null }) {
  const { t } = useI18n()
  const [tmdb, setTmdb] = useState('27205')
  const [type, setType] = useState<'movie' | 'tv'>('movie')
  const [season, setSeason] = useState('1')
  const [episode, setEpisode] = useState('1')
  const [check, setCheck] = useState(false)
  const id = Number(tmdb)
  const okId = Number.isInteger(id) && id > 0
  const submit = (e: FormEvent) => {
    e.preventDefault()
    const m = need()
    if (!m || !okId) return
    const title = type === 'tv' ? { tmdb: id, type, season: Math.max(0, Number(season) || 0), episode: Math.max(1, Number(episode) || 1) } : { tmdb: id, type }
    run.mutate({ manifest: m, title, check })
  }
  const r = run.data
  return (
    <>
      <form className="bld-run bld-run-stream" onSubmit={submit}>
        <label className="bld-field">
          <span className="bld-field-name">{t('bld.tmdb')}</span>
          <input className="input ext-input" inputMode="numeric" value={tmdb} onChange={(e) => setTmdb(e.target.value.replace(/\D/g, ''))} autoComplete="off" aria-invalid={!okId} />
        </label>
        <div className="bld-field">
          <span className="bld-field-name" aria-hidden="true">&nbsp;</span>
          <Segmented<'movie' | 'tv'>
            label={t('ext.kind')}
            value={type}
            onChange={setType}
            options={[
              { id: 'movie', label: t('bld.movie') },
              { id: 'tv', label: t('bld.tv') },
            ]}
          />
        </div>
        {type === 'tv' && (
          <>
            <label className="bld-field bld-small">
              <span className="bld-field-name">{t('bld.season')}</span>
              <input className="input ext-input" inputMode="numeric" value={season} onChange={(e) => setSeason(e.target.value.replace(/\D/g, ''))} autoComplete="off" />
            </label>
            <label className="bld-field bld-small">
              <span className="bld-field-name">{t('bld.episode')}</span>
              <input className="input ext-input" inputMode="numeric" value={episode} onChange={(e) => setEpisode(e.target.value.replace(/\D/g, ''))} autoComplete="off" />
            </label>
          </>
        )}
        <div className="bld-run-foot">
          <label className="bld-check">
            <button type="button" role="switch" className="switch" aria-checked={check} onClick={() => setCheck((c) => !c)} aria-labelledby="bld-check-label">
              <span className="switch-knob" aria-hidden="true" />
            </button>
            <span id="bld-check-label">{t('bld.checkLinks')}</span>
          </label>
          <button type="submit" className="btn btn-primary bld-run-btn" disabled={!okId || run.isPending}>
            {run.isPending ? <span className="bars" aria-hidden="true" /> : <Icon name="play" size={15} />}
            {t('bld.test')}
          </button>
        </div>
      </form>
      <div className="bld-out" aria-live="polite">
        {run.isPending ? (
          <Running />
        ) : run.isError ? (
          <p className="field-error">{errText(run.error)}</p>
        ) : !r ? (
          <p className="ext-none bld-idle">{t('bld.idleStream')}</p>
        ) : !r.ok && r.problems?.length ? (
          <Problems list={r.problems} />
        ) : (
          <ul className="bld-links">
            {(r.links ?? []).map((l, i) => {
              const s = linkState(l, t)
              return (
                <li key={i} className="bld-link">
                  {l.url ? (
                    <span className="bld-link-url">{l.url}</span>
                  ) : (
                    <span className="bld-link-url is-none">
                      {l.title.type === 'tv' ? `tmdb ${l.title.tmdb} · S${l.title.season} E${l.title.episode}` : `tmdb ${l.title.tmdb}`}
                    </span>
                  )}
                  <span className={`bld-pill ${s.cls}`}>{s.text}</span>
                </li>
              )
            })}
          </ul>
        )}
      </div>
    </>
  )
}
