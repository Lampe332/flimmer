import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useCallback, useDeferredValue, useEffect, useMemo, useRef, useState } from 'react'
import { Link } from 'react-router'
import { dateFormat, HistoryCard, type HistoryRow } from '../components/HistoryCard'
import Icon from '../components/Icon'
import {
  ConfirmDialog,
  countKinds,
  KindFilter,
  LibraryPage,
  ListEmpty,
  liveKind,
  MoreMenu,
  SearchField,
  useGrowing,
  type Kind,
} from '../components/ListKit'
import { CoverShelf, useTrending } from '../components/ResultGrid'
import { ErrorState } from '../components/States'
import { showUndo } from '../components/Toasts'
import { api, request, type HistoryEntry } from '../lib/api'
import { t, useI18n } from '../i18n'
import { formatRuntime } from '../lib/format'
import { useHistory, useHistoryDelete } from '../lib/progress'
import { useTitle } from '../lib/title'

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

type Group = { key: string; label: string; date: string | null; entries: HistoryRow[] }

/** Today and yesterday by name, the days of the last week by weekday, older ones by date. */
function dayOf(d: Date, now: Date): Omit<Group, 'entries'> {
  const start = (x: Date) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime()
  const days = Math.round((start(now) - start(d)) / 86_400_000)
  const key = d.toDateString()
  const date = dateFormat(d.getFullYear() === now.getFullYear() ? 'date' : 'dateYear').format(d)
  if (days <= 0) return { key, label: t('hist.today'), date }
  if (days === 1) return { key, label: t('hist.yesterday'), date }
  if (days < 7) return { key, label: dateFormat('weekday').format(d), date }
  return { key, label: date, date: null }
}

/** The server already sorts newest first, so the days follow each other. */
function byDay(entries: HistoryRow[]): Group[] {
  const now = new Date()
  const groups: Group[] = []
  for (const h of entries) {
    const d = new Date(h.watched_at)
    const last = groups[groups.length - 1]
    if (last?.key === d.toDateString()) last.entries.push(h)
    else groups.push({ ...dayOf(d, now), entries: [h] })
  }
  return groups
}

/** The first `n` rows of the timeline: whole groups, the last one cut where the count runs out. */
function firstRows<G extends Group>(groups: G[], n: number): (G & { shown: HistoryRow[] })[] {
  const out: (G & { shown: HistoryRow[] })[] = []
  let left = n
  for (const g of groups) {
    if (left <= 0) break
    out.push({ ...g, shown: g.entries.length <= left ? g.entries : g.entries.slice(0, left) })
    left -= g.entries.length
  }
  return out
}

/** Seconds actually watched, as "2 h 5 min". */
const watched = (list: HistoryEntry[]) =>
  formatRuntime(Math.round(list.reduce((s, h) => s + (h.finished ? h.duration : h.position), 0) / 60)) ?? '0'

