import { useMemo, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Link } from 'react-router'
import Icon from './Icon'
import { Dialog, MoreMenu, type MenuEntry } from './ListKit'
import { useI18n } from '../i18n'
import { api } from '../lib/api'
import { codeText } from '../lib/errors'
import { useFinePointer } from '../lib/platform'
import { useRole } from '../lib/session'
import {
  episodeOfFile,
  formatBytes,
  formatEta,
  refreshTorrents,
  torrentApi,
  torrentLine,
  torrentPlayPath,
  torrentTitle,
  type Disk,
  type Torrent,
} from '../lib/torrents'
import { locale } from '../lib/format'

export type QueueCtl = { pos: number; first: boolean; last: boolean; busy: boolean; up: () => void; down: () => void }

export const speedText = (bps: number) => `${formatBytes(bps)}/s`

/** Poster of the title a torrent belongs to (TMDB through the server, cached like the title page). */
function usePoster(x: Torrent | undefined) {
  const m = x?.media
  const q = useQuery({
    queryKey: ['title', m?.type, m?.id],
    queryFn: () => api.title(m?.type ?? 'movie', m?.id ?? 0),
    enabled: !!m?.id,
    staleTime: 60 * 60_000,
    retry: false,
  })
  return q.data?.poster ?? null
}

/** Pause, resume, open the folder; the folder only where the files are, on the PC. */
function useActions(x: Torrent) {
  const qc = useQueryClient()
  const device = useRole() === 'device'
  const caps = useQuery({ queryKey: ['caps'], queryFn: api.caps, staleTime: 60_000, retry: false })
  const act = useMutation({
    mutationFn: (what: 'pause' | 'resume' | 'open') => (what === 'pause' ? torrentApi.pause(x.id) : what === 'resume' ? torrentApi.resume(x.id) : torrentApi.open(x.id)),
    onSettled: () => refreshTorrents(qc),
  })
  return { act, canFolder: !!x.folder && x.downloaded > 0 && !device && caps.data?.open_folder !== false }
}

type ItemProps = { x: Torrent; queue?: QueueCtl; onRemove: () => void; onPick: () => void }

/** One download that is not finished: poster, title, bar, how long it still takes, and pause and cancel. */
export default function DownloadItem({ x, queue, onRemove, onPick }: ItemProps) {
  const { t } = useI18n()
  const poster = usePoster(x)
  const { act, canFolder } = useActions(x)
  const videos = x.files.filter((f) => f.video)
  const first = videos.find((f) => f.selected) ?? videos[0]
  const paused = x.state === 'paused'
  const failed = x.state === 'error'
  const bad = failed || x.state === 'vpn_blocked'
  const loads = x.state === 'downloading' && x.peers > 0
  const full = torrentTitle(x)
  const title = x.media?.title ?? full
  const sub = x.media?.type === 'tv' && x.media.season ? full.split(' · ').pop() : x.media?.year ? String(x.media.year) : null
  const pct = Math.floor(x.progress * 1000) / 10
  const pctText = `${pct.toLocaleString(locale(), { maximumFractionDigits: 1 })} %`
  const eta = formatEta(x.eta_seconds)

  const facts = [
    loads ? speedText(x.down_speed) : torrentLine(x),
    x.total > 0 && x.state !== 'checking' ? t('dl.ofTotal', { a: formatBytes(x.downloaded), b: formatBytes(x.total) }) : null,
    x.state === 'checking' && x.downloaded > 0 ? t('dl.resuming', { size: formatBytes(x.downloaded) }) : null,
    loads ? t('laden.sources', { n: x.peers }) : null,
    x.up_speed > 0 ? t('laden.up', { speed: speedText(x.up_speed) }) : null,
    x.auto ? t('dl.auto') : null,
  ].filter(Boolean)

  const more: MenuEntry[] = []
  if (queue && !queue.first) more.push({ label: t('dl.moveUpShort'), icon: <span className="ld-flip"><Icon name="down" size={17} /></span>, run: queue.up })
  if (queue && !queue.last) more.push({ label: t('dl.moveDownShort'), icon: <Icon name="down" size={17} />, run: queue.down })
  if (videos.length > 1) more.push({ label: t('dl.pickFiles'), icon: <Icon name="layers" size={17} />, run: onPick })
  if (canFolder) more.push({ label: t('dl.openFolder'), icon: <Icon name="folder" size={17} />, run: () => act.mutate('open') })

  return (
    <li className={`ld-item is-${x.state}`}>
      <div className="ld-pic">{poster ? <img src={poster} alt="" decoding="async" /> : <Icon name={x.media?.type === 'tv' ? 'tv' : 'film'} size={24} />}</div>
      <div className="ld-text">
        <h3 title={x.name}>
          {title}
          {sub && <span>{sub}</span>}
        </h3>
        <div className="ld-line">
          <div className="ld-bar" role="progressbar" aria-label={`${title}, ${t('dl.progress')}`} aria-valuemin={0} aria-valuemax={100} aria-valuenow={pct} aria-valuetext={pctText}>
            <span style={{ transform: `scaleX(${x.progress})` }} />
          </div>
          <b>{pctText}</b>
        </div>
        <p className="ld-facts">
          {loads && eta && <strong>{t('dl.eta', { eta })}</strong>}
          {facts.map((f, i) => (
            <span key={String(f)} className={i === 0 && bad ? 'is-bad' : undefined}>
              {f}
            </span>
          ))}
        </p>
        {failed && (
          <p className="ld-error" role="alert">
            {codeText(x.error_code)}
          </p>
        )}
      </div>
      <div className="ld-acts">
        {first && x.downloaded > 0 && (
          <Link to={torrentPlayPath(x.id, first.index)} className="ml-icon" aria-label={t('dl.playNow')} title={t('dl.playNow')}>
            <Icon name="play" size={18} />
          </Link>
        )}
        {paused || failed ? (
          <button type="button" className="btn btn-glass" onClick={() => act.mutate('resume')} disabled={act.isPending}>
            <Icon name={failed ? 'refresh' : 'download'} size={16} />
            {t(failed ? 'err.retry' : 'dl.resume')}
          </button>
        ) : (
          <button type="button" className="btn btn-glass" onClick={() => act.mutate('pause')} disabled={act.isPending}>
            <Icon name="pause" size={16} />
            {t('dl.pause')}
          </button>
        )}
        <button type="button" className="ml-icon" onClick={onRemove} aria-label={`${title}: ${t('laden.cancel')}`} title={t('laden.cancel')}>
          <Icon name="close" size={18} />
        </button>
        {more.length > 0 && <MoreMenu entries={more} />}
      </div>
    </li>
  )
}

