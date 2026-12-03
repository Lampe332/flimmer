import { QueryObserver, useQuery, useQueryClient, type QueryClient } from '@tanstack/react-query'
import { useCallback, useSyncExternalStore } from 'react'
import { useLocation } from 'react-router'
import { showUndo } from '../components/Toasts'
import { useI18n } from '../i18n'
import { api, flushOutbox, onOutboxSent, toItem, type Item } from './api'

const KEY = ['watchlist'] as const

/** Changes still waiting in the outbox go first, so the list never shows the server's older state. */
const fetchList = () => flushOutbox().then(api.watchlist)

let hooked: QueryClient | null = null
function refreshAfterSync(qc: QueryClient) {
  if (hooked === qc) return
  hooked = qc
  onOutboxSent(() => void qc.invalidateQueries({ queryKey: KEY }))
}

export function useWatchlist() {
  return useQuery({ queryKey: KEY, queryFn: fetchList, staleTime: 30_000 })
}


/**
 * One observer of the watchlist query shared by every card: a page of a few hundred cards used to build a query
 * observer and a mutation observer per card, most of the React commit on a page switch. It fetches, goes stale and
 * refetches on focus like the per-card queries did, as long as any card is mounted.
 */
let shared: QueryObserver<Item[]> | null = null
let members = new Set<string>()
let membersOf: Item[] | undefined

const memberKey = (type: string, id: number | string) => `${type}:${id}`

function watchObserver(qc: QueryClient) {
  if (!shared) shared = new QueryObserver<Item[]>(qc, { queryKey: KEY, queryFn: fetchList, staleTime: 30_000 })
  refreshAfterSync(qc)
  return shared
}

function isMember(qc: QueryClient, item: Item | undefined): boolean {
  if (!item) return false
  const data = watchObserver(qc).getCurrentResult().data
  if (data !== membersOf) {
    membersOf = data
    members = new Set((data ?? []).map((x) => memberKey(x.type, x.id)))
  }
  return members.has(memberKey(item.type, item.id))
}

async function setMember(qc: QueryClient, it: Item, add: boolean) {
  await qc.cancelQueries({ queryKey: KEY })
  const prev = qc.getQueryData<Item[]>(KEY)
  qc.setQueryData<Item[]>(KEY, (old = []) => {
    const rest = old.filter((x) => !(x.id === it.id && x.type === it.type))
    return add ? [toItem(it), ...rest] : rest
  })
  try {
    await (add ? api.watchlistAdd(it) : api.watchlistRemove(it.type, it.id))
  } catch {
    if (prev) qc.setQueryData(KEY, prev)
  } finally {
    void qc.invalidateQueries({ queryKey: KEY })
  }
}

/** Watchlist membership + optimistic add/remove for one title. */
export function useWatchToggle(item: Item | undefined) {
  const qc = useQueryClient()
  const { t } = useI18n()
  const onList = useLocation().pathname === '/merkliste'
  const subscribe = useCallback((cb: () => void) => watchObserver(qc).subscribe(cb), [qc])
  const saved = useSyncExternalStore(subscribe, () => isMember(qc, item))

  const toggle = () => {
    if (!item) return
    void setMember(qc, item, !saved)
    // On the Merkliste the card is gone at once, so the removal can be taken back for a few seconds.
    if (saved && onList) showUndo(t('wl.removed', { title: item.title }), () => restore(qc, item))
  }

  return { saved, toggle }
}

/** Puts a removed title back (the card's own hook is gone with the card). */
function restore(qc: ReturnType<typeof useQueryClient>, item: Item) {
  qc.setQueryData<Item[]>(KEY, (old = []) => [toItem(item), ...old.filter((x) => !(x.id === item.id && x.type === item.type))])
  void api.watchlistAdd(item).finally(() => qc.invalidateQueries({ queryKey: KEY }))
}
