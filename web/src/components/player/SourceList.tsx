import { memo, useId, useMemo, useState } from 'react'
import type { CSSProperties } from 'react'
import { Link } from 'react-router'
import { useI18n, type Key, type T } from '../../i18n'
import type { Filter, Scan, ScanResult } from '../../lib/api'
import { codeText } from '../../lib/errors'
import { formatBitrate, formatMs, langCode } from '../../lib/format'
import { fit, rank, torrentBeatsProvider } from '../../lib/pick'
import { usePrefs } from '../../lib/prefs'
import type { TorrentFilter, TorrentMode } from '../../lib/prefs'
import { torrentHasLang, type Torrent, type TorrentResult, type TorrentSearch, type Vpn } from '../../lib/torrents'
import Icon from '../Icon'
import { FilterBar, FilterEmpty } from '../TorrentFilters'
import { TorrentRow, VpnLine } from '../Torrents'

/** Torrents of this title and what the list needs to play, filter and download them. */
export type TorrentGroup = {
  results: TorrentResult[]
  /** The whole answer (facets, counts) for the filter bar. */
  data: TorrentSearch | undefined
  loading: boolean
  /** New filter counts are on the way. */
  busy: boolean
  filter: TorrentFilter
  mode: TorrentMode
  onFilter: (f: TorrentFilter) => void
  onMode: (m: TorrentMode) => void
  /** Torrents of the download list by infohash (their files are known). */
  known: ReadonlyMap<string, Torrent>
  error: unknown
  vpn: Vpn | undefined
  /** Infohashes already in the download list. */
  listed: ReadonlySet<string>
  onDownload: (r: TorrentResult) => void
  downloading: string | null
  downloadError: unknown
}

/** One playable source. `key` is the provider id or `t:<infohash>`, the same key the player page keeps. */
export type SourceItem = { key: string; kind: 'stream'; r: ScanResult } | { key: string; kind: 'torrent'; r: TorrentResult }

/** Rows under "Empfohlen" before "Alle anzeigen". */
const MORE_SHOWN = 4

/**
 * Streams and torrents in one order, best first. Both lists arrive ranked; a torrent moves ahead of the next
 * stream only when `torrentBeatsProvider` says so, and never two in a row, so the list stays mixed.
 */
export function mergeSources(ranked: ScanResult[], torrents: TorrentResult[], f: Filter, torrentsOk: boolean): SourceItem[] {
  const out: SourceItem[] = []
  let i = 0
  let j = 0
  let jumped = false
  while (i < ranked.length || j < torrents.length) {
    const p = ranked[i]
    const tr = j < torrents.length ? torrents[j] : undefined
    const wins =
      !!tr &&
      !!p &&
      !jumped &&
      torrentsOk &&
      torrentBeatsProvider(
        p,
        { height: tr.release.height, seeders: tr.seeders, belowMin: tr.below_min, cam: tr.release.cam, hasLang: torrentHasLang(tr.release, f.audio_lang) },
        f,
      )
    if (tr && (!p || wins)) {
      out.push({ key: `t:${tr.infohash}`, kind: 'torrent', r: tr })
      j += 1
      jumped = true
    } else if (p) {
      out.push({ key: p.provider_id, kind: 'stream', r: p })
      i += 1
      jumped = false
    }
  }
  return out
}

/** "4K", "Full HD", "HD", "SD" for a picture height. */
export function qualityKey(height: number | null): Key | null {
  if (!height) return null
  if (height >= 2160) return 'quelle.q4k'
  if (height >= 1080) return 'quelle.qFhd'
  if (height >= 720) return 'quelle.qHd'
  return 'quelle.qSd'
}

const LANG_NAMES: Record<string, Key> = { de: 'lang.de', en: 'lang.en' }

