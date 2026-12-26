import { useMemo, useState } from 'react'
import { Link } from 'react-router'
import { useI18n } from '../i18n'
import { formatClock } from '../lib/format'
import { removeHistory, useHubHistory, type HistoryItem } from '../lib/hubHistory'
import { makeSearch, searchDocument } from '../lib/hubSearch'
import type { Entry } from '../lib/localLibrary'
import { cardTilt } from '../lib/tilt'
import { dateFormat } from './HistoryCard'
import Icon from './Icon'
import { ConfirmDialog, SearchField } from './ListKit'
import { StageEmpty } from './ListStage'
import { showUndo } from './Toasts'
import { ProgressBar } from './WatchCards'
import '../lists.css'
import './HentaiHistory.css'

function days(rows: HistoryItem[]) {
  const groups = new Map<string, HistoryItem[]>()
  for (const row of rows) {
    const key = new Date(row.at).toDateString()
    const group = groups.get(key)
    if (group) group.push(row)
    else groups.set(key, [row])
  }
  return groups
}

function HistoryEpisode({ row, onRemove }: { row: HistoryItem; onRemove: () => void }) {
  const { t, lang } = useI18n()
  const de = lang === 'de'
  const episode = t('player.episodeN', { e: row.episode })
  const name = `${row.title}, ${episode}`
  const source = de ? 'Lokal' : 'Local'
  const action = !row.done && row.time > 0 ? (de ? 'Fortsetzen' : 'Resume') : t('common.play')
  const progress = row.duration > 0 ? `${formatClock(row.time)} / ${formatClock(row.duration)}` : formatClock(row.time)
  const [failed, setFailed] = useState<string[]>([])
  const image = [row.preview, row.cover].find(src => src && !failed.includes(src))
  const poster = <div className="card-poster">
    {image
      ? <img src={image} alt="" loading="lazy" decoding="async" onError={() => setFailed([...failed, image])} />
      : <div className="card-noposter" aria-hidden="true"><Icon name="film" size={28} /></div>}
    <span className={`lx-badge${row.done ? ' is-done' : ''}`}>
      <Icon name={row.done ? 'check' : 'clock'} size={14} />
      {row.done ? (de ? 'Fertig' : 'Finished') : progress}
    </span>
    <div className="card-wide-text">
      <h3 className="card-title" title={row.title}>{row.title}</h3>
      <p className="card-meta">
        <span className="card-ep">{episode}</span>
        <span>{source}</span>
        <time className="lx-stamp" dateTime={new Date(row.at).toISOString()}>{dateFormat('time').format(row.at)}</time>
      </p>
    </div>
    {!row.done && row.duration > 0 && <ProgressBar position={row.time} duration={row.duration} />}
  </div>
  return <article className="card card-wide card-watch lx-hcard">
    {row.details
      ? <Link className="card-link" to={row.details}>{poster}</Link>
      : <div className="card-link">{poster}</div>}
    {row.play && <Link className="lx-resume" to={row.play} title={action} aria-label={`${action}, ${name}`}>
      <Icon name="play" size={18} />
    </Link>}
    <button type="button" className="save-chip card-remove" title={t('hist.removeTitle')}
      aria-label={t('hist.removeLabel', { title: name })} onClick={onRemove}>
      <Icon name="close" size={16} stroke={2.2} />
    </button>
  </article>
}

