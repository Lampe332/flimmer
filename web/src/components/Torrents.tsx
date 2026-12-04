import { useRole } from '../lib/session'
import { useEffect, useId, useRef, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { Link } from 'react-router'
import { useI18n } from '../i18n'
import type { Filter } from '../lib/api'
import { formatHeight } from '../lib/format'
import { useIsPhone, useIsTablet } from '../lib/platform'
import {
  formatBytes,
  likelyDirect,
  refreshTorrents,
  useSourceNames,
  torrentApi,
  torrentFit,
  useTorrents,
  vpnProblem,
  type Torrent,
  type TorrentResult,
  type Vpn,
} from '../lib/torrents'
import Icon from './Icon'
import Sheet from './Sheet'
import { valueLabel } from './TorrentFilters'
import { locale } from '../lib/format'

type RowProps = {
  r: TorrentResult
  filter?: Filter
  /** This torrent plays right now. */
  active?: boolean
  /** The automatic choice would take this one. */
  best?: boolean
  /** Already in the download list. */
  inList?: boolean
  /** The same torrent in the download list (its files are known then). */
  known?: Torrent
  onPlay?: () => void
  onDownload?: () => void
}

/** Release name without the advertising prefix many uploads carry ("www.example.org - ", "[ www.site.com ] "). */
function cleanName(name: string): string {
  const cleaned = name
    .replace(/^\s*\[\s*(www[\s.])?[\w-]+([\s.][\w-]+)*[\s.](org|com|net|to|cc|me|info|io|tv|ws|nl)\s*\]\s*[-–]?\s*/i, '')
    .replace(/^\s*(www[\s.])?[\w-]+[\s.](org|com|net|to|cc|me|info|io|tv|ws|nl)\s+[-–]\s+/i, '')
  return cleaned.trim() || name
}

const DOTS = (
  <svg width="18" height="18" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
    <circle cx="12" cy="5" r="1.9" />
    <circle cx="12" cy="12" r="1.9" />
    <circle cx="12" cy="19" r="1.9" />
  </svg>
)

/** Seeders from which a torrent is said to start fast, and below which it is said to start slowly. */
const FAST_SEEDS = 25
const SLOW_SEEDS = 10

/**
 * One torrent as one tap target: quality as a word, language, size and how fast it starts; the release name small below.
 * Everything technical (codec, HDR, indexer, seeders) lives in "Details", reached through the one "more" button.
 */
export function TorrentRow({ r, filter, active, inList, known, onPlay, onDownload }: RowProps) {
  const { t } = useI18n()
  // tablets take the sheet as well (from the right in landscape)
  const tablet = useIsTablet()
  const phone = useIsPhone() || tablet
  const [open, setOpen] = useState(false)
  const [menu, setMenu] = useState<{ top?: number; bottom?: number; right: number } | null>(null)
  const moreRef = useRef<HTMLButtonElement>(null)
  const detailsId = useId()
  const fit = filter ? torrentFit(r, filter) : { height: true, lang: true }
  const off = !(fit.height && fit.lang)
  const rel = r.release
  const h = rel.height
  const quality = h ? t(h >= 2160 ? 'quelle.q4k' : h >= 1080 ? 'quelle.qFhd' : h >= 720 ? 'quelle.qHd' : 'quelle.qSd') : t('scan.unknownQuality')
  const lang = rel.languages
    .slice(0, 2)
    .map((l) => valueLabel('language', l, t))
    .join(', ')
  const speed = r.seeders_unknown && r.seeders === 0 ? null : r.seeders >= FAST_SEEDS ? 'fast' : r.seeders < SLOW_SEEDS ? 'slow' : null
  const closeMenu = () => setMenu(null)
  // PC menu: closes on a click elsewhere, Escape, scrolling and resizing (it is placed once, next to its button).
  const menuOpen = !!menu && !phone
  useEffect(() => {
    if (!menuOpen) return
    const away = (e: Event) => {
      if (!(e.target instanceof Element && e.target.closest('.trow-menu, .trow-more'))) setMenu(null)
    }
    const key = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return
      setMenu(null)
      moreRef.current?.focus()
    }
    const gone = () => setMenu(null)
    document.addEventListener('pointerdown', away)
    document.addEventListener('keydown', key)
    window.addEventListener('scroll', gone, true)
    window.addEventListener('resize', gone)
    return () => {
      document.removeEventListener('pointerdown', away)
      document.removeEventListener('keydown', key)
      window.removeEventListener('scroll', gone, true)
      window.removeEventListener('resize', gone)
    }
  }, [menuOpen])
  const toggleMenu = () => {
    const b = moreRef.current?.getBoundingClientRect()
    if (menu || !b) return setMenu(null)
    const right = Math.max(8, window.innerWidth - b.right)
    setMenu(b.bottom + 120 > window.innerHeight ? { right, bottom: window.innerHeight - b.top + 4 } : { right, top: b.bottom + 4 })
  }
  const items = (cls: string, role?: 'menuitem') => (
    <>
      {onDownload && (
        <button
          type="button"
          role={role}
          className={cls}
          disabled={inList}
          onClick={() => {
            closeMenu()
            onDownload()
          }}
        >
          <Icon name={inList ? 'check' : 'download'} size={17} />
          <span className="sheet-option-label">{inList ? t('tor.inList') : t('tor.download')}</span>
        </button>
      )}
      <button
        type="button"
        role={role}
        className={cls}
        aria-expanded={open}
        onClick={() => {
          closeMenu()
          setOpen((o) => !o)
        }}
      >
        <Icon name="info" size={17} />
        <span className="sheet-option-label">{open ? t('td.hide') : t('common.details')}</span>
      </button>
    </>
  )
  const info = (
    <span className="trow-info">
      <span className="trow-top">
        <span className={'trow-q' + (fit.height ? '' : ' is-miss') + ((r.release.height ?? 0) >= 2160 ? ' is-4k' : '')}>{quality}</span>
        {lang && <span className={'trow-lang' + (fit.lang ? '' : ' is-miss')}>{lang}</span>}
        <span className="trow-num">{formatBytes(r.size)}</span>
        {!(r.seeders_unknown && r.seeders === 0) && (
          <span className={'trow-seeds' + (r.seeders < SLOW_SEEDS ? ' is-low' : '')}>{t('tor.seedsShort', { n: r.seeders.toLocaleString(locale()) })}</span>
        )}
        <span className="trow-br" aria-hidden="true" />
        {speed && <span className={'trow-speed is-' + speed}>{t(speed === 'fast' ? 'tor.fastStart' : 'tor.slowStart')}</span>}
        {active ? (
          <span className="trow-tag">
            <span className="tag tag-live">
              <span className="bars" aria-hidden="true" />
              {t('scan.live')}
            </span>
          </span>
        ) : off ? (
          <span className="trow-tag">
            <span className="tag tag-dim">{t('scan.offFilter')}</span>
          </span>
        ) : null}
      </span>
      <span className="trow-name" title={r.name}>
        {cleanName(r.name)}
      </span>
    </span>
  )
  return (
    <li className={'trow' + (active ? ' is-active' : '') + (off ? ' is-off' : '') + (open ? ' is-open' : '')}>
      <div className="trow-line">
        {onPlay ? (
          <button type="button" className="trow-main" aria-pressed={active} aria-label={t('tor.playLabel', { name: r.name })} onClick={onPlay}>
            {info}
          </button>
        ) : (
          <div className="trow-main">{info}</div>
        )}
        <button
          ref={moreRef}
          type="button"
          className="icon-btn trow-more"
          aria-haspopup={phone ? 'dialog' : 'menu'}
          aria-expanded={!!menu}
          aria-label={t('tor.moreLabel', { name: cleanName(r.name) })}
          onClick={phone ? () => setMenu((m) => (m ? null : { right: 0 })) : toggleMenu}
        >
          {DOTS}
        </button>
      </div>
      {phone ? (
        <Sheet open={!!menu} onClose={closeMenu} title={quality + ' · ' + formatBytes(r.size)}>
          {items('sheet-option')}
        </Sheet>
      ) : (
        menu &&
        createPortal(
          <div className="trow-menu" role="menu" style={{ top: menu.top, bottom: menu.bottom, right: menu.right }}>
            {items('trow-menu-item', 'menuitem')}
          </div>,
          document.body,
        )
      )}
      {open && <TorrentDetails id={detailsId} r={r} known={known} />}
    </li>
  )
}

