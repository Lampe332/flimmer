import { useMemo, useState } from 'react'
import { Link, useNavigate, useSearchParams } from 'react-router'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { speedText } from '../components/DownloadItem'
import Icon from '../components/Icon'
import { VpnNotice } from '../components/Torrents'
import { useI18n } from '../i18n'
import { api, titlePath } from '../lib/api'
import { codeText } from '../lib/errors'
import { useRole } from '../lib/session'
import { useTitle } from '../lib/title'
import { episodeOfFile, formatBytes, formatEta, isActive, refreshTorrents, torrentApi, torrentPlayPath, useTorrents, vpnProblem, type Disk, type Torrent } from '../lib/torrents'
import Page from '../pages/Downloads'
import { ConfirmSheet, Cover, Failed, MoreButton, PageHead, RowSkeletons } from './liste-kopf'
import { ActionSheet, EmptyState, PullToRefresh, type Action } from './ui'

const KEYS = [['torrents']] as const
type T = ReturnType<typeof useI18n>['t']

/** Search, automation and settings are the PC page's tabs; the downloads themselves have their own view here. */
export default function PhoneDownloads() {
  const [params] = useSearchParams()
  const tab = params.get('tab')
  return tab && tab !== 'downloads' ? <Page /> : <List />
}

type Ep = { s: number; e: number } | null
/** Something to play: a finished movie, or one episode out of a download. */
type Part = { key: string; x: Torrent; file?: number; ep: Ep; name: string; size: number }
type Group = { key: string; title: string; first: Torrent; parts: Part[]; size: number }

const epLabel = (t: T, ep: Ep) => (ep ? t('hliste.ep', { s: ep.s, e: ep.e }) : null)
const nameOf = (x: Torrent) => x.media?.title ?? x.name
const mediaEp = (x: Torrent): Ep => (x.media?.type === 'tv' && x.media.episode ? { s: x.media.season ?? 1, e: x.media.episode } : null)

function partsOf(x: Torrent): Part[] {
  const files = x.files.filter((f) => f.video && f.selected)
  if (files.length < 2) return [{ key: x.id, x, file: files[0]?.index, ep: mediaEp(x) ?? (files[0] && x.media?.type === 'tv' ? episodeOfFile(files[0].path) : null), name: nameOf(x), size: x.total || x.downloaded }]
  return files.map((f) => ({
    key: `${x.id}:${f.index}`,
    x,
    file: f.index,
    ep: f.episode ? { s: f.season ?? 1, e: f.episode } : episodeOfFile(f.path),
    name: f.name.split(/[\\/]/).pop() ?? f.name,
    size: f.size,
  }))
}

function group(done: Torrent[]): Group[] {
  const out = new Map<string, Group>()
  for (const x of done) {
    const key = x.media?.type === 'tv' && x.media.id ? `tv:${x.media.id}` : x.id
    const g = out.get(key) ?? { key, title: nameOf(x), first: x, parts: [], size: 0 }
    g.parts.push(...partsOf(x))
    g.size += x.total || x.downloaded
    out.set(key, g)
  }
  for (const g of out.values()) g.parts.sort((a, z) => (a.ep?.s ?? 0) - (z.ep?.s ?? 0) || (a.ep?.e ?? 0) - (z.ep?.e ?? 0))
  return [...out.values()]
}

