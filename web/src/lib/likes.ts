import { useSyncExternalStore } from 'react'
import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { getLang } from '../i18n'
import { api, flushOutbox, onOutboxSent, toItem, type Item, type MediaType } from './api'

const KEY = ['likes'] as const
const RECS = ['recommendations'] as const
const MUTATE = ['like-toggle'] as const

let hooked = false

export function useLikes() {
  const qc = useQueryClient()
  if (!hooked) {
    hooked = true
    onOutboxSent(() => {
      void qc.invalidateQueries({ queryKey: KEY })
      void qc.invalidateQueries({ queryKey: RECS })
    })
  }
  // queued likes go first, so the list never shows the server's older state
  return useQuery({ queryKey: KEY, queryFn: () => flushOutbox().then(api.likes), staleTime: 30_000 })
}

const MIX_KEY = 'flimmer.forYouMix'
const readMix = () => {
  try {
    return Number(sessionStorage.getItem(MIX_KEY)) || 0
  } catch {
    return 0
  }
}
let mix = readMix()
const mixListeners = new Set<() => void>()
const subscribeMix = (l: () => void) => {
  mixListeners.add(l)
  return () => void mixListeners.delete(l)
}

/** "For you" once more: a new draw from the best matches, built with the newest likes and watched titles. */
export function remixForYou() {
  mix = 1 + Math.floor(Math.random() * 2 ** 31)
  try {
    sessionStorage.setItem(MIX_KEY, String(mix))
  } catch {
    // private mode: the draw still holds for this page
  }
  mixListeners.forEach((l) => l())
}

/** "Für dich" and "Weil du X mochtest". The server caches for hours; a like/unlike refreshes it. */
export function useRecommendations(type?: MediaType) {
  const draw = useSyncExternalStore(subscribeMix, () => mix)
  const q = useQuery({
    queryKey: [...RECS, type ?? 'all', getLang(), draw],
    queryFn: () => api.recommendations(type, draw),
    staleTime: 5 * 60_000,
    // a new draw keeps the old rows on screen until its answer is there
    placeholderData: keepPreviousData,
    // the first answer may be a quick one from the newest likes, a new draw is rebuilt: poll until the full one is there
    refetchInterval: (q) => (q.state.data?.updating ? (draw ? 1200 : 4000) : false),
  })
  /** a new draw is on its way */
  const remixing = q.isPlaceholderData || (draw !== 0 && !!q.data?.updating)
  return Object.assign(q, { remixing })
}

type Toggle = { item: Item; like: boolean }

/** Optimistic like/unlike for any title: one mutation a whole wall of covers can share. */
export function useLikeMutation() {
  const qc = useQueryClient()
  return useMutation({
    mutationKey: MUTATE,
    // offline the change is kept by the outbox (api.ts) instead of a silently paused mutation
    networkMode: 'always',
    mutationFn: ({ item: it, like }: Toggle) => (like ? api.likeAdd(it) : api.likeRemove(it.type, it.id)),
    onMutate: async ({ item: it, like }: Toggle) => {
      await qc.cancelQueries({ queryKey: KEY })
      const prev = qc.getQueryData<Item[]>(KEY)
      qc.setQueryData<Item[]>(KEY, (old = []) => {
        const rest = old.filter((x) => !(x.id === it.id && x.type === it.type))
        return like ? [toItem(it), ...rest] : rest
      })
      return { prev }
    },
    onError: (_err, _vars, ctx) => {
      if (ctx?.prev) qc.setQueryData(KEY, ctx.prev)
    },
    onSettled: () => {
      // many quick taps in a row: refetch once the last one is through, or an early answer undoes later taps
      if (qc.isMutating({ mutationKey: MUTATE }) > 1) return
      void qc.invalidateQueries({ queryKey: KEY })
      void qc.invalidateQueries({ queryKey: RECS })
    },
  })
}

/** Like state + optimistic like/unlike for one title. */
export function useToggleLike(item: Item | undefined) {
  const { data } = useLikes()
  const liked = !!item && !!data?.some((x) => x.id === item.id && x.type === item.type)
  const mutation = useLikeMutation()

  const toggle = () => {
    if (item) mutation.mutate({ item, like: !liked })
  }

  return { liked, toggle, pending: mutation.isPending, failed: mutation.isError }
}