/** The audio language to name: the wanted one when the source has it, else what the source states. */
export function sourceLang(item: SourceItem, f: Filter, t: T): string | null {
  // "un", "und", "unk": the source does not know its language, which is nothing to show
  const codes = (
    item.kind === 'stream'
      ? [...new Set(item.r.audio.map((a) => langCode(a.lang)).filter((x): x is string => x !== null))].map((c) => c.toLowerCase())
      : item.r.release.languages
  ).filter((c) => !/^un/i.test(c))
  const has = item.kind === 'stream' ? fit(item.r, f).lang : torrentHasLang(item.r.release, f.audio_lang)
  if (f.audio_lang !== 'any' && has) return t(LANG_NAMES[f.audio_lang] ?? 'lang.en')
  const one = codes.length === 1 ? LANG_NAMES[codes[0] ?? ''] : undefined
  if (one) return t(one)
  return codes.length > 0 ? codes.slice(0, 3).join(' ').toUpperCase() : null
}

/** Short words for one source: quality, language, kind. The card joins them into its line. */
export function sourceWords(item: SourceItem, f: Filter, t: T): string[] {
  const q = qualityKey(item.kind === 'stream' ? item.r.max_height : item.r.release.height)
  return [q ? t(q) : t('scan.unknownQuality'), sourceLang(item, f, t), t(item.kind === 'stream' ? 'quelle.stream' : 'quelle.torrent')].filter(
    (x): x is string => !!x,
  )
}

/**
 * Providers through with their scan (not waiting, not loading). `pending`: providers a halted scan left out, and
 * those a stopped scan did not get to (`scan_cancelled`): both are "not checked yet", no failures.
 */
export function scanCount(scan: Scan | undefined): { checked: number; total: number; pending: number } {
  const results = scan?.results ?? []
  const open = results.filter((r) => r.status === 'pending' || r.status === 'running').length
  const cut = results.filter((r) => r.error_code === 'scan_cancelled').length
  const pending = scan?.state === 'paused' ? (scan.pending_count ?? open) + cut : scan?.state === 'running' ? 0 : cut
  return { checked: results.length - open, total: results.length, pending }
}

export type SourceListProps = {
  sniffer: boolean
  scan: Scan | undefined
  /** The saved filter of the automatic choice. */
  filter: Filter
  /** Source on stage: provider id or `t:<infohash>`. */
  activeKey: string | null
  onPick: (key: string) => void
  /** Goes on with a halted scan: every provider left. */
  onScanAll: () => void
  torrents: TorrentGroup
  /** The host already shows "n von m geprüft" (the card's head), so the list leaves it out. */
  hideCount?: boolean
}

/**
 * The one list of sources: "Empfohlen" (exactly once), up to four more, then "Alle anzeigen".
 * Stands on its own, so the desktop card and a phone sheet can both show it.
 */