function List() {
  const { t } = useI18n()
  useTitle(t('nav.downloads'))
  const [, setParams] = useSearchParams()
  const device = useRole() === 'device'
  const list = useTorrents()
  const all = list.data?.torrents ?? []
  const running = all.filter((x) => x.state !== 'completed').sort((a, z) => Number(isActive(z)) - Number(isActive(a)) || (a.queue_position ?? 999) - (z.queue_position ?? 999))
  const groups = useMemo(() => group(all.filter((x) => x.state === 'completed')), [all])
  const [removing, setRemoving] = useState<Torrent | null>(null)
  const problem = vpnProblem(list.data?.vpn) !== null && running.length > 0

  const open = (tab: string) => setParams({ tab })
  const actions: Action[] = [
    { id: 'suche', label: t('dl.tabSearch'), icon: 'search', onPick: () => open('suche') },
    ...(device
      ? []
      : ([
          { id: 'automatisch', label: t('dl.tabAuto'), icon: 'refresh', onPick: () => open('automatisch') },
          { id: 'einstellungen', label: t('dl.tabSettings'), icon: 'gear', onPick: () => open('einstellungen') },
        ] satisfies Action[])),
  ]
  return (
    <div className="hl">
      <PullToRefresh keys={KEYS}>
        <PageHead title={t('nav.downloads')} actions={<MoreButton title={t('nav.downloads')} actions={actions} />} />
        <div className="hl-body">
          {problem && <VpnNotice vpn={list.data?.vpn} compact />}
          {list.isPending ? (
            <RowSkeletons n={5} />
          ) : list.isError && !list.data ? (
            <Failed onRetry={() => void list.refetch()} />
          ) : all.length === 0 ? (
            <EmptyState icon="download" title={t('dl.emptyTitle')} text={t('dl.emptyText')}>
              <Link className="p-btn" to="/filme">
                {t('wl.discoverMovies')}
              </Link>
            </EmptyState>
          ) : (
            <>
              {running.length > 0 && (
                <section className="hl-dayblock">
                  <h2 className="hl-h">{t('hliste.running')}</h2>
                  <ul>
                    {running.map((x) => (
                      <li key={x.id}>
                        <Running x={x} onRemove={() => setRemoving(x)} />
                      </li>
                    ))}
                  </ul>
                </section>
              )}
              {groups.length > 0 && (
                <section className="hl-dayblock">
                  <h2 className="hl-h">{t('hliste.done')}</h2>
                  <ul>
                    {groups.map((g) => (
                      <li key={g.key}>{g.parts.length > 1 ? <Series g={g} onRemove={setRemoving} /> : g.parts[0] && <Done p={g.parts[0]} onRemove={setRemoving} />}</li>
                    ))}
                  </ul>
                </section>
              )}
              <Storage all={all} disk={list.data?.disk} />
            </>
          )}
        </div>
      </PullToRefresh>
      <RemoveSheet x={removing} device={device} onClose={() => setRemoving(null)} />
    </div>
  )
}

/** Cover of the title a download belongs to, the same query as its title page. */
function Art({ x }: { x: Torrent }) {
  const m = x.media
  const q = useQuery({ queryKey: ['title', m?.type, String(m?.id)], queryFn: () => api.title(m?.type === 'tv' ? 'tv' : 'movie', m?.id ?? 0), enabled: !!m?.id, staleTime: 3_600_000 })
  return <Cover item={{ title: nameOf(x), poster: q.data?.poster ?? null }} className="is-small" />
}

function stateText(x: Torrent, t: T): string {
  switch (x.state) {
    case 'downloading': {
      const eta = formatEta(x.eta_seconds)
      return [x.down_speed > 0 ? speedText(x.down_speed) : null, eta ? t('dl.eta', { eta }) : null].filter(Boolean).join(' · ') || t('hliste.preparing')
    }
    case 'paused':
      return t('hliste.isPaused')
    case 'queued':
      return t('hliste.waiting')
    case 'checking':
      return t('hliste.checking')
    case 'vpn_blocked':
      return t('hliste.blocked')
    case 'error':
      return codeText(x.error_code)
    default:
      return t('hliste.preparing')
  }
}