/** Everything the release name and the sources tell, plus the files once the torrent is known. */
function TorrentDetails({ id, r, known }: { id: string; r: TorrentResult; known?: Torrent }) {
  const sourceName = useSourceNames()
  const { t } = useI18n()
  const rel = r.release
  const yes = (v: boolean, label: string) => (v ? label : null)
  const flags = [
    yes(rel.dual, t('td.flagDual')),
    rel.dub && t('td.dub', { kind: rel.dub }),
    yes(rel.proper, t('td.flagProper')),
    yes(rel.repack, t('td.flagRepack')),
    yes(rel['3d'], t('td.flag3d')),
    rel.edition,
    yes(rel.cam, t('td.flagCam')),
    yes(likelyDirect(r), t('tor.direct')),
  ].filter(Boolean)
  const episode =
    rel.season !== null
      ? rel.episode !== null
        ? `S${String(rel.season).padStart(2, '0')}E${String(rel.episode).padStart(2, '0')}`
        : t('tor.seasonN', { n: rel.season })
      : null
  const rows: [string, ReactNode][] = [
    [t('tf.quality'), formatHeight(rel.height) ?? t('tf.unknown')],
    [t('tf.source'), rel.source ?? t('tf.unknown')],
    [t('tf.codec'), [rel.codec, rel.bit_depth && t('td.bitDepth', { n: rel.bit_depth })].filter(Boolean).join(' · ') || t('tf.unknown')],
    [t('tf.hdr'), rel.hdr_all.length > 0 ? rel.hdr_all.join(' · ') : t('td.sdr')],
    [t('tf.audio'), [rel.audio, rel.channels].filter(Boolean).join(' · ') || t('tf.unknown')],
    [t('tf.language'), rel.languages.length > 0 ? rel.languages.map((l) => valueLabel('language', l, t)).join(', ') : t('tf.langNone')],
    [t('tf.subs'), rel.subtitles.length > 0 ? rel.subtitles.join(', ') : '–'],
    [t('tf.group'), rel.group ?? '–'],
  ]
  if (episode) rows.push([t('td.episode'), rel.pack ? `${episode} (${t('tor.pack')})` : episode])
  if (rel.year) rows.push([t('td.year'), String(rel.year)])
  if (flags.length > 0) rows.push([t('td.flags'), flags.join(' · ')])
  rows.push(
    [t('td.size'), formatBytes(r.size)],
    [
      t('tf.sources'),
      r.seeders_unknown && r.seeders === 0
        ? t('td.seedsUnknown')
        : r.sources.length > 1
          ? t('td.seedsSum', { n: r.seeders, max: r.seeders_max })
          : r.seeders.toLocaleString(locale()),
    ],
    [t('td.leechers'), r.leechers.toLocaleString(locale())],
  )
  if (r.age_days !== null) rows.push([t('td.age'), t('td.ageDays', { n: r.age_days })])
  rows.push(
    [t('td.sources'), r.sources.map(sourceName).join(', ')],
    [t('td.trackers'), String(r.trackers.length)],
    [t('td.hash'), <code key="h">{r.infohash}</code>],
  )
  const files = known?.files ?? []
  return (
    <div className="tdetails" id={id}>
      <p className="tdetails-name">{r.name}</p>
      <dl className="tdetails-grid">
        {rows.map(([k, v]) => (
          <div key={k}>
            <dt>{k}</dt>
            <dd>{v}</dd>
          </div>
        ))}
      </dl>
      <p className="tdetails-sub">{t('td.files')}</p>
      {files.length > 0 ? (
        <ul className="tdetails-files">
          {files.map((f) => (
            <li key={f.index} className={f.index === r.file_index ? 'is-wanted' : undefined}>
              <span className="tdetails-file" title={f.name}>
                {f.name}
              </span>
              <span>{formatBytes(f.size)}</span>
            </li>
          ))}
        </ul>
      ) : (
        <p className="field-hint">{r.file_index !== null ? t('td.filesLaterIndex', { n: r.file_index + 1 }) : t('td.filesLater')}</p>
      )}
    </div>
  )
}

