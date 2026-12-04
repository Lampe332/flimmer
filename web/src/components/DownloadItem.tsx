import { useEffect, useRef, type ReactNode } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Link } from 'react-router'
import Icon from './Icon'
import { useI18n } from '../i18n'
import { api } from '../lib/api'
import { codeText } from '../lib/errors'
import { phoneImage, useIsPhone } from '../lib/platform'
import { useRole } from '../lib/session'
import { canTilt, tiltDrop, tiltMove, tiltRelease } from '../lib/tilt'
import { formatBytes, formatEta, isActive, refreshTorrents, torrentApi, torrentLine, torrentPlayPath, torrentTitle, type Torrent, type Vpn } from '../lib/torrents'
import { locale } from '../lib/format'

export type QueueCtl = { pos: number; first: boolean; last: boolean; busy: boolean; up: () => void; down: () => void }

export const speedText = (bps: number) => `${formatBytes(bps)}/s`

/** Poster and backdrop of the title a torrent belongs to (TMDB through the server, cached like the title page). */
function useArt(x: Torrent) {
  const m = x.media
  const q = useQuery({
    queryKey: ['title', m?.type, m?.id],
    queryFn: () => api.title(m?.type ?? 'movie', m?.id ?? 0),
    enabled: !!m?.id,
    staleTime: 60 * 60_000,
    retry: false,
  })
  return { poster: q.data?.poster ?? null, backdrop: q.data?.backdrop ?? null }
}

/** Big poster that leans towards the mouse; it holds no buttons, so nothing has to stay still for a click. */
function Cover({ src, tv, big }: { src: string | null; tv: boolean; big?: boolean }) {
  const ref = useRef<HTMLDivElement>(null)
  const glare = useRef<HTMLSpanElement>(null)
  const img = useRef<HTMLImageElement>(null)
  useEffect(() => {
    const el = ref.current
    return () => {
      if (el) tiltDrop(el)
    }
  }, [])
  return (
    <div
      ref={ref}
      className="dlw-cover"
      aria-hidden="true"
      onPointerMove={(e) => {
        if (e.pointerType !== 'mouse' || !canTilt() || !ref.current) return
        tiltMove(ref.current, e.clientX, e.clientY, { max: big ? 9 : 12, grow: 0.03, glare: glare.current, img: img.current })
      }}
      onPointerLeave={() => ref.current && tiltRelease(ref.current)}
    >
      {src ? <img ref={img} src={phoneImage(src, 'poster') ?? src} alt="" decoding="async" /> : <Icon name={tv ? 'tv' : 'film'} size={big ? 40 : 28} />}
      <span ref={glare} className="tilt-glare" />
    </div>
  )
}

function Bar({ x }: { x: Torrent }) {
  const { t } = useI18n()
  const pct = Math.round(x.progress * 1000) / 10
  return (
    <div className="dlw-bar" role="progressbar" aria-label={t('dl.progress')} aria-valuemin={0} aria-valuemax={100} aria-valuenow={pct} aria-valuetext={`${pct} %`}>
      <span style={{ transform: `scaleX(${Math.max(0.004, x.progress)})` }} />
    </div>
  )
}

function VpnStat({ vpn }: { vpn: Vpn | undefined }) {
  const { t } = useI18n()
  if (!vpn) return null
  const ok = vpn.route === 'vpn' && vpn.state === 'up'
  const tone = ok ? 'is-ok' : vpn.route === 'direct' ? 'is-warn' : 'is-bad'
  const word = ok ? t('dlw.vpnUp') : vpn.route === 'direct' ? t('dlw.vpnDirect') : t('dlw.vpnDown')
  return (
    <div className={`dlw-stat ${tone}`}>
      <dt>{t('dlw.vpn')}</dt>
      <dd>
        <Icon name="shield" size={14} />
        {word}
        {ok && vpn.country && <span className="dlw-dim"> · {vpn.country}</span>}
      </dd>
    </div>
  )
}

type ItemProps = { x: Torrent; vpn: Vpn | undefined; hero?: boolean; queue?: QueueCtl; onRemove: () => void; onPick: () => void }