function SourceList(p: SourceListProps) {
  const { t } = useI18n()
  const { hideFailed } = usePrefs()
  const g = p.torrents
  const results = p.scan?.results ?? []
  const scanned = p.scan?.results
  const torrentsOk = g.vpn?.route !== 'none'
  const items = useMemo(
    () => mergeSources(rank(scanned ?? [], p.filter), g.results, p.filter, torrentsOk),
    [scanned, p.filter, g.results, torrentsOk],
  )
  // "Alle anzeigen" belongs to one filter state: a changed filter starts short again.
  const sig = JSON.stringify([p.filter, g.filter, g.mode])
  const [allFor, setAllFor] = useState<string | null>(null)
  const [tools, setTools] = useState(false)
  const all = allFor === sig
  const running = p.scan?.state === 'running'
  const count = scanCount(p.scan)
  const failed = results.filter((r) => (r.status === 'no_stream' || r.status === 'error') && r.error_code !== 'scan_cancelled')

  const first = items[0]
  const rest = items.slice(1)
  const shown = all ? rest : rest.filter((x, i) => i < MORE_SHOWN || x.key === p.activeKey)
  const hidden = rest.length - shown.length
  const canMore = !all && (hidden > 0 || count.pending > 0)
  const showAll = () => {
    setAllFor(sig)
    setTools(true)
    if (count.pending > 0) p.onScanAll()
  }
  const anyTorrent = (first?.kind === 'torrent' ? 1 : 0) + shown.filter((x) => x.kind === 'torrent').length > 0
  const anyListed = g.results.some((r) => g.listed.has(r.infohash))
  const filtered = !g.error && !!g.data && g.data.total > 0
  const style = { '--srcl-torrent': JSON.stringify(t('quelle.torrent')) } as CSSProperties

  const row = (x: SourceItem) =>
    x.kind === 'stream' ? (
      <StreamRow key={x.key} item={x} filter={p.filter} active={x.key === p.activeKey} onPick={p.onPick} />
    ) : (
      <TorrentRow
        key={x.key}
        r={x.r}
        filter={p.filter}
        known={g.known.get(x.r.infohash)}
        active={x.key === p.activeKey}
        best={false}
        inList={g.listed.has(x.r.infohash) || g.downloading === x.r.infohash}
        onPlay={() => p.onPick(x.key)}
        onDownload={() => g.onDownload(x.r)}
      />
    )

  return (
    <div className="srcl" style={style}>
      {anyTorrent && <VpnLine vpn={g.vpn} />}
      {first ? (
        <>
          <p className="srcl-head">
            <span className="tag srcl-rec">{t('quelle.recommended')}</span>
          </p>
          <ol className="srcl-rows">{row(first)}</ol>
          {shown.length > 0 && (
            <>
              <p className="srcl-head">{t('quelle.more')}</p>
              <ol className={`srcl-rows${all ? ' scan-list tlist' : ''}`}>{shown.map(row)}</ol>
            </>
          )}
        </>
      ) : (
        <p className="scan-empty">
          {!p.scan
            ? t('scan.loadingList')
            : running
              ? t('scan.noneYet')
              : results.length === 0 && g.loading
                ? t('scan.startsSoon')
                : p.sniffer
                  ? t('quelle.none')
                  : t('scan.noChecked')}
        </p>
      )}

      {running && count.total > 0 && !p.hideCount && (
        <p className="scan-waiting" role="status">
          <span className="bars" aria-hidden="true" />
          {t('quelle.checked', { n: count.checked, total: count.total })}
        </p>
      )}
      {!running && count.pending > 0 && <p className="srcl-note">{t('quelle.pending', { n: count.pending })}</p>}
      {g.loading && !running && (
        <p className="scan-waiting" role="status">
          <span className="bars" aria-hidden="true" />
          {t('tor.searching')}
        </p>
      )}
      {canMore && (
        <button type="button" className="tgroup-more srcl-all" onClick={showAll}>
          {t('quelle.showAll')}
          <Icon name="down" size={14} />
        </button>
      )}

      {tools && filtered && <FilterBar data={g.data} busy={g.busy} filter={g.filter} mode={g.mode} onFilter={g.onFilter} onMode={g.onMode} compact />}
      {tools && filtered && g.data && g.results.length === 0 && !g.loading && <FilterEmpty data={g.data} filter={g.filter} onFilter={g.onFilter} />}
      {!!g.downloadError && (
        <p className="field-error" role="alert">
          {t('tor.downloadFailed')}
        </p>
      )}
      {anyListed && (
        <Link to="/downloads" className="tgroup-link">
          <Icon name="download" size={15} />
          {t('tor.toDownloads')}
        </Link>
      )}

      {failed.length > 0 && !hideFailed && !canMore && (
        <details className="scan-failed">
          <summary>
            {t('scan.failed', { n: failed.length })}
            <Icon name="down" size={14} />
          </summary>
          <ul>
            {failed.map((r) => (
              <li key={r.provider_id} className={`source is-${r.error_code === 'title_missing' || r.error_code === 'scan_cancelled' ? 'no_stream' : r.status}`}>
                <span className="source-name">{r.name}</span>
                <span className="fact">{failText(r, t)}</span>
              </li>
            ))}
          </ul>
        </details>
      )}
    </div>
  )
}

