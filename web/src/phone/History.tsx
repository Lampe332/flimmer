import { useMemo, useState } from 'react'
import { Link, useNavigate } from 'react-router'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { dateFormat, type HistoryRow } from '../components/HistoryCard'
import { useGrowing } from '../components/ListKit'
import { showUndo } from '../components/Toasts'
import { useI18n } from '../i18n'
import { api, playPath, request, titlePath, type HistoryEntry } from '../lib/api'
import { formatRuntime, locale } from '../lib/format'
import { phoneImage } from '../lib/platform'
import { ratio, remaining, useHistory } from '../lib/progress'
import { useTitle } from '../lib/title'
import { ConfirmSheet, Failed, ListFrame, MoreButton, RowSkeletons, useLateRemove } from './liste-kopf'
import { EmptyState, SwipeRow, type Action } from './ui'

const KEYS = [['history']] as const
const dayKey = (at: Date) => `${at.getFullYear()}-${at.getMonth()}-${at.getDate()}`
type Row = HistoryRow & { ids: number[]; at: Date }

/** Each episode or movie once, the newest time; what was only ticked off is one line per show and day. */
function rowsOf(all: HistoryEntry[]): Row[] {
  const seen = new Map<string, Row>()
  const out: Row[] = []
  for (const h of all) {
    const at = new Date(h.watched_at)
    const marks = h.manual && h.item.type === 'tv'
    const key = marks ? `m:${h.item.id}:${dayKey(at)}` : `${h.item.type}:${h.item.id}:${h.season}:${h.episode}`
    const first = seen.get(key)
    if (!first) {
      const row: Row = { ...h, ids: [h.entry], at }
      seen.set(key, row)
      out.push(row)
      continue
    }
    first.ids.push(h.entry)
    if (marks) first.bundle = { n: (first.bundle?.n ?? 1) + 1, season: (first.bundle ? first.bundle.season : first.season) === h.season ? h.season : null }
  }
  return out
}

export default function PhoneHistory() {
  const { t } = useI18n()
  useTitle(t('liste.tabHistory'))
  const qc = useQueryClient()
  const history = useHistory()
  const settings = useQuery({ queryKey: ['history', 'settings'], queryFn: api.historySettings, staleTime: 60_000, retry: false })
  const { hidden, drop, undo } = useLateRemove()
  const [asking, setAsking] = useState(false)
  const rows = useMemo(() => rowsOf(history.data ?? []), [history.data])
  const shown = hidden.has('all') ? [] : rows.filter((r) => !hidden.has(String(r.entry)))
  const n = useGrowing(shown.length, '', 20, 20)

  const days = useMemo(() => {
    const out: { key: string; rows: Row[] }[] = []
    for (const r of shown.slice(0, n)) {
      const key = dayKey(r.at)
      const last = out[out.length - 1]
      if (last?.key === key) last.rows.push(r)
      else out.push({ key, rows: [r] })
    }
    return out
  }, [shown, n])

  const heading = (d: Date) => {
    const now = new Date()
    if (dayKey(d) === dayKey(now)) return t('hist.today')
    if (dayKey(d) === dayKey(new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1))) return t('hist.yesterday')
    return new Intl.DateTimeFormat(locale(), { weekday: 'long', day: 'numeric', month: 'long', year: d.getFullYear() === now.getFullYear() ? undefined : 'numeric' }).format(d)
  }
  const remove = (r: Row) =>
    drop([String(r.entry)], async () => {
      await Promise.all(r.ids.map((id) => request<void>(`/history/${id}`, { method: 'DELETE', keepalive: true })))
      await qc.invalidateQueries({ queryKey: ['history'] })
    })
  const clear = () => {
    setAsking(false)
    drop(['all'], async () => {
      await request<void>('/history', { method: 'DELETE', keepalive: true })
      await qc.invalidateQueries({ queryKey: ['history'] })
    })
    showUndo(t('hist.cleared'), undo)
  }
  const paused = settings.data?.paused ?? false
  const pause = async (on: boolean) => {
    if (!settings.data) return
    const next = { ...settings.data, paused: on }
    qc.setQueryData(['history', 'settings'], next)
    try {
      await api.historySettingsSave(next)
    } finally {
      void qc.invalidateQueries({ queryKey: ['history', 'settings'] })
    }
  }

  const actions: Action[] = []
  if (settings.data)
    actions.push(
      paused
        ? { id: 'pause', label: t('hliste.unpause'), icon: 'play', onPick: () => void pause(false) }
        : { id: 'pause', label: t('hliste.pause'), hint: t('hliste.pauseHint'), icon: 'pause', onPick: () => void pause(true) },
    )
  if (shown.length > 0) actions.push({ id: 'clear', label: t('hist.clear'), icon: 'trash', danger: true, onPick: () => setAsking(true) })

  return (
    <ListFrame view="history" keys={KEYS} actions={actions.length > 0 && <MoreButton title={t('liste.tabHistory')} actions={actions} />}>
      {paused && (
        <div className="hl-note" role="status">
          <span>{t('hliste.paused')}</span>
          <button type="button" onClick={() => void pause(false)}>
            {t('hliste.continue')}
          </button>
        </div>
      )}
      {history.isPending ? (
        <RowSkeletons wide />
      ) : history.isError && !history.data ? (
        <Failed onRetry={() => void history.refetch()} />
      ) : shown.length === 0 ? (
        <EmptyState icon="play" title={t('hist.emptyTitle')} text={t('hist.emptyText')}>
          <Link className="p-btn" to="/">
            {t('hliste.toHome')}
          </Link>
        </EmptyState>
      ) : (
        days.map((d) => (
          <section key={d.key} className="hl-dayblock">
            <h2 className="hl-h">{d.rows[0] && heading(d.rows[0].at)}</h2>
            <ul>
              {d.rows.map((r) => (
                <li key={r.entry}>
                  <Entry r={r} onRemove={() => remove(r)} onUndo={undo} />
                </li>
              ))}
            </ul>
          </section>
        ))
      )}
      <ConfirmSheet open={asking} onClose={() => setAsking(false)} title={t('hist.confirmTitle')} text={t('hist.confirmText', { n: rows.length })}>
        <button type="button" className="p-btn is-danger" onClick={clear}>
          {t('hist.clear')}
        </button>
      </ConfirmSheet>
    </ListFrame>
  )
}

