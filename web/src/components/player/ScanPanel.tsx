import { memo, useId, useState } from 'react'
import { useI18n } from '../../i18n'
import type { Filter, Scan } from '../../lib/api'
import { usePhonePlayer } from '../../lib/platform'
import Icon from '../Icon'
import Sheet from '../Sheet'
import SourceList, { qualityKey, scanCount, sourceLang, sourceWords, type SourceItem, type TorrentGroup } from './SourceList'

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
  /** Provider id or `t:<infohash>`. */
  onPick: (key: string) => void
  onAuto: () => void
  onRescan: () => void
  onScanAll: () => void
  torrents: TorrentGroup
}

/** The card "Quelle" next to the player: one line about the source on stage, the list behind "Andere Quelle". */
function SourceCard(p: Props) {
  const { t } = useI18n()
  // the list stands open on wide screens: which source plays and what else there is, at one glance
  const [open, setOpen] = useState(true)
  // The phone sheet has its own state: a window made narrow and wide again leaves the card's list as it was
  // (a sheet that closes, also through its history entry, no longer folds the list).
  const [sheet, setSheet] = useState(false)
  const listId = useId()
  const phone = usePhonePlayer()
  const running = p.scan?.state === 'running'
  const count = scanCount(p.scan)
  const sources = (p.scan?.results ?? []).filter((r) => r.status === 'ok' && r.stream_id).length + p.torrents.results.length
  const searching = p.loading || running || (sources === 0 && p.torrents.loading)

  let line: string
  if (p.playing) line = [...sourceWords(p.playing, p.filter, t), t(p.manual ? 'quelle.manual' : 'quelle.auto')].join(', ')
  else if (searching) line = t('quelle.searching')
  else if (sources > 0) line = t('scan.playable', { n: sources })
  else line = p.sniffer ? t('quelle.none') : t('scan.noChecked')

  if (phone) {
    // Phone: one row under the title, the same list in a sheet. A tap on a source plays it and closes the sheet.
    const words = p.playing ? sourceWords(p.playing, p.filter, t) : null
    const sub = words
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
              {sub || ' '}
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
          <SourceList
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
          {p.sniffer && (
            <button type="button" className="btn btn-glass srcs-again" onClick={p.onRescan} disabled={running}>
              <Icon name="refresh" size={16} />
              {t('quelle.again')}
            </button>
          )}
        </Sheet>
      </div>
    )
  }

  // The source on stage, told big: its quality as a badge (4K lit), language and kind, the provider small.
  const pl = p.playing
  const h = pl ? (pl.kind === 'stream' ? pl.r.max_height : pl.r.release.height) : null
  const q = qualityKey(h)
  const lang = pl ? sourceLang(pl, p.filter, t) : null
  const share = count.total > 0 ? count.checked / count.total : 0

  return (
    <aside className={`scan srcc${running ? ' is-scanning' : ''}`} aria-label={t('quelle.title')}>
      <header className="scan-head">
        <h2 className="scan-title">{t('quelle.title')}</h2>
        <p className={`scan-state${running ? ' is-running' : ''}`} role="status">
          {running && count.total > 0 ? t('quelle.checked', { n: count.checked, total: count.total }) : ''}
        </p>
        {p.sniffer && (
          <button type="button" className="btn btn-glass srcc-again" onClick={p.onRescan} disabled={running} title={t('quelle.again')}>
            <Icon name="refresh" size={15} />
            {t('quelle.again')}
          </button>
        )}
      </header>
      {running && count.total > 0 && (
        <span className="srcc-meter" aria-hidden="true">
          <span style={{ transform: `scaleX(${share})` }} />
        </span>
      )}
      {pl ? (
        <div className={`srcc-now${h && h >= 2160 ? ' is-4k' : ''}`}>
          <span className="qb qb-xl">{q ? t(q) : t('scan.unknownQuality')}</span>
          <span className="srcc-now-text">
            <span className="srcc-now-kicker">
              <span className="srcc-dot" aria-hidden="true" />
              {t('scan.live')}
              <span className="srcc-now-how">{t(p.manual ? 'quelle.manual' : 'quelle.auto')}</span>
            </span>
            <span className="srcc-now-line">
              {[lang, t(pl.kind === 'stream' ? 'quelle.stream' : 'quelle.torrent'), h ? `${h}p` : null]
                .filter(Boolean)
                .map((w) => (
                  <span key={w}>{w}</span>
                ))}
            </span>
            <span className="srcc-now-name" title={pl.r.name}>
              {pl.kind === 'stream' ? pl.r.name : pl.r.name.replace(/[._]+/g, ' ')}
            </span>
          </span>
        </div>
      ) : (
        <p className={`srcc-line is-idle${searching ? ' is-searching' : ''}`}>{line}</p>
      )}
      {!p.sniffer && !p.playing && <p className="scan-intro">{t('scan.introBrowser')}</p>}
      <div className="srcc-actions">
        <button type="button" className="btn btn-glass srcc-toggle" aria-expanded={open} aria-controls={listId} onClick={() => setOpen((o) => !o)}>
          {p.playing ? t('quelle.other') : t('quelle.show')}
          <Icon name="down" size={15} />
        </button>
        {p.manual && (
          <button type="button" className="scan-auto" onClick={p.onAuto}>
            <Icon name="bolt" size={15} />
            {t('quelle.backToAuto')}
          </button>
        )}
      </div>
      {open && (
        <div id={listId}>
          <SourceList
            sniffer={p.sniffer}
            scan={p.scan}
            filter={p.filter}
            activeKey={p.playing?.key ?? null}
            onPick={p.onPick}
            onScanAll={p.onScanAll}
            torrents={p.torrents}
            hideCount
          />
        </div>
      )}
    </aside>
  )
}

export default memo(SourceCard)