/** One download: a wide stage card while it runs (`hero`), a calm tile when it waits, rests, failed or is done. */
export default function DownloadItem({ x, vpn, hero, queue, onRemove, onPick }: ItemProps) {
  const { t } = useI18n()
  const phone = useIsPhone()
  const device = useRole() === 'device'
  const qc = useQueryClient()
  const art = useArt(x)
  const caps = useQuery({ queryKey: ['caps'], queryFn: api.caps, staleTime: 60_000, retry: false })
  const act = useMutation({
    mutationFn: (what: 'pause' | 'resume' | 'open') => (what === 'pause' ? torrentApi.pause(x.id) : what === 'resume' ? torrentApi.resume(x.id) : torrentApi.open(x.id)),
    onSettled: () => refreshTorrents(qc),
  })
  const videos = x.files.filter((f) => f.video)
  const firstVideo = videos.find((f) => f.selected) ?? videos[0]
  const done = x.state === 'completed'
  const paused = x.state === 'paused'
  const failed = x.state === 'error'
  const blocked = x.state === 'vpn_blocked'
  const running = isActive(x)
  const moving = x.state === 'downloading' && x.down_speed > 0
  const title = x.media?.title ?? torrentTitle(x)
  const sub = x.media?.type === 'tv' && x.media.season ? torrentTitle(x).split(' · ').pop() : x.media?.year ? String(x.media.year) : null
  const pct = (Math.floor(x.progress * 1000) / 10).toLocaleString(locale(), { minimumFractionDigits: 1, maximumFractionDigits: 1 })
  const [whole, frac] = pct.split(/(?=[.,]\d$)/)
  const eta = formatEta(x.eta_seconds)
  const canFolder = !!x.folder && x.downloaded > 0 && !device && caps.data?.open_folder !== false

  const stateChip = done ? (
    <span className="dlw-chip is-ok">
      <Icon name="check" size={13} />
      {t('dlw.ready')}
    </span>
  ) : (
    <span className={`dlw-chip${failed || blocked ? ' is-bad' : paused ? ' is-rest' : running ? ' is-live' : ''}`}>
      {failed || blocked ? <Icon name="warn" size={13} /> : paused ? <Icon name="pause" size={12} /> : running ? <span className="dlw-dot" /> : <Icon name="clock" size={13} />}
      {running && x.state === 'downloading' ? (x.peers > 0 ? t('dlw.loading') : torrentLine(x)) : torrentLine(x)}
    </span>
  )

  const iconBtn = (name: 'pause' | 'play' | 'layers' | 'folder' | 'trash', label: string, onClick: () => void, key: string) => (
    <button key={key} type="button" className="icon-btn dlw-ibtn" data-act={key} onClick={onClick} aria-label={label} title={label}>
      <Icon name={name} size={16} />
    </button>
  )

  const actions: ReactNode[] = []
  if (done && firstVideo)
    actions.push(
      <Link key="play" to={torrentPlayPath(x.id, firstVideo.index)} className="btn btn-primary dlw-play" data-act="play">
        <Icon name="play" size={16} />
        {t('common.play')}
      </Link>,
    )
  if (failed)
    actions.push(
      <button key="retry" type="button" className="btn btn-primary dlw-play" data-act="retry" onClick={() => act.mutate('resume')} disabled={act.isPending}>
        <Icon name="refresh" size={15} />
        {t('err.retry')}
      </button>,
    )
  if (paused)
    actions.push(
      <button key="resume" type="button" className="btn btn-primary dlw-play" data-act="resume" onClick={() => act.mutate('resume')} disabled={act.isPending}>
        <Icon name="download" size={15} />
        {t('dl.resume')}
      </button>,
    )
  if (!done && firstVideo && x.downloaded > 0)
    actions.push(
      hero || actions.length === 0 ? (
        <Link key="playnow" to={torrentPlayPath(x.id, firstVideo.index)} className="btn btn-glass dlw-play" data-act="play">
          <Icon name="play" size={15} />
          {t('dl.playNow')}
        </Link>
      ) : (
        <Link key="playnow" to={torrentPlayPath(x.id, firstVideo.index)} className="icon-btn dlw-ibtn" data-act="play" aria-label={t('dl.playNow')} title={t('dl.playNow')}>
          <Icon name="play" size={16} />
        </Link>
      ),
    )
  if (!done && !failed && !paused) actions.push(iconBtn('pause', t('dl.pause'), () => act.mutate('pause'), 'pause'))
  if (videos.length > 1) actions.push(iconBtn('layers', t('dl.pickFiles'), onPick, 'files'))
  if (canFolder) actions.push(iconBtn('folder', t('dl.openFolder'), () => act.mutate('open'), 'folder'))
  actions.push(
    <button key="remove" type="button" className="icon-btn dlw-ibtn" data-act="remove" onClick={onRemove} aria-label={t('dl.removeLabel', { title: torrentTitle(x) })} title={t('dl.remove')}>
      <Icon name="trash" size={16} />
    </button>,
  )

  const move = queue && (
    <span className="dlw-move" role="group" aria-label={t('dl.queuePos', { n: queue.pos + 1 })}>
      <span className="dlw-pos" aria-hidden="true">
        {queue.pos + 1}
      </span>
      <button type="button" className="icon-btn dlw-ibtn dlw-up" onClick={queue.up} disabled={queue.first || queue.busy} aria-label={t('dl.moveUp', { title: torrentTitle(x) })} title={t('dl.moveUpShort')}>
        <Icon name="down" size={15} />
      </button>
      <button type="button" className="icon-btn dlw-ibtn" onClick={queue.down} disabled={queue.last || queue.busy} aria-label={t('dl.moveDown', { title: torrentTitle(x) })} title={t('dl.moveDownShort')}>
        <Icon name="down" size={15} />
      </button>
    </span>
  )

  const cls = `dlw ${hero ? 'dlw-hero' : 'dlw-tile'} is-${x.state}${moving ? ' is-moving' : ''}${art.backdrop ? ' has-bg' : ''}`
  const backdrop = art.backdrop && (
    <div className="dlw-bg" aria-hidden="true">
      <img src={phone ? phoneImage(art.backdrop, 'wide') : art.backdrop} alt="" loading="lazy" decoding="async" />
    </div>
  )
  const name = x.name !== torrentTitle(x) && x.name !== title && (
    <p className="dlw-name" title={x.name}>
      {x.name}
    </p>
  )

  if (hero)
    return (
      <li className={cls}>
        {backdrop}
        <Cover src={art.poster} tv={x.media?.type === 'tv'} big />
        <div className="dlw-main">
          <div className="dlw-top">
            {stateChip}
            {x.auto && <span className="dlw-chip is-rest">{t('dl.auto')}</span>}
            {move}
          </div>
          <h3 className="dlw-title">
            {title}
            {sub && <span className="dlw-sub">{sub}</span>}
          </h3>
          {name}
          <div className="dlw-meter">
            <span className="dlw-pct" aria-hidden="true">
              {whole}
              <small>{frac} %</small>
            </span>
            <div className="dlw-meter-bar">
              <Bar x={x} />
              <span className="dlw-of">{t('dl.ofTotal', { a: formatBytes(x.downloaded), b: x.total > 0 ? formatBytes(x.total) : '…' })}</span>
            </div>
          </div>
          <dl className="dlw-stats">
            <div className="dlw-stat">
              <dt>{t('dlw.speed')}</dt>
              <dd>
                {speedText(x.down_speed)}
                {x.up_speed > 0 && <span className="dlw-dim"> · ↑ {speedText(x.up_speed)}</span>}
              </dd>
            </div>
            <div className="dlw-stat">
              <dt>{t('dlw.peers')}</dt>
              <dd>{x.peers_known > x.peers ? t('dlw.peersOf', { n: x.peers, m: x.peers_known }) : x.peers}</dd>
            </div>
            <div className="dlw-stat">
              <dt>{t('dlw.left')}</dt>
              <dd>{eta ?? '–'}</dd>
            </div>
            <VpnStat vpn={vpn} />
          </dl>
          {x.state === 'checking' && x.downloaded > 0 && <p className="dlw-note">{t('dl.resuming', { size: formatBytes(x.downloaded) })}</p>}
          <div className="dlw-actions">{actions}</div>
        </div>
      </li>
    )

  const facts = done
    ? [formatBytes(x.total), x.mode === 'stream' ? t('dl.fromStream') : null]
    : [x.total > 0 ? t('dl.ofTotal', { a: formatBytes(x.downloaded), b: formatBytes(x.total) }) : null, !failed && !paused && eta ? t('dl.eta', { eta }) : null]
  return (
    <li className={cls}>
      {backdrop}
      <Cover src={art.poster} tv={x.media?.type === 'tv'} />
      <div className="dlw-main">
        <div className="dlw-top">
          {stateChip}
          {x.auto && <span className="dlw-chip is-rest">{t('dl.auto')}</span>}
          {move}
        </div>
        <h3 className="dlw-title">
          {title}
          {sub && <span className="dlw-sub">{sub}</span>}
        </h3>
        {name}
        {!done && (
          <div className="dlw-line">
            <Bar x={x} />
            <span className="dlw-pctS">{pct} %</span>
          </div>
        )}
        <p className="dlw-facts">
          {facts.filter(Boolean).map((f) => (
            <span key={String(f)}>{f}</span>
          ))}
        </p>
        {failed && (
          <p className="dlw-error" role="alert">
            {codeText(x.error_code)}
          </p>
        )}
      </div>
      <div className="dlw-actions">{actions}</div>
    </li>
  )
}

