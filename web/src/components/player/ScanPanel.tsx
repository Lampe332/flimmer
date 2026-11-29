import { memo, useState } from 'react'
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

/** The card "Quelle" under the player: the source on stage told big, every other source one click away. */
function SourceCard(p: Props) {
  const { t } = useI18n()
  // The phone sheet has its own state: a window made narrow and wide again leaves the card's list as it was
  // (a sheet that closes, also through its history entry, no longer folds the list).
  const [sheet, setSheet] = useState(false)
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

  // Desktop: the source on stage told big, the slow-source hint and "back to automatic" right under it,
  // then the whole list (one click switches). No toggle, no inner scrollbar: "Alle anzeigen" grows the card.
  const pl = p.playing
  const h = pl ? (pl.kind === 'stream' ? pl.r.max_height : pl.r.release.height) : null
  const q = qualityKey(h)
  const lang = pl ? sourceLang(pl, p.filter, t) : null
  const share = count.total > 0 ? count.checked / count.total : 0

  return (
    <aside className={`srcc${running ? ' is-scanning' : ''}`} aria-label={t('quelle.title')}>
      <header className="srcc-head">
        <h2 className="srcc-title">{t('quelle.title')}</h2>
        {p.sniffer && (
          <button type="button" className="srcc-again" onClick={p.onRescan} disabled={running}>
            <Icon name="refresh" size={15} />
            {t('quelle.again')}
          </button>
        )}
      </header>
      {running && count.total > 0 && (
        <div className="srcc-scan" role="status">
          <span className="srcc-meter" aria-hidden="true">
            <span style={{ transform: `scaleX(${share})` }} />
          </span>
          <span className="srcc-scan-text">{t('quelle.checked', { n: count.checked, total: count.total })}</span>
        </div>
      )}
      {pl ? (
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
      ) : (
        <p className={`srcc-line is-idle${searching ? ' is-searching' : ''}`}>{line}</p>
      )}
      {!p.sniffer && !p.playing && <p className="scan-intro">{t('scan.introBrowser')}</p>}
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
    </aside>
  )
}

export default memo(SourceCard)
