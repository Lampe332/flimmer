import { useMutation, useQuery, useQueryClient, type QueryClient } from '@tanstack/react-query'
import { useI18n } from '../i18n'
import { showUndo } from '../components/Toasts'
import { api, flushOutbox, toItem, type Item, type Recommendations } from './api'

const KEY = ['dismissed'] as const
const RECS = ['recommendations'] as const
const MUTATE = ['dismiss-toggle'] as const

const same = (a: Item, b: Item) => a.id === b.id && a.type === b.type

/** "Kein Interesse": the titles left out of the recommendations, newest first. */
export function useDismissed() {
  // queued changes go first, so the list never shows the server's older state
  return useQuery({ queryKey: KEY, queryFn: () => flushOutbox().then(api.dismissed), staleTime: 30_000 })
}

/** Takes a title out of every cached recommendation row at once ("liked, not watched yet" is the viewer's own list). */
function dropFromRecs(qc: QueryClient, item: Item) {
  qc.setQueriesData<Recommendations>({ queryKey: RECS }, (old) =>
    old && {
      ...old,
      rows: old.rows.map((r) => (r.kind === 'liked_unwatched' ? r : { ...r, items: r.items.filter((i) => !same(i, item)) })),
    },
  )
}

type Vars = { item: Item; dismiss: boolean }

/** Optimistic "Kein Interesse" / "Wieder empfehlen"; the server's next answer leaves the title out (or in) as well. */
export function useDismissMutation() {
  const qc = useQueryClient()
  return useMutation({
    mutationKey: MUTATE,
    // offline the change is kept by the outbox (api.ts) instead of a silently paused mutation
    networkMode: 'always',
    mutationFn: ({ item, dismiss }: Vars) => (dismiss ? api.dismiss(item) : api.undismiss(item.type, item.id)),
    onMutate: async ({ item, dismiss }: Vars) => {
      await qc.cancelQueries({ queryKey: KEY })
      const prev = qc.getQueryData<Item[]>(KEY)
      qc.setQueryData<Item[]>(KEY, (old) => {
        const rest = (old ?? []).filter((x) => !same(x, item))
        return dismiss ? [toItem(item), ...rest] : rest
      })
      if (dismiss) dropFromRecs(qc, item)
      return { prev }
    },
    onError: (_err, _vars, ctx) => {
      if (ctx?.prev) qc.setQueryData(KEY, ctx.prev)
    },
    onSettled: () => {
      // quick taps in a row: refetch once the last one is through, or an early answer undoes later taps
      if (qc.isMutating({ mutationKey: MUTATE }) > 1) return
      void qc.invalidateQueries({ queryKey: KEY })
      void qc.invalidateQueries({ queryKey: RECS })
    },
  })
}

/** "Kein Interesse" with "Rückgängig" in the toast: undo puts the rows back exactly as they were. */
export function useDismissActions() {
  const qc = useQueryClient()
  const m = useDismissMutation()
  const { t } = useI18n()
  const dismiss = (item: Item) => {
    const before = qc.getQueriesData<Recommendations>({ queryKey: RECS })
    m.mutate({ item, dismiss: true })
    showUndo(t('dismiss.done', { title: item.title }), () => {
      before.forEach(([key, data]) => qc.setQueryData(key, data))
      m.mutate({ item, dismiss: false })
    })
  }
  const restore = (item: Item) => m.mutate({ item, dismiss: false })
  return { dismiss, restore, pending: m.isPending }
}

/** Dismissed or not, and the toggle, for one title (title page). */
export function useToggleDismiss(item: Item | undefined) {
  const { data } = useDismissed()
  const dismissed = !!item && !!data?.some((x) => same(x, item))
  const { dismiss, restore } = useDismissActions()
  const toggle = () => {
    if (item) (dismissed ? restore : dismiss)(item)
  }
  return { dismissed, toggle }
}