/** Small shield while the tunnel is up: "VPN · NL". Nothing otherwise, unless `always`. */
export function VpnBadge({ vpn, always }: { vpn: Vpn | undefined; always?: boolean }) {
  const { t } = useI18n()
  if (!vpn) return null
  // Without VPN (allowed by the user): always visible, in the warning colour, whether or not a torrent runs.
  if (vpn.state !== 'blocked' && (vpn.direct || vpn.route === 'direct')) {
    const where = vpn.state === 'up' && vpn.country ? t('direct.badgeIn', { country: vpn.country }) : t('direct.badgeTitle')
    return (
      <span className="vpn-badge is-direct" title={where} role="status">
        <Icon name="warn" size={15} stroke={2} />
        <span>{t('direct.badge')}</span>
        <span className="sr-only">{where}</span>
      </span>
    )
  }
  if (vpn.state === 'up') {
    const where = vpn.country ? t('vpn.upIn', { country: vpn.country }) : t('vpn.up')
    return (
      <span className="vpn-badge is-up" title={where} role="status">
        <Icon name="shield" size={15} stroke={2} />
        <span>{vpn.country ? `VPN · ${vpn.country}` : 'VPN'}</span>
        <span className="sr-only">{where}</span>
      </span>
    )
  }
  if (vpn.state === 'connecting')
    return (
      <span className="vpn-badge is-connecting" role="status">
        <span className="bars" aria-hidden="true" />
        {t('vpn.connecting')}
      </span>
    )
  if (!always) return null
  const problem = vpnProblem(vpn)
  if (problem) return <VpnProblemBadge vpn={vpn} title={t(problem.title)} />
  return (
    <span className="vpn-badge" title={t('vpn.downHint')}>
      <Icon name="shield" size={15} stroke={2} />
      {t('vpn.down')}
    </span>
  )
}

