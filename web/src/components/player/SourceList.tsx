import { memo, useId, useMemo, useState } from 'react'
import { Link } from 'react-router'
import { useI18n, type Key, type T } from '../../i18n'
import { useQuery } from '@tanstack/react-query'
import { api, type Filter, type Scan, type ScanResult } from '../../lib/api'
import NoSources from '../NoSources'
import { codeText } from '../../lib/errors'
import { formatBitrate, formatMs, langCode } from '../../lib/format'
import { fit } from '../../lib/pick'
import { rankSources, useNoAds } from './rank'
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

/** The card's two tabs: provider streams and torrents. */
export type SourceView = 'streams' | 'torrents'

/** Rows under "Empfohlen" before "Alle anzeigen". */
const MORE_SHOWN = 4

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
  /** Which tab the list fills: provider streams or torrents. */
  view: SourceView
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
 * The list of one tab. Streams: "Empfohlen" (exactly once), up to four more, then "Alle anzeigen".
 * Torrents: the VPN line, the filter bar, five rows, then "Alle anzeigen"; a torrent only ever starts by its button.
 * Stands on its own, so the desktop card and a phone sheet can both show it.
 */
function SourceList(p: SourceListProps) {
  const { t } = useI18n()
  const { hideFailed } = usePrefs()
  const noAds = useNoAds()
  const g = p.torrents
  const torrents = p.view === 'torrents'
  const results = p.scan?.results ?? []
  const scanned = p.scan?.results
  const items = useMemo<SourceItem[]>(
    () =>
      torrents
        ? g.results.map((r) => ({ key: `t:${r.infohash}`, kind: 'torrent', r }))
        : rankSources(scanned ?? [], p.filter, noAds).map((r) => ({ key: r.provider_id, kind: 'stream', r })),
    [torrents, scanned, p.filter, noAds, g.results],
  )
  // "Alle anzeigen" belongs to one tab and one filter state: a changed filter starts short again.
  const sig = JSON.stringify([p.filter, g.filter, g.mode])
  const [allFor, setAllFor] = useState<Partial<Record<SourceView, string>>>({})
  const all = allFor[p.view] === sig
  const running = p.scan?.state === 'running'
  const count = scanCount(p.scan)
  const failed = results.filter((r) => (r.status === 'no_stream' || r.status === 'error') && r.error_code !== 'scan_cancelled')

  const first = torrents ? undefined : items[0]
  const rest = torrents ? items : items.slice(1)
  const room = torrents ? MORE_SHOWN + 1 : MORE_SHOWN
  const shown = all ? rest : rest.filter((x, i) => i < room || x.key === p.activeKey)
  const hidden = rest.length - shown.length
  const pending = torrents ? 0 : count.pending
  const canMore = !all && (hidden > 0 || pending > 0)
  const showAll = () => {
    setAllFor((a) => ({ ...a, [p.view]: sig }))
    if (pending > 0) p.onScanAll()
  }
  // Flimmer ships without sources: no stream extension means an empty scan; the notice leads to the marketplace.
  const providers = useQuery({ queryKey: ['providers'], queryFn: api.providers, retry: false, staleTime: 60_000 })
  const noStream = !running && (!!p.scan?.no_sources || providers.data?.length === 0)
  const anyListed = g.results.some((r) => g.listed.has(r.infohash))
  const filtered = !g.error && !!g.data && g.data.total > 0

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
  // Open again folds back to the short list; what a resumed scan found stays.
  const showLess = () => setAllFor((a) => ({ ...a, [p.view]: undefined }))
  const canLess = all && rest.length > room
  const more = canMore ? (
    <button type="button" className="tgroup-more srcl-all" aria-expanded={false} onClick={showAll}>
      {t('quelle.showAll')}
      <Icon name="down" size={14} />
    </button>
  ) : canLess ? (
    <button type="button" className="tgroup-more srcl-all is-open" aria-expanded={true} onClick={showLess}>
      {t('quelle.showLess')}
      <Icon name="down" size={14} />
    </button>
  ) : null

  if (torrents) {
    return (
      <div className="srcl">
        {items.length > 0 && <VpnLine vpn={g.vpn} />}
        {filtered && <FilterBar data={g.data} busy={g.busy} filter={g.filter} mode={g.mode} onFilter={g.onFilter} onMode={g.onMode} compact />}
        {shown.length > 0 ? (
          <ol className="srcl-rows">{shown.map(row)}</ol>
        ) : g.loading ? null : filtered && g.data ? (
          <FilterEmpty data={g.data} filter={g.filter} onFilter={g.onFilter} />
        ) : g.data?.no_sources ? (
          <NoSources kind="torrent" compact />
        ) : (
          <p className="scan-empty">{g.error ? t('quelle.torrentsFailed') : t('tor.none')}</p>
        )}
        {g.loading && (
          <p className="scan-waiting" role="status">
            <span className="bars" aria-hidden="true" />
            {t('tor.searching')}
          </p>
        )}
        {more}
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
      </div>
    )
  }

  return (
    <div className="srcl">
      {first ? (
        <>
          <p className="srcl-head">
            <span className="tag srcl-rec">{t('quelle.recommended')}</span>
          </p>
          <ol className="srcl-rows">{row(first)}</ol>
          {shown.length > 0 && (
            <>
              <p className="srcl-head">{t('quelle.more')}</p>
              <ol className="srcl-rows">{shown.map(row)}</ol>
            </>
          )}
        </>
      ) : noStream ? (
        <NoSources kind="stream" compact />
      ) : (
        <p className="scan-empty">
          {!p.scan ? t('scan.loadingList') : running ? t('scan.noneYet') : p.sniffer ? t('quelle.none') : t('scan.noChecked')}
        </p>
      )}

      {running && count.total > 0 && !p.hideCount && (
        <p className="scan-waiting" role="status">
          <span className="bars" aria-hidden="true" />
          {t('quelle.checked', { n: count.checked, total: count.total })}
        </p>
      )}
      {!running && count.pending > 0 && <p className="srcl-note">{t('quelle.pending', { n: count.pending })}</p>}
      {more}

      {!torrents && failed.map((r) =>
        r.error_code === 'manual_film_page' && r.film_page?.startsWith('https://www.kellerkino.com/') ? (
          <a
            key={r.provider_id}
            className="tgroup-more srcl-all"
            href={r.film_page}
            target="_blank"
            rel="noopener noreferrer"
            aria-label={r.name + ' · ' + t('quelle.filmPage')}
          >
            {r.name} · {t('quelle.filmPage')} ↗
          </a>
        ) : null,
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
  if (r.error_code === 'scan_timeout') return t('quelle.timeout')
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