export default function HentaiHistory({ items }: { items: Entry[] }) {
  const { t, lang } = useI18n()
  const de = lang === 'de'
  const { rows, paused, privateMode } = useHubHistory(items)
  const [query, setQuery] = useState('')
  const [pending, setPending] = useState<HistoryItem[]>()
  const visible = useMemo(() => {
    const score = query.trim() ? makeSearch(query) : null
    return rows.filter(row => !score || score(searchDocument(row.title, `Folge Episode ${row.episode}`)) > 0)
  }, [rows, query])
  const groups = useMemo(() => days(visible), [visible])
  const notice = privateMode
    ? (de ? 'Privates Abspielen ist aktiv. Neue Folgen und Fortschritte werden nicht gespeichert.'
      : 'Private playback is on. New entries and progress won’t be saved.')
    : paused ? t('liste.histPaused') : null

  if (!rows.length) return <div className="home pg lx">
    <StageEmpty icon="clock" bg={null} art={[]} title={t('hist.emptyTitle')}
      text={notice ?? (de ? 'Hier findest du die Folgen, die du dir angesehen hast.' : 'Episodes you watch will appear here.')}>
      <Link className="btn btn-primary" to="/hentais"><Icon name="home" size={18} />Home</Link>
    </StageEmpty>
  </div>

  const today = new Date()
  const yesterday = new Date(today)
  yesterday.setDate(today.getDate() - 1)
  const backdrop = rows.find(row => row.preview)?.preview
  const done = rows.filter(row => row.done).length
  const filtered = !!query.trim()
  const clearLabel = filtered ? (de ? 'Treffer entfernen' : 'Remove matches') : t('hist.clear')
  const remove = (entries: HistoryItem[]) => {
    const count = t('hist.count', { n: entries.length })
    showUndo(de ? `${count} entfernt` : `${count} removed`, removeHistory(entries))
  }

  return <div className="home pg lx">
    <section className="lx-stage">
      {backdrop && <div className="lx-spot-bg" aria-hidden="true">
        <img key={backdrop} src={backdrop} alt="" decoding="async" onError={e => { e.currentTarget.hidden = true }} />
      </div>}
      <div className="lx-stage-body">
        <h1 className="lx-stage-title">{t('nav.history')}</h1>
        {notice && <p className="lx-stage-sub" role="status">{notice}</p>}
        <dl className="lx-stats">
          <div><dt>{t('detail.episodes')}</dt><dd>{rows.length}</dd></div>
          <div><dt>{t('liste.histOpen')}</dt><dd>{rows.length - done}</dd></div>
          <div><dt>{de ? 'Fertig' : 'Finished'}</dt><dd>{done}</dd></div>
        </dl>
      </div>
      <button type="button" className="btn btn-glass lx-stage-clear" disabled={!visible.length} onClick={() => setPending(visible)}>
        <Icon name="trash" size={17} />{clearLabel}
      </button>
    </section>
    <div className="lx-bar">
      <div className="lx-bar-tools">
        <SearchField value={query} onChange={setQuery} placeholder={t('liste.histSearch')} />
      </div>
    </div>
    {!visible.length && <p role="status" className="lx-note">{t('liste.histNoHits')}</p>}
    <div className="lx-timeline" ref={cardTilt}>
      {Array.from(groups, ([day, entries]) => {
        const date = new Date(entries[0]!.at)
        const label = day === today.toDateString() ? t('hist.today')
          : day === yesterday.toDateString() ? t('hist.yesterday') : dateFormat('weekday').format(date)
        const stamp = dateFormat(date.getFullYear() === today.getFullYear() ? 'date' : 'dateYear').format(date)
        return <section key={day} className="lx-group" aria-label={`${label}, ${stamp}`}>
          <header className="lx-group-head">
            <h2 className="lx-group-title">{label}</h2>
            <p className="lx-group-date">{stamp}</p>
            <p className="lx-group-meta">{t('hist.count', { n: entries.length })}</p>
          </header>
          <div className="row-track lx-wgrid">
            {entries.map(row => <HistoryEpisode key={row.key} row={row} onRemove={() => remove([row])} />)}
          </div>
        </section>
      })}
    </div>
    {pending && <ConfirmDialog title={`${clearLabel}?`} yes={clearLabel}
      text={de ? `${t('hist.count', { n: pending.length })} aus diesem Verlauf entfernen? Deine Medien und dein Fortschritt bleiben erhalten.`
        : `Remove ${t('hist.count', { n: pending.length })} from this history? Your media and progress will be kept.`}
      onClose={() => setPending(undefined)} onYes={() => remove(pending)} />}
  </div>
}
