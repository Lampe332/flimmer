import { useEffect, useRef, useState } from 'react'
import { Link } from 'react-router'
import { HistoryCard, type HistoryRow } from '../components/HistoryCard'
import { finishedCount } from '../components/HistoryStats'
import Icon from '../components/Icon'
import { countKinds, KindFilter, liveKind, ListEmpty, type Kind } from '../components/ListKit'
import { CoverShelf, useTrending } from '../components/ResultGrid'
import Row from '../components/Row'
import { ErrorState, PageLoader } from '../components/States'
import { showUndo } from '../components/Toasts'
import { ContinueCard, NewEpisodeCard } from '../components/WatchCards'
import { request, type HistoryEntry } from '../lib/api'
import { t, useI18n } from '../i18n'
import { formatRuntime, locale } from '../lib/format'
import { useContinue, useHideContinue, useHistory, useHistoryDelete, useNewEpisodes } from '../lib/progress'
import { cardTilt } from '../lib/tilt'
import { useTitle } from '../lib/title'
import '../lists.css'

/**
 * One row per movie or episode: watching it again later (from a stream or a downloaded file) adds a
 * new server entry, the list keeps only the newest. `same` lists every entry a row stands for, so
 * removing the row removes all of them.
 */
function onePerTitle(all: HistoryEntry[]): { entries: HistoryRow[]; same: Map<number, number[]> } {
  const first = new Map<string, number[]>()
  const entries: HistoryEntry[] = []
  for (const h of all) {
    const key = `${h.item.type}:${h.item.id}:${h.season ?? 0}:${h.episode ?? 0}`
    const ids = first.get(key)
    if (ids) ids.push(h.entry)
    else {
      first.set(key, [h.entry])
      entries.push(h)
    }
  }
  const same = new Map<number, number[]>()
  for (const ids of first.values()) if (ids[0] !== undefined) same.set(ids[0], ids)
  // Marking a season or a whole show writes one row per episode: one card per show and day instead.
  const out: HistoryRow[] = []
  const heads = new Map<string, HistoryRow>()
  for (const h of entries) {
    if (!h.manual || h.item.type !== 'tv' || h.season === null) {
      out.push(h)
      continue
    }
    const d = new Date(h.watched_at)
    const key = `${h.item.id}:${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`
    const head = heads.get(key)
    if (!head) {
      const row: HistoryRow = { ...h }
      heads.set(key, row)
      out.push(row)
      continue
    }
    const was = head.bundle ?? { n: 1, season: head.season }
    head.bundle = { n: was.n + 1, season: was.season === h.season ? was.season : null }
    same.set(head.entry, [...(same.get(head.entry) ?? [head.entry]), ...(same.get(h.entry) ?? [h.entry])])
  }
  return { entries: out, same }
}

const UNDO_MS = 5000

type Group = { key: string; label: string; dated: boolean; entries: HistoryRow[] }

/** Today, yesterday, the weekdays of this week, last week, then whole months. */
function periodOf(d: Date, now: Date): Omit<Group, 'entries'> {
  const start = (x: Date) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime()
  const days = Math.round((start(now) - start(d)) / 86_400_000)
  if (days <= 0) return { key: 'd0', label: t('hist.today'), dated: false }
  if (days === 1) return { key: 'd1', label: t('hist.yesterday'), dated: false }
  if (days < 7) return { key: `d${days}`, label: new Intl.DateTimeFormat(locale(), { weekday: 'long' }).format(d), dated: false }
  if (days < 14) return { key: 'w1', label: t('hist.lastWeek'), dated: true }
  const year = d.getFullYear() === now.getFullYear() ? undefined : 'numeric'
  return {
    key: `m${d.getFullYear()}-${d.getMonth()}`,
    label: new Intl.DateTimeFormat(locale(), { month: 'long', year }).format(d),
    dated: true,
  }
}

/** The server already sorts newest first, so groups follow each other. */
function byPeriod(entries: HistoryRow[]): Group[] {
  const now = new Date()
  const groups: Group[] = []
  for (const h of entries) {
    const p = periodOf(new Date(h.watched_at), now)
    const last = groups[groups.length - 1]
    if (last?.key === p.key) last.entries.push(h)
    else groups.push({ ...p, entries: [h] })
  }
  return groups
}