export type Finished = { key: string; title: string; tv: boolean; torrents: Torrent[]; size: number }

/** Finished downloads by title: the seasons of one series are one cover, a torrent without a title stands alone. */
export function groupFinished(torrents: Torrent[]): Finished[] {
  const out = new Map<string, Finished>()
  for (const x of torrents) {
    const key = x.media?.id ? `${x.media.type}-${x.media.id}` : x.id
    const g = out.get(key) ?? { key, title: x.media?.title ?? torrentTitle(x), tv: x.media?.type === 'tv', torrents: [], size: 0 }
    g.torrents.push(x)
    g.size += x.downloaded || x.total
    out.set(key, g)
  }
  return [...out.values()]
}

const ready = (x: Torrent) => x.files.filter((f) => f.video && f.selected)

/** Cover of a finished title. One video plays at once, several open the list of episodes. */
export function FinishedCard({ g, onRemove }: { g: Finished; onRemove: (x: Torrent) => void }) {
  const { t } = useI18n()
  const fine = useFinePointer()
  const [open, setOpen] = useState(false)
  const poster = usePoster(g.torrents[0])
  const videos = useMemo(() => g.torrents.flatMap((x) => ready(x).map((f) => ({ x, f }))), [g.torrents])
  const only = videos.length === 1 ? videos[0] : undefined
  const one = g.torrents.length === 1 ? g.torrents[0] : undefined
  const show = () => setOpen(true)
  const remove = () => (one ? onRemove(one) : show())
  const face = (
    <>
      <div className="card-poster">
        {poster ? (
          <img src={poster} alt="" loading="lazy" decoding="async" />
        ) : (
          <span className="card-noposter">
            <Icon name={g.tv ? 'tv' : 'film'} size={32} />
          </span>
        )}
      </div>
      <h3 className="ml-card-title">{g.title}</h3>
      <p className="ml-card-meta">
        {videos.length > 1 && <span>{t(g.tv ? 'laden.files' : 'laden.videos', { n: videos.length })}</span>}
        <span>{formatBytes(g.size)}</span>
      </p>
    </>
  )
  const label = only ? t('laden.play', { title: g.title }) : t('laden.open', { title: g.title })
  return (
    <li className="card ml-card">
      {only ? (
        <Link className="card-link" to={torrentPlayPath(only.x.id, only.f.index)} aria-label={label}>
          {face}
        </Link>
      ) : (
        <button type="button" className="card-link" onClick={show} aria-label={label}>
          {face}
        </button>
      )}
      {fine ? (
        <div className="ml-acts">
          {only ? (
            <Link className="ml-act is-play" to={torrentPlayPath(only.x.id, only.f.index)} aria-label={label} title={t('common.play')} tabIndex={-1}>
              <Icon name="play" size={17} />
            </Link>
          ) : (
            <button type="button" className="ml-act is-play" onClick={show} aria-label={label} title={t('common.play')} tabIndex={-1}>
              <Icon name="play" size={17} />
            </button>
          )}
          <button type="button" className="ml-act" onClick={remove} aria-label={t('dl.removeLabel', { title: g.title })} title={t('dl.remove')}>
            <Icon name="trash" size={16} />
          </button>
        </div>
      ) : (
        <MoreMenu className="ml-card-more" label={g.title} entries={[{ label: t('dl.remove'), icon: <Icon name="trash" size={17} />, danger: true, run: remove }]} />
      )}
      {open && (
        <Dialog label={g.title} onClose={() => setOpen(false)}>
          <div className="ml-dialog-in ld-files">
            <h2 className="ml-dialog-title">{g.title}</h2>
            {g.torrents.map((x) => (
              <FileGroup
                key={x.id}
                x={x}
                onRemove={() => {
                  setOpen(false)
                  onRemove(x)
                }}
              />
            ))}
            <div className="ml-dialog-acts">
              <button type="button" className="btn btn-glass" onClick={() => setOpen(false)}>
                {t('laden.close')}
              </button>
            </div>
          </div>
        </Dialog>
      )}
    </li>
  )
}