export default memo(SourceList)

/** A row is drawn again only when its own scan result, the filter or its "plays now" mark changed. */
const StreamRow = memo(
  StreamRowBase,
  (a, z) => a.item.r === z.item.r && a.filter === z.filter && a.active === z.active && a.onPick === z.onPick,
)

/** Why a provider has no stream. A missing title and a stopped search are no errors. */
function failText(r: ScanResult, t: T): string {
  if (r.error_code === 'title_missing') return t('quelle.titleMissing')
  if (r.error_code === 'scan_cancelled') return t('quelle.cancelled')
  if (r.status === 'no_stream') return t('scan.nothing')
  if (r.error_code === 'expired') return t('player.expired')
  return codeText(r.error_code ?? 'scan_failed')
}

/** One stream: quality in words, language, the kind; the provider's name small below. Technical facts fold out. */
function StreamRowBase({
  item,
  filter,
  active,
  onPick,
}: {
  item: SourceItem & { kind: 'stream' }
  filter: Filter
  active: boolean
  onPick: (key: string) => void
}) {
  const { t } = useI18n()
  const [open, setOpen] = useState(false)
  const id = useId()
  const r = item.r
  const f = fit(r, filter)
  const q = qualityKey(r.max_height)
  const lang = sourceLang(item, filter, t)
  const codes = [...new Set(r.audio.map((a) => langCode(a.lang)).filter((x): x is string => x !== null))].filter(
    (c) => !/^un/i.test(c),
  )
  const facts: [string, string][] = []
  const bitrate = formatBitrate(r.max_bandwidth)
  const ms = formatMs(r.ms)
  if (bitrate) facts.push([t('quelle.dBitrate'), bitrate])
  if (ms) facts.push([t('quelle.dAnswer'), ms])
  if (codes.length > 0) facts.push([t('quelle.dAudio'), codes.join(' ')])
  facts.push([t('quelle.dSubs'), r.subtitles.length > 0 ? String(r.subtitles.length) : t('quelle.dNone')])
  return (
    <li className={`srow${active ? ' is-active' : ''}${f.height && f.lang ? '' : ' is-off'}`}>
      <div className="srow-line">
        <button type="button" className="srow-main" aria-pressed={active} aria-label={t('quelle.pickLabel', { name: r.name })} onClick={() => onPick(item.key)}>
          <span className="srow-top">
            <span className={`srow-q${f.height ? '' : ' is-miss'}${(r.max_height ?? 0) >= 2160 ? ' is-4k' : ''}`}>
              {q ? t(q) : t('scan.unknownQuality')}
              {r.max_height ? <small>{r.max_height}p</small> : null}
            </span>
            {lang && <span className={`srow-lang${f.lang ? '' : ' is-miss'}`}>{lang}</span>}
            <span className="srcl-kind">{t('quelle.stream')}</span>
            {active && (
              <span className="tag tag-live">
                <span className="bars" aria-hidden="true" />
                {t('scan.live')}
              </span>
            )}
          </span>
          <span className="srow-name">{r.name}</span>
        </button>
        <button
          type="button"
          className="srow-details"
          aria-expanded={open}
          aria-controls={id}
          aria-label={t('quelle.detailsFor', { name: r.name })}
          onClick={() => setOpen((o) => !o)}
        >
          {t('common.details')}
        </button>
      </div>
      {open && (
        <dl className="srow-more" id={id}>
          {facts.map(([k, v]) => (
            <div key={k}>
              <dt>{k}</dt>
              <dd>{v}</dd>
            </div>
          ))}
        </dl>
      )}
    </li>
  )
}