/** "VPN-Problem" as a button: a tap shows the reason and the way out right below it. */
function VpnProblemBadge({ vpn, title }: { vpn: Vpn; title: string }) {
  const { t } = useI18n()
  const [open, setOpen] = useState(false)
  return (
    <span className="vpn-badge-wrap">
      <button type="button" className="vpn-badge is-problem" aria-expanded={open} title={title} onClick={() => setOpen((o) => !o)}>
        <Icon name="shield" size={15} stroke={2} />
        {t('vpn.problemShort')}
        <Icon name="down" size={13} stroke={2} />
      </button>
      {open && (
        <div className="vpn-pop" onClick={(e) => (e.target as HTMLElement).closest('a') && setOpen(false)}>
          <VpnNotice vpn={vpn} compact />
        </div>
      )}
    </span>
  )
}

/** A torrent was refused because no VPN is set up: say so and lead straight to the setup. */
export function NeedsVpn() {
  const { t } = useI18n()
  return (
    <div className="vpn-notice" role="alert">
      <Icon name="shield" size={18} />
      <div>
        <p className="vpn-notice-title">{t('vpn.missingTitle')}</p>
        <p>{t('direct.needsVpn')}</p>
        <Link to="/downloads?tab=einstellungen" className="btn btn-primary vpn-notice-btn">
          {t('vpn.setup')}
        </Link>
      </div>
    </div>
  )
}

/** The VPN problem as one line above a list: what is wrong and the way to fix it. */
export function VpnLine({ vpn }: { vpn: Vpn | undefined }) {
  const { t } = useI18n()
  const problem = vpnProblem(vpn)
  if (!problem) return null
  return (
    <p className="vpn-line" role="status">
      <Icon name="shield" size={15} />
      <span>{t('vpn.lineNeeded', { problem: t(problem.title) })}</span>
      <Link to="/downloads?tab=einstellungen">{t('vpn.setup')}</Link>
    </p>
  )
}

/** The header shield, fed by the shared torrent poll. */
export function HeaderVpn() {
  const q = useTorrents()
  return <VpnBadge vpn={q.data?.vpn} />
}

/** Friendly box when the tunnel cannot work: config missing, kill switch, Proton app blocking the handshake. */
export function VpnNotice({ vpn, compact, noLink }: { vpn: Vpn | undefined; compact?: boolean; noLink?: boolean }) {
  const { t } = useI18n()
  const qc = useQueryClient()
  const release = useMutation({ mutationFn: torrentApi.vpnRelease, onSuccess: () => refreshTorrents(qc) })
  const device = useRole() === 'device'
  const problem = vpnProblem(vpn)
  if (!problem) return null
  return (
    <div className={`vpn-notice${compact ? ' is-compact' : ''}`} role="alert">
      <Icon name="shield" size={18} />
      <div>
        <p className="vpn-notice-title">{t(problem.title)}</p>
        <p>{t(problem.text)}</p>
        {vpn?.state === 'blocked' ? (
          <button type="button" className="btn btn-glass vpn-notice-btn" onClick={() => release.mutate()} disabled={release.isPending || device}>
            {t('vpn.release')}
          </button>
        ) : (
          problem.title === 'vpn.missingTitle' &&
          !noLink && (
            <Link to="/downloads?tab=einstellungen" className="btn btn-primary vpn-notice-btn">
              {t('vpn.setup')}
            </Link>
          )
        )}
      </div>
    </div>
  )
}