/** The videos of one finished torrent, each with its play link; deleting removes the torrent as a whole. */
function FileGroup({ x, onRemove }: { x: Torrent; onRemove: () => void }) {
  const { t } = useI18n()
  const { act, canFolder } = useActions(x)
  return (
    <section>
      <header>
        <p>
          <b>{torrentTitle(x).split(' · ').pop()}</b>
          <span>{formatBytes(x.downloaded || x.total)}</span>
        </p>
        {canFolder && (
          <button type="button" className="ml-icon" onClick={() => act.mutate('open')} aria-label={t('dl.openFolder')} title={t('dl.openFolder')}>
            <Icon name="folder" size={17} />
          </button>
        )}
        <button type="button" className="ml-icon" onClick={onRemove} aria-label={t('dl.removeLabel', { title: torrentTitle(x) })} title={t('dl.remove')}>
          <Icon name="trash" size={17} />
        </button>
      </header>
      <ul>
        {ready(x).map((f) => {
          const ep = episodeOfFile(f.path)
          return (
            <li key={f.index}>
              <Link to={torrentPlayPath(x.id, f.index)}>
                <Icon name="play" size={15} />
                <span>{ep ? t('laden.episode', { s: ep.s, e: ep.e }) : (f.name.split(/[\\/]/).pop() ?? f.name)}</span>
                <small>{formatBytes(f.size)}</small>
              </Link>
            </li>
          )
        })}
      </ul>
    </section>
  )
}

/** What the downloads take on the drive, split by kind. */
export function StorageBar({ torrents, disk }: { torrents: Torrent[]; disk?: Disk | null }) {
  const { t } = useI18n()
  const sum = (test: (x: Torrent) => boolean) => torrents.filter(test).reduce((s, x) => s + x.downloaded, 0)
  const done = (x: Torrent) => x.state === 'completed'
  const parts = [
    { id: 'movie', label: t('nav.movies'), size: sum((x) => done(x) && x.media?.type === 'movie') },
    { id: 'tv', label: t('nav.tv'), size: sum((x) => done(x) && x.media?.type === 'tv') },
    { id: 'other', label: t('laden.spaceOther'), size: sum((x) => done(x) && !x.media) },
    { id: 'open', label: t('laden.spaceOpen'), size: sum((x) => !done(x)) },
  ].filter((p) => p.size > 0)
  const total = parts.reduce((s, p) => s + p.size, 0)
  if (total === 0) return null
  const free = disk?.free ?? 0
  return (
    <section className="ld-space" aria-labelledby="ld-space-title">
      <h2 id="ld-space-title">
        {t('laden.space')}
        <span>{t('laden.spaceUsed', { size: formatBytes(total) })}</span>
        {disk && <span>{t('extra.free', { free: formatBytes(disk.free), total: formatBytes(disk.total) })}</span>}
      </h2>
      <div className="ld-space-bar" aria-hidden="true">
        {parts.map((p) => (
          <span key={p.id} className={`is-${p.id}`} style={{ flexGrow: p.size / (total + free) }} />
        ))}
        {free > 0 && <span className="is-free" style={{ flexGrow: free / (total + free) }} />}
      </div>
      <ul>
        {parts.map((p) => (
          <li key={p.id}>
            <i className={`is-${p.id}`} />
            {p.label}
            <b>{formatBytes(p.size)}</b>
          </li>
        ))}
        {free > 0 && (
          <li>
            <i className="is-free" />
            {t('extra.freeShort')}
            <b>{formatBytes(free)}</b>
          </li>
        )}
      </ul>
    </section>
  )
}