function Entry({ r, onRemove, onUndo }: { r: Row; onRemove: () => void; onUndo: () => void }) {
  const { t } = useI18n()
  const navigate = useNavigate()
  const src = phoneImage(r.still ?? r.item.backdrop ?? r.item.poster, 'wide')
  const play = playPath(r.item.type, r.item.id, r.season ?? undefined, r.episode ?? undefined)
  const open = !r.finished && !r.manual
  const episode = r.bundle
    ? r.bundle.season !== null
      ? t('hist.markedSeason', { s: r.bundle.season, n: r.bundle.n })
      : t('hist.markedEps', { n: r.bundle.n })
    : r.item.type === 'tv'
      ? [t('hliste.ep', { s: r.season ?? 1, e: r.episode ?? 1 }), r.episode_name].filter(Boolean).join(' · ')
      : [r.item.year, r.duration > 0 ? formatRuntime(Math.round(r.duration / 60)) : null].filter(Boolean).join(' · ')
  const state = r.bundle ? null : r.manual ? t('hist.marked') : r.finished ? t('hliste.seen') : remaining(r.position, r.duration)
  return (
    <SwipeRow name={r.item.title} onRemove={onRemove} onUndo={onUndo}>
      <div className="hl-row">
        <Link to={open ? play : titlePath(r.item)} className="hl-row-main">
          <span className="hl-still">
            {src && <img src={src} alt="" loading="lazy" decoding="async" draggable={false} />}
            {open && <span className="hl-bar-line"><i style={{ transform: `scaleX(${ratio(r.position, r.duration)})` }} /></span>}
          </span>
          <span className="p-row-text">
            <span className="hl-row-title">{r.item.title}</span>
            {episode && <span className="p-row-hint">{episode}</span>}
            <span className="hl-time">
              {[dateFormat('time').format(r.at), state].filter(Boolean).join(' · ')}
            </span>
          </span>
        </Link>
        <MoreButton
          title={r.item.title}
          label={t('hliste.menuFor', { title: r.item.title })}
          actions={[
            ...(r.bundle ? [] : [{ id: 'play', label: open ? t('hliste.resume') : t('hliste.playAgain'), icon: 'play' as const, onPick: () => void navigate(play) }]),
            { id: 'details', label: t('common.details'), icon: 'info', onPick: () => void navigate(titlePath(r.item)) },
            {
              id: 'remove',
              label: t('hist.removeTitle'),
              icon: 'trash',
              danger: true,
              onPick: () => {
                onRemove()
                showUndo(t('hist.removed', { title: r.item.title }), onUndo)
              },
            },
          ] satisfies Action[]}
        />
      </div>
    </SwipeRow>
  )
}