/** Quiet line above the list: what all downloads pull together, and how many may run at once. */
export function DownloadPulse({ torrents, children }: { torrents: Torrent[]; children?: ReactNode }) {
  const { t } = useI18n()
  const live = torrents.filter(isActive)
  const down = live.reduce((s, x) => s + x.down_speed, 0)
  const up = torrents.reduce((s, x) => s + x.up_speed, 0)
  const peers = live.reduce((s, x) => s + x.peers, 0)
  const ready = torrents.filter((x) => x.state === 'completed').length
  return (
    <div className="dlw-pulse">
      {live.length > 0 && (
        <dl className="dlw-pulse-stats">
          <div>
            <dt>{t('dlw.speed')}</dt>
            <dd>↓ {speedText(down)}</dd>
          </div>
          {up > 0 && (
            <div>
              <dt>{t('dlw.upload')}</dt>
              <dd>↑ {speedText(up)}</dd>
            </div>
          )}
          <div>
            <dt>{t('dlw.peers')}</dt>
            <dd>{peers}</dd>
          </div>
        </dl>
      )}
      {live.length === 0 && ready > 0 && (
        <p className="dlw-pulse-calm">
          <Icon name="check" size={15} />
          {t('dl.doneN', { n: ready })}
        </p>
      )}
      {children}
    </div>
  )
}

/** Nothing here yet: an empty screen with the two ways to fill it. */
export function DownloadEmpty({ onSearch, onAuto }: { onSearch: () => void; onAuto?: () => void }) {
  const { t } = useI18n()
  return (
    <section className="dlw-empty" aria-labelledby="dlw-empty-title">
      <div className="dlw-empty-art" aria-hidden="true">
        <span />
        <span />
        <span />
        <Icon name="download" size={34} />
      </div>
      <h2 id="dlw-empty-title">{t('dl.emptyTitle')}</h2>
      <p>{t('dl.emptyText')}</p>
      <div className="dlw-empty-actions">
        <button type="button" className="btn btn-primary" onClick={onSearch}>
          <Icon name="search" size={17} />
          {t('dl.tabSearch')}
        </button>
        {onAuto && (
          <button type="button" className="btn btn-glass" onClick={onAuto}>
            <Icon name="clock" size={17} />
            {t('dl.tabAuto')}
          </button>
        )}
      </div>
    </section>
  )
}