export default function History() {
  const { t } = useI18n()
  useTitle(t('nav.history'))
  const history = useHistory()
  const remove = useHistoryDelete()
  const trending = useTrending()
  const [kind, setKind] = useState<Kind>('all')
  const [text, setText] = useState('')
  const needle = useDeferredValue(text.trim().toLocaleLowerCase())
  const [confirm, setConfirm] = useState(false)
  const pause = usePause()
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

  // Hundreds of rows: everything derived from them is computed once per change of the list, filter or language, not per render.
  const data = history.data
  const list = useMemo(() => {
    if (!data) return null
    const visible = hidden.size ? data.filter((h) => !hidden.has(h.entry)) : data
    const { entries, same } = onePerTitle(visible)
    return { visible, entries, same }
    // t: labels and number formats follow the language
  }, [data, hidden, t])
  const found = useMemo(() => {
    const all = list?.entries ?? []
    if (!needle) return all
    return all.filter((h) => `${h.item.title} ${h.episode_name ?? ''}`.toLocaleLowerCase().includes(needle))
  }, [list, needle])
  const counts = useMemo(() => countKinds(found.map((h) => h.item.type)), [found])
  const k = liveKind(kind, counts)
  const groups = useMemo(
    () => byDay(k === 'all' ? found : found.filter((h) => h.item.type === k)).map((g) => ({ ...g, time: watched(g.entries) })),
    // t: the day names follow the language
    [found, k, t],
  )
  const rows = useGrowing(counts[k], `${k}:${needle}`)
  const sameRef = useRef(list?.same)
  sameRef.current = list?.same
  const dropRef = useRef(drop)
  dropRef.current = drop
  // stable for the memoised cards: they only re-render when their own row changes
  const onRemove = useCallback((h: HistoryRow) => {
    const ids = sameRef.current?.get(h.entry) ?? [h.entry]
    dropRef.current(ids, ids, t('hist.removed', { title: h.item.title }))
  }, [t])

  if (history.error) {
    return (
      <LibraryPage title={t('nav.history')}>
        <ErrorState error={history.error} onRetry={() => void history.refetch()} />
      </LibraryPage>
    )
  }
  if (history.isPending || !list) {
    return (
      <LibraryPage title={t('nav.history')}>
        <div className="ml-bar is-loading" />
        <div className="ml-hist is-loading" aria-hidden="true" />
      </LibraryPage>
    )
  }

  const pauseEntry = pause.known && {
    label: t(pause.paused ? 'liste.histResume' : 'liste.histPause'),
    icon: <Icon name={pause.paused ? 'play' : 'pause'} size={18} />,
    run: pause.flip,
  }
  const paused = pause.paused && (
    <p className="ml-note">
      <Icon name="pause" size={17} />
      {t('liste.histPaused')}
      <button type="button" className="btn btn-glass btn-s" onClick={pause.flip}>
        {t('liste.histResume')}
      </button>
    </p>
  )

  if (list.entries.length === 0) {
    return (
      <LibraryPage title={t('nav.history')}>
        {paused}
        <ListEmpty title={t('hist.emptyTitle')} text={t('hist.emptyText')} art={trending.flatMap((i) => i.poster ?? [])}>
          <Link to="/" className="btn btn-primary">
            {t('common.toHome')}
          </Link>
          <Link to="/filme" className="btn btn-glass">
            {t('wl.discoverMovies')}
          </Link>
        </ListEmpty>
        <div className="ml-shelf"><CoverShelf title={t('search.trending')} items={trending.slice(0, 12)} /></div>
      </LibraryPage>
    )
  }

  return (
    <LibraryPage title={t('nav.history')}>
      <div className="ml-bar">
        <KindFilter value={k} counts={counts} onChange={setKind} />
        <div className="ml-bar-end">
          <SearchField value={text} onChange={setText} placeholder={t('liste.histSearch')} />
          <MoreMenu
            entries={[
              ...(pauseEntry ? [pauseEntry] : []),
              { label: t('hist.clear'), icon: <Icon name="trash" size={18} />, danger: true, run: () => setConfirm(true) },
            ]}
          />
        </div>
      </div>
      {paused}
      {groups.length === 0 && (
        <div className="ml-none">
          <p>{t('liste.histNoHits')}</p>
        </div>
      )}
      <div className="ml-hist">
        {firstRows(groups, rows).map((g) => (
          <section key={g.key} aria-label={g.label}>
            <header>
              <h2>{g.label}</h2>
              {g.date && <p>{g.date}</p>}
              <p>{g.time}</p>
            </header>
            <ul className="ml-hist-rows">
              {g.shown.map((h) => (
                <HistoryCard key={h.entry} h={h} onRemove={onRemove} />
              ))}
            </ul>
          </section>
        ))}
      </div>

      {confirm && (
        <ConfirmDialog
          title={t('hist.confirmTitle')}
          text={t('hist.confirmText', { n: list.entries.length })}
          yes={t('hist.clear')}
          onClose={() => setConfirm(false)}
          onYes={() => drop('all', list.visible.map((h) => h.entry), t('hist.cleared'))}
        />
      )}
    </LibraryPage>
  )
}

/** The pause switch of the settings page, within reach here. A server without it shows no entry. */
function usePause() {
  const qc = useQueryClient()
  const key = ['history-settings']
  const { data } = useQuery({ queryKey: key, queryFn: api.historySettings, retry: false })
  const save = useMutation({
    mutationFn: api.historySettingsSave,
    onMutate: (next) => qc.setQueryData(key, next),
    onSettled: () => void qc.invalidateQueries({ queryKey: key }),
  })
  return {
    known: !!data,
    paused: !!data?.paused,
    flip: () => {
      if (data) save.mutate({ ...data, paused: !data.paused })
    },
  }
}