/** Seconds actually watched, as "2 h 5 min". */
const watched = (list: HistoryEntry[]) =>
  formatRuntime(Math.round(list.reduce((s, h) => s + (h.finished ? h.duration : h.position), 0) / 60)) ?? '0'

export default function History() {
  const { t } = useI18n()
  useTitle(t('nav.history'))
  const history = useHistory()
  const fresh = useNewEpisodes()
  const cont = useContinue()
  const hide = useHideContinue()
  const remove = useHistoryDelete()
  const trending = useTrending()
  const [kind, setKind] = useState<Kind>('all')
  const [confirm, setConfirm] = useState(false)
  // Removed rows hide at once and go to the server after the undo time (same as the toast's 5 s), so "Rückgängig" can bring them back.
  const [hidden, setHidden] = useState<ReadonlySet<number>>(() => new Set())
  const pending = useRef<{ ids: number[] | 'all'; timer: number } | null>(null)
  const removeRef = useRef(remove)
  removeRef.current = remove
  const flush = useRef(() => {
    const p = pending.current
    if (!p) return
    window.clearTimeout(p.timer)
    pending.current = null
    if (p.ids === 'all') removeRef.current.mutate('all')
    else p.ids.forEach((n) => removeRef.current.mutate(n))
  }).current
  useEffect(() => {
    // Closing or reloading the page: a plain fetch is cancelled with it, keepalive still reaches the server.
    const onHide = () => {
      const p = pending.current
      if (!p) return
      window.clearTimeout(p.timer)
      pending.current = null
      const del = (path: string) => void request<void>(path, { method: 'DELETE', keepalive: true }).catch(() => {})
      if (p.ids === 'all') del('/history')
      else p.ids.forEach((n) => del(`/history/${n}`))
    }
    window.addEventListener('pagehide', onHide)
    return () => {
      window.removeEventListener('pagehide', onHide)
      flush()
    }
  }, [flush])
  const drop = (ids: number[] | 'all', shown: number[], text: string) => {
    flush()
    setHidden((h) => new Set([...h, ...shown]))
    pending.current = { ids, timer: window.setTimeout(flush, UNDO_MS) }
    showUndo(text, () => {
      if (!pending.current) return
      window.clearTimeout(pending.current.timer)
      pending.current = null
      setHidden((h) => new Set([...h].filter((n) => !shown.includes(n))))
    })
  }

  if (history.error) return <ErrorState error={history.error} onRetry={() => void history.refetch()} />
  if (history.isPending) return <PageLoader />

  const visible = hidden.size ? history.data.filter((h) => !hidden.has(h.entry)) : history.data
  const { entries, same } = onePerTitle(visible)
  const counts = countKinds(entries.map((h) => h.item.type))
  const k = liveKind(kind, counts)
  const groups = byPeriod(k === 'all' ? entries : entries.filter((h) => h.item.type === k))
  const done = finishedCount(visible)
  const latest = entries.find((h) => h.item.backdrop || h.still)
  // same 30 calendar days as the stats page's month view
  const d0 = new Date()
  const since = new Date(d0.getFullYear(), d0.getMonth(), d0.getDate() - 29).getTime()
  const recent = visible.filter((h) => new Date(h.watched_at).getTime() >= since)

  const shelves = (
    <div className="shelves" ref={cardTilt}>
      {cont.data && cont.data.length > 0 && (
        <Row title={t('home.continue')} look="wide">
          {cont.data.map((c) => (
            <ContinueCard key={`${c.item.type}-${c.item.id}`} entry={c} onRemove={() => hide.mutate({ type: c.item.type, id: c.item.id })} />
          ))}
        </Row>
      )}
      {fresh.data && fresh.data.length > 0 && (
        <Row title={t('home.newEpisodes')} look="wide">
          {fresh.data.map((n) => (
            <NewEpisodeCard key={n.item.id} ep={n} />
          ))}
        </Row>
      )}
    </div>
  )

  if (entries.length === 0) {
    const art = trending.filter((i) => i.backdrop).slice(0, 3)
    return (
      <div className="home pg lx">
        <ListEmpty
          icon="clock"
          title={t('hist.emptyTitle')}
          text={t('hist.emptyText')}
          bg={art[0]?.backdrop ?? null}
          art={art.map((i) => i.backdrop ?? '')}
          wide
        >
          <Link to="/" className="btn btn-primary btn-lg">
            <Icon name="home" size={18} />
            {t('common.toHome')}
          </Link>
          <Link to="/filme" className="btn btn-glass btn-lg">
            <Icon name="film" size={18} />
            {t('wl.discoverMovies')}
          </Link>
        </ListEmpty>
        {shelves}
        <CoverShelf title={t('search.trending')} items={trending.slice(0, 12)} showType />
      </div>
    )
  }

  return (
    <div className="home pg lx">
      <section className="lx-stage">
        {latest && (
          <div className="lx-spot-bg" aria-hidden="true">
            <img src={latest.item.backdrop ?? latest.still ?? ''} alt="" decoding="async" />
          </div>
        )}
        <div className="lx-stage-body">
          <h1 className="lx-stage-title">{t('nav.history')}</h1>
          <p className="lx-stage-sub">{t('hist.sub')}</p>
          <dl className="lx-stats">
            <div>
              <dt>{t('hist.statTitles')}</dt>
              <dd>{entries.length}</dd>
            </div>
            <div>
              <dt>{t('hist.statTime')}</dt>
              <dd>{watched(visible)}</dd>
            </div>
            <div>
              <dt>{t('hist.statDone')}</dt>
              <dd>{done}</dd>
            </div>
          </dl>
        </div>
        <div className="lx-stage-actions">
          <Link to="/verlauf/statistik" className="btn btn-glass btn-lg lx-stats-btn">
            <Icon name="chart" size={20} />
            <span className="lx-stats-btn-text">
              <b>{t('hstat.title')}</b>
              <small>{t('hist.statsPreview', { time: watched(recent) })}</small>
            </span>
          </Link>
          <button type="button" className="btn btn-glass lx-stage-clear" onClick={() => setConfirm(true)}>
            <Icon name="trash" size={17} />
            {t('hist.clear')}
          </button>
        </div>
      </section>

      {shelves}

      <div className="lx-bar">
        <KindFilter value={k} counts={counts} onChange={setKind} />
      </div>

      <div className="lx-timeline" ref={cardTilt}>
        {groups.map((g) => (
          <section key={g.key} className="lx-group" aria-label={g.label}>
            <header className="lx-group-head">
              <h2 className="lx-group-title">{g.label}</h2>
              <p className="lx-group-meta">
                <span>{t('hist.count', { n: g.entries.length })}</span>
                <span>{watched(g.entries)}</span>
              </p>
            </header>
            <div className="row-track lx-wgrid">
              {g.entries.map((h) => (
                <HistoryCard
                  key={h.entry}
                  h={h}
                  dated={g.dated}
                  onRemove={() => {
                    const ids = same.get(h.entry) ?? [h.entry]
                    drop(ids, ids, t('hist.removed', { title: h.item.title }))
                  }}
                />
              ))}
            </div>
          </section>
        ))}
      </div>

      {confirm && (
        <ConfirmClear
          count={entries.length}
          onCancel={() => setConfirm(false)}
          onConfirm={() => {
            drop('all', visible.map((h) => h.entry), t('hist.cleared'))
            setConfirm(false)
          }}
        />
      )}
    </div>
  )
}

function ConfirmClear({ count, onCancel, onConfirm }: { count: number; onCancel: () => void; onConfirm: () => void }) {
  const { t } = useI18n()
  const ref = useRef<HTMLDialogElement>(null)
  useEffect(() => {
    const d = ref.current
    if (!d) return
    d.showModal()
    return () => d.close()
  }, [])
  return (
    <dialog
      ref={ref}
      className="modal modal-confirm"
      aria-labelledby="clear-title"
      onClose={onCancel}
      onClick={(e) => {
        if (e.target === e.currentTarget) onCancel()
      }}
    >
      <div className="confirm">
        <h2 id="clear-title">{t('hist.confirmTitle')}</h2>
        <p>{t('hist.confirmText', { n: count })}</p>
        <div className="actions">
          <button type="button" className="btn btn-glass" onClick={onCancel} autoFocus>
            {t('common.cancel')}
          </button>
          <button type="button" className="btn btn-danger" onClick={onConfirm}>
            <Icon name="trash" size={17} />
            {t('hist.clear')}
          </button>
        </div>
      </div>
    </dialog>
  )
}
