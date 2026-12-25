import { memo, useId, useRef, useState } from 'react'
import type { KeyboardEvent } from 'react'
import { useI18n } from '../../i18n'
import type { Filter, Scan } from '../../lib/api'
import { usePhonePlayer } from '../../lib/platform'
import Icon from '../Icon'
import Sheet from '../Sheet'
import SourceList, { qualityKey, scanCount, sourceLang, sourceWords, type SourceItem, type SourceView, type TorrentGroup } from './SourceList'

type Props = {
  sniffer: boolean
  scan: Scan | undefined
  loading: boolean
  /** The saved filter of the automatic choice (set under Einstellungen, Wiedergabe). */
  filter: Filter
  /** The source on stage, else null. */
  playing: SourceItem | null
  /** True when the user picked the source by hand instead of letting Flimmer choose. */
  manual: boolean
  /** Name of a hand-picked source that failed for good; Flimmer chose again and says so. */
  fellBack?: string | null
  /** Provider id or `t:<infohash>`. */
  onPick: (key: string) => void
  /** The playing stream has stalled for a while (VideoPlayer's "slow source"). */
  slow: boolean
  onAuto: () => void
  onRescan: () => void
  onScanAll: () => void
  torrents: TorrentGroup
}

const VIEWS: SourceView[] = ['streams', 'torrents']

/** "Streams" and "Torrents" with their live counts; arrows, Home and End move between them. */
function SourceTabs({
  id,
  tab,
  onTab,
  counts,
  busy,
}: {
  id: string
  tab: SourceView
  onTab: (v: SourceView) => void
  counts: Record<SourceView, number>
  busy: Record<SourceView, boolean>
}) {
  const { t } = useI18n()
  const ref = useRef<HTMLDivElement>(null)
  const onKey = (e: KeyboardEvent) => {
    const other = tab === 'streams' ? 'torrents' : 'streams'
    const next: SourceView | null =
      e.key === 'ArrowRight' || e.key === 'ArrowLeft' ? other : e.key === 'Home' ? 'streams' : e.key === 'End' ? 'torrents' : null
    if (!next) return
    e.preventDefault()
    onTab(next)
    ref.current?.querySelector<HTMLElement>(`[data-view="${next}"]`)?.focus()
  }
  return (
    <div className="srct" role="tablist" aria-label={t('quelle.tabs')} ref={ref} onKeyDown={onKey}>
      {VIEWS.map((v) => (
        <button
          key={v}
          type="button"
          role="tab"
          id={`${id}-${v}`}
          data-view={v}
          aria-selected={tab === v}
          aria-controls={`${id}-panel`}
          tabIndex={tab === v ? 0 : -1}
          className="srct-tab"
          onClick={() => onTab(v)}
        >
          <span className="srct-name">{t(v === 'streams' ? 'quelle.tabStreams' : 'quelle.tabTorrents')}</span>
          {busy[v] && <span className="bars" aria-hidden="true" />}
          <span className="srct-n">{counts[v]}</span>
          {busy[v] && <span className="sr-only">{t('tor.searching')}</span>}
        </button>
      ))}
    </div>
  )
}