function Running({ x, onRemove }: { x: Torrent; onRemove: () => void }) {
  const { t } = useI18n()
  const navigate = useNavigate()
  const qc = useQueryClient()
  const [open, setOpen] = useState(false)
  const stopped = x.state === 'paused' || x.state === 'error'
  const flip = useMutation({ mutationFn: () => (stopped ? torrentApi.resume(x.id) : torrentApi.pause(x.id)), onSettled: () => refreshTorrents(qc) })
  const part = x.total > 0 ? Math.min(1, x.downloaded / x.total) : 0
  const title = nameOf(x)
  const bad = x.state === 'error' || flip.isError
  const m = x.media
  return (
    <div className="hl-row">
      <button type="button" className="hl-row-main" aria-haspopup="dialog" onClick={() => setOpen(true)}>
        <Art x={x} />
        <span className="p-row-text">
          <span className="hl-row-title">{title}</span>
          <span className="p-row-hint">{[epLabel(t, mediaEp(x)), x.total > 0 ? t('dl.ofTotal', { a: formatBytes(x.downloaded), b: formatBytes(x.total) }) : null].filter(Boolean).join(' · ')}</span>
          <span className={`hl-load${stopped || !isActive(x) ? ' is-still' : ''}`} role="progressbar" aria-label={t('dl.progress')} aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(part * 100)}>
            <i style={{ transform: `scaleX(${part})` }} />
          </span>
          <span className={`hl-time${bad ? ' is-bad' : ''}`}>{flip.isError ? t('hliste.failed') : stateText(x, t)}</span>
        </span>
      </button>
      {x.state !== 'vpn_blocked' && (
        <button type="button" className="p-icon-btn hl-act" disabled={flip.isPending} aria-label={t(stopped ? 'hliste.resumeOne' : 'hliste.pauseOne', { title })} onClick={() => flip.mutate()}>
          <Icon name={stopped ? 'play' : 'pause'} size={22} />
        </button>
      )}
      <ActionSheet
        open={open}
        onClose={() => setOpen(false)}
        title={title}
        actions={[
          ...(x.files.some((f) => f.video) && !stopped ? [{ id: 'play', label: t('dl.playNow'), icon: 'play' as const, onPick: () => void navigate(torrentPlayPath(x.id)) }] : []),
          ...(m?.id ? [{ id: 'details', label: t('common.details'), icon: 'info' as const, onPick: () => void navigate(titlePath({ type: m.type === 'tv' ? 'tv' : 'movie', id: m.id ?? 0 })) }] : []),
          { id: 'remove', label: t('dl.remove'), icon: 'trash', danger: true, onPick: onRemove },
        ]}
      />
    </div>
  )
}

function Done({ p, onRemove, inside }: { p: Part; onRemove: (x: Torrent) => void; inside?: boolean }) {
  const { t } = useI18n()
  const navigate = useNavigate()
  const [open, setOpen] = useState(false)
  const label = epLabel(t, p.ep)
  const title = inside ? (label ?? p.name) : nameOf(p.x)
  const full = inside && label ? `${nameOf(p.x)} ${label}` : title
  const m = p.x.media
  const play = torrentPlayPath(p.x.id, p.file)
  return (
    <div className={`hl-row${inside ? ' is-inside' : ''}`}>
      <button type="button" className="hl-row-main" aria-haspopup="dialog" onClick={() => setOpen(true)}>
        {!inside && <Art x={p.x} />}
        <span className="p-row-text">
          <span className="hl-row-title">{title}</span>
          <span className="p-row-hint">{[inside ? null : label, inside ? null : m?.year, formatBytes(p.size)].filter(Boolean).join(' · ')}</span>
        </span>
      </button>
      <Link to={play} className="p-icon-btn hl-act" aria-label={t('hliste.play', { title: full })}>
        <Icon name="play" size={22} />
      </Link>
      <ActionSheet
        open={open}
        onClose={() => setOpen(false)}
        title={full}
        actions={[
          { id: 'play', label: t('common.play'), icon: 'play', onPick: () => void navigate(play) },
          ...(m?.id ? [{ id: 'details', label: t('common.details'), icon: 'info' as const, onPick: () => void navigate(titlePath({ type: m.type === 'tv' ? 'tv' : 'movie', id: m.id ?? 0 })) }] : []),
          { id: 'remove', label: t('dl.remove'), icon: 'trash', danger: true, onPick: () => onRemove(p.x) },
        ]}
      />
    </div>
  )
}

function Series({ g, onRemove }: { g: Group; onRemove: (x: Torrent) => void }) {
  const { t } = useI18n()
  const [open, setOpen] = useState(false)
  return (
    <div className="hl-series" data-open={open ? '' : undefined}>
      <button type="button" className="hl-row hl-row-main" aria-expanded={open} onClick={() => setOpen(!open)}>
        <Art x={g.first} />
        <span className="p-row-text">
          <span className="hl-row-title">{g.title}</span>
          <span className="p-row-hint">{[t('hliste.episodes', { n: g.parts.length }), formatBytes(g.size)].join(' · ')}</span>
        </span>
        <span className="hl-fold"><Icon name="down" size={20} /></span>
      </button>
      {open && (
        <div className="hl-series-in">
          {g.parts.map((p) => (
            <Done key={p.key} p={p} onRemove={onRemove} inside />
          ))}
        </div>
      )}
    </div>
  )
}

function Storage({ all, disk }: { all: Torrent[]; disk?: Disk | null }) {
  const { t } = useI18n()
  const sum = { movie: 0, tv: 0, other: 0 }
  for (const x of all) sum[x.media?.type === 'movie' || x.media?.type === 'tv' ? x.media.type : 'other'] += x.downloaded
  const total = sum.movie + sum.tv + sum.other
  if (total <= 0) return null
  const parts = (['movie', 'tv', 'other'] as const).filter((k) => sum[k] > 0)
  const free = disk?.free ?? 0
  const label = { movie: 'hliste.usedMovies', tv: 'hliste.usedTv', other: 'hliste.usedOther' } as const
  return (
    <section className="hl-store">
      <h2>{t('hliste.used', { size: formatBytes(total) })}</h2>
      {(parts.length > 1 || free > 0) && (
        <>
          <div className="hl-store-bar" aria-hidden="true">
            {parts.map((k) => (
              <i key={k} data-k={k} style={{ flexGrow: sum[k] / (total + free) }} />
            ))}
            {free > 0 && <i data-k="free" style={{ flexGrow: free / (total + free) }} />}
          </div>
          <ul>
            {parts.map((k) => (
              <li key={k} data-k={k}>{t(label[k], { size: formatBytes(sum[k]) })}</li>
            ))}
            {disk && <li data-k="free">{t('extra.free', { free: formatBytes(disk.free), total: formatBytes(disk.total) })}</li>}
          </ul>
        </>
      )}
    </section>
  )
}

function RemoveSheet({ x, device, onClose }: { x: Torrent | null; device: boolean; onClose: () => void }) {
  const { t } = useI18n()
  const qc = useQueryClient()
  // stays readable while the sheet slides out
  const [last, setLast] = useState<Torrent | null>(x)
  if (x && x !== last) setLast(x)
  const remove = useMutation({
    mutationFn: (files: boolean) => torrentApi.remove(last?.id ?? '', files),
    onSuccess: () => {
      refreshTorrents(qc)
      onClose()
    },
  })
  return (
    <ConfirmSheet open={x !== null} onClose={() => (remove.reset(), onClose())} title={t('dl.removeTitle')} text={t('dl.removeText', { title: last ? nameOf(last) : '' })}>
      {remove.isError && <p className="hl-error" role="alert">{t('dl.removeFailed')}</p>}
      <button type="button" className="p-btn is-quiet" disabled={remove.isPending} onClick={() => remove.mutate(false)}>
        {t('dl.removeKeep')}
      </button>
      {!device && (
        <button type="button" className="p-btn is-danger" disabled={remove.isPending} onClick={() => remove.mutate(true)}>
          {t('dl.removeFiles')}
        </button>
      )}
    </ConfirmSheet>
  )
}