/** The card "Quelle" under the player: the source on stage told big, streams and torrents each on their own tab. */
function SourceCard(p: Props) {
  const { t } = useI18n()
  const id = useId()
  // The phone sheet has its own state: a window made narrow and wide again leaves the card's list as it was
  // (a sheet that closes, also through its history entry, no longer folds the list).
  const [sheet, setSheet] = useState(false)
  const phone = usePhonePlayer()
  const running = p.scan?.state === 'running'
  const count = scanCount(p.scan)
  const streams = (p.scan?.results ?? []).filter((r) => r.status === 'ok' && r.stream_id).length
  const torrentCount = p.torrents.results.length
  // Torrents only count as playable with a VPN route: without one the line names them as needing it.
  const torrentsPlay = !!p.torrents.vpn && p.torrents.vpn.route !== 'none'
  const sources = streams + (torrentsPlay ? torrentCount : 0)
  const searching = p.loading || running || (sources === 0 && p.torrents.loading)

  // A torrent on stage opens the card on "Torrents", a stream on "Streams"; in between the user's tab stays.
  // Without any stream the tab with something in it comes first, so count and list agree.
  const kind = p.playing?.kind ?? null
  const [tab, setTab] = useState<SourceView>(kind === 'torrent' ? 'torrents' : 'streams')
  const [tabPicked, setTabPicked] = useState(false)
  const [open, setOpen] = useState(false)
  const shownTab: SourceView = !kind && !tabPicked && streams === 0 && torrentCount > 0 && !running && !p.loading ? 'torrents' : tab
  const onTab = (v: SourceView) => {
    setTabPicked(true)
    setTab(v)
  }
  const [seenKind, setSeenKind] = useState(kind)
  if (kind !== seenKind) {
    setSeenKind(kind)
    if (kind) setTab(kind === 'torrent' ? 'torrents' : 'streams')
  }
  const counts = { streams, torrents: p.torrents.results.length }
  const busy = { streams: p.loading || running, torrents: p.torrents.loading }
  const tabs = <SourceTabs id={id} tab={shownTab} onTab={onTab} counts={counts} busy={busy} />

  let line: string
  if (p.playing) line = [...sourceWords(p.playing, p.filter, t), t(p.manual ? 'quelle.manual' : 'quelle.auto')].join(', ')
  else if (searching) line = t('quelle.searching')
  else if (sources > 0) line = t('scan.playable', { n: sources })
  else if (torrentCount > 0) line = t('quelle.torrentsNeedVpn', { n: torrentCount })
  else line = p.sniffer ? t('quelle.none') : t('scan.noChecked')

  if (phone) {
    // Phone: one row under the title, the same tabs and list in a sheet. A tap on a source plays it and closes the sheet.
    const words = p.playing ? sourceWords(p.playing, p.filter, t) : null
    const sub = p.fellBack
      ? t('quelle.fellBack', { name: p.fellBack })
      : words
      ? [words[words.length - 1], t(p.manual ? 'quelle.manual' : 'quelle.auto')].join(', ')
      : running && count.total > 0
        ? t('quelle.checked', { n: count.checked, total: count.total })
        : ''
    const close = () => setSheet(false)
    return (
      <div className="srcq">
        <button type="button" className="srcq-row" aria-haspopup="dialog" aria-expanded={sheet} onClick={() => setSheet(true)}>
          <span className="srcq-text">
            <span className={`srcq-line${words ? '' : ' is-idle'}`}>{words ? t('quelle.rowLine', { what: words.slice(0, -1).join(', ') }) : line}</span>
            {/* the second line keeps its height from the first render, so the row does not grow when sources arrive */}
            <span className="srcq-sub" aria-hidden={sub ? undefined : true}>
              {sub && !words && <span className="bars" aria-hidden="true" />}
              {sub || ' '}
            </span>
          </span>
          <Icon name="right" size={18} />
        </button>
        <Sheet open={sheet} onClose={close} title={t('quelle.choose')} className="srcs">
          {p.manual && (
            <button
              type="button"
              className="scan-auto srcs-auto"
              onClick={() => {
                p.onAuto()
                close()
              }}
            >
              <Icon name="bolt" size={16} />
              {t('quelle.backToAuto')}
            </button>
          )}
          {tabs}
          <div className="srcc-panel" role="tabpanel" id={`${id}-panel`} aria-labelledby={`${id}-${shownTab}`}>
            <SourceList
              view={shownTab}
              sniffer={p.sniffer}
              scan={p.scan}
              filter={p.filter}
              activeKey={p.playing?.key ?? null}
              onPick={(key) => {
                p.onPick(key)
                close()
              }}
              onScanAll={p.onScanAll}
              torrents={p.torrents}
            />
          </div>
          {p.sniffer && shownTab === 'streams' && (
            <button type="button" className="btn btn-glass srcs-again" onClick={p.onRescan} disabled={running}>
              <Icon name="refresh" size={16} />
              {t('quelle.again')}
            </button>
          )}
        </Sheet>
      </div>
    )
  }

  // Desktop: one line that says what plays. "Other source" opens the tabs and the list (one click switches).
  const pl = p.playing
  const here = !!pl && (pl.kind === 'torrent') === (shownTab === 'torrents')
  const h = pl ? (pl.kind === 'stream' ? pl.r.max_height : pl.r.release.height) : null
  const q = qualityKey(h)
  const lang = pl ? sourceLang(pl, p.filter, t) : null
  const share = count.total > 0 ? count.checked / count.total : 0

  return (
    <aside className={`srcc${running ? ' is-scanning' : ''}`} aria-label={t('quelle.title')}>
      <header className="srcc-head">
        <div className="srcc-brief">
          <h2 className="srcc-title">{t('quelle.title')}</h2>
          <p className="srcc-line">{pl ? [pl.kind === 'stream' ? pl.r.name : pl.r.name.replace(/[._]+/g, ' '), h ? `${h}p` : null, lang].filter(Boolean).join(', ') : line}</p>
        </div>
        {(pl || running || sources > 0 || torrentCount > 0 || p.sniffer) && (
          <button type="button" className="btn btn-glass srcc-open" aria-expanded={open} aria-controls={`${id}-more`} onClick={() => setOpen((o) => !o)}>
            {t(open ? 'player.sourceHide' : pl ? 'quelle.other' : 'quelle.choose')}
          </button>
        )}
      </header>
      {!open && p.slow && (
        <p className="srcc-slow" role="status">
          <strong>{t('vp.slowSource')}</strong>
          {t('quelle.slowPick')}
        </p>
      )}
      {!open && p.fellBack && !p.manual && (
        <p className="srcc-slow srcc-fellback" role="status">{t('quelle.fellBack', { name: p.fellBack })}</p>
      )}
      {open && (
      <div className="srcc-more" id={`${id}-more`}>
      {p.sniffer && (
        <button type="button" className="srcc-again" onClick={p.onRescan} disabled={running}>
          <Icon name="refresh" size={15} />
          {t('quelle.again')}
        </button>
      )}
      {tabs}
      <div className="srcc-panel" role="tabpanel" id={`${id}-panel`} aria-labelledby={`${id}-${shownTab}`}>
        {shownTab === 'streams' && running && count.total > 0 && (
          <div className="srcc-scan" role="status">
            <span className="srcc-meter" aria-hidden="true">
              <span style={{ transform: `scaleX(${share})` }} />
            </span>
            <span className="srcc-scan-text">{t('quelle.checked', { n: count.checked, total: count.total })}</span>
          </div>
        )}
        {pl && here && (
          <div className={`srcc-now${h && h >= 2160 ? ' is-4k' : ''}${p.slow ? ' is-slow' : ''}`}>
            <div className="srcc-now-main">
              <span className="qb qb-xl">{q ? t(q) : t('scan.unknownQuality')}</span>
              <span className="srcc-now-text">
                <span className="srcc-now-kicker">
                  <span className="srcc-dot" aria-hidden="true" />
                  {t('scan.live')}
                  <span className="srcc-now-how">{t(p.manual ? 'quelle.manual' : 'quelle.auto')}</span>
                </span>
                <span className="srcc-now-name" title={pl.r.name}>
                  {pl.kind === 'stream' ? pl.r.name : pl.r.name.replace(/[._]+/g, ' ')}
                </span>
                <span className="srcc-now-line">
                  {[t(pl.kind === 'stream' ? 'quelle.stream' : 'quelle.torrent'), h ? `${h}p` : null, lang]
                    .filter(Boolean)
                    .map((w) => (
                      <span key={w}>{w}</span>
                    ))}
                </span>
              </span>
            </div>
            {p.slow && (
              <p className="srcc-slow" role="status">
                <strong>{t('vp.slowSource')}</strong>
                {t('quelle.slowPick')}
              </p>
            )}
            {p.fellBack && !p.manual && (
              <p className="srcc-slow srcc-fellback" role="status">{t('quelle.fellBack', { name: p.fellBack })}</p>
            )}
            {p.manual && (
              <button type="button" className="srcc-auto" onClick={p.onAuto}>
                <Icon name="bolt" size={15} />
                {t('quelle.backToAuto')}
              </button>
            )}
          </div>
        )}
        {shownTab === 'streams' && !p.sniffer && !pl && <p className="scan-intro">{t('scan.introBrowser')}</p>}
        <SourceList
          view={shownTab}
          sniffer={p.sniffer}
          scan={p.scan}
          filter={p.filter}
          activeKey={pl?.key ?? null}
          onPick={p.onPick}
          onScanAll={p.onScanAll}
          torrents={p.torrents}
          hideCount
        />
      </div>
      </div>
      )}
    </aside>
  )
}

export default memo(SourceCard)
