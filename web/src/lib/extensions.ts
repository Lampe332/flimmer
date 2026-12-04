import { useMutation, useQuery, useQueryClient, type QueryClient } from '@tanstack/react-query'
import { request } from './api'

/** What an extension adds: stream websites for the scan, or a torrent search. */
export type ExtKind = 'stream-provider' | 'torrent-provider'

/** One offer of the marketplaces, with what is installed of it. */
export interface Offer {
  id: string
  name: string
  version: string
  type: ExtKind
  author: string
  description: string
  lang: string
  /** The marketplace link that offers it. */
  source: string
  installed: boolean
  installedVersion: string | null
  enabled: boolean | null
  updateAvailable: boolean
}

/** One marketplace link as the server read it: `ok: false` carries its error. */
export interface MarketSource {
  link: string
  url: string
  ok: boolean
  error?: string | null
  count: number
  skipped?: number
}

export interface Marketplace {
  sources: MarketSource[]
  extensions: Offer[]
  /** Unix seconds of the last update check, absent before the first. */
  lastCheck: number | null
}

/** An installed extension. `updateAvailable` and `latestVersion` come from the daily check. */
export interface Installed {
  id: string
  name: string
  version: string
  type: ExtKind
  author: string
  description: string
  lang: string
  enabled: boolean
  updateAvailable: boolean
  latestVersion: string | null
}

/** A synced extension that is not here (yet): `waiting` until a marketplace offers its version, `error` is retried. */
export interface Pending {
  version: string
  status: 'waiting' | 'error'
  reason: string
}

export interface InstalledList {
  extensions: Installed[]
  /** By id: what the sync with the other devices still waits for. */
  pending: Record<string, Pending>
}

const json = (body: unknown): RequestInit => ({ method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })

export const extApi = {
  links: () => request<{ links: string[] }>('/extensions/marketplaces').then((r) => r.links),
  setLinks: (links: string[]) => request<{ links: string[] }>('/extensions/marketplaces', json({ links })).then((r) => r.links),
  marketplace: () => request<Marketplace>('/extensions/marketplace'),
  installed: () => request<Partial<InstalledList>>('/extensions').then((r): InstalledList => ({ extensions: r.extensions ?? [], pending: r.pending ?? {} })),
  install: (id: string) => request<unknown>(`/extensions/${encodeURIComponent(id)}/install`, { method: 'POST' }),
  update: (id: string) => request<unknown>(`/extensions/${encodeURIComponent(id)}/update`, { method: 'POST' }),
  remove: (id: string) => request<unknown>(`/extensions/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  setEnabled: (id: string, enabled: boolean) => request<unknown>(`/extensions/${encodeURIComponent(id)}/enabled`, json({ enabled })),
}

const LINKS = ['ext-links']
const MARKET = ['ext-market']
const INSTALLED = ['extensions']

/** Everything that reads the installed sources: the lists here, the scan's websites, the torrent search. */
function refresh(qc: QueryClient) {
  for (const key of [MARKET, INSTALLED, ['providers'], ['torrent-search'], ['torrent-sources'], ['torrents-for']]) void qc.invalidateQueries({ queryKey: key })
}

export const useExtLinks = () => useQuery({ queryKey: LINKS, queryFn: extApi.links, retry: false })
export const useMarketplace = (enabled = true) => useQuery({ queryKey: MARKET, queryFn: extApi.marketplace, retry: false, enabled, staleTime: 30_000 })
export const useInstalled = () => useQuery({ queryKey: INSTALLED, queryFn: extApi.installed, retry: false, select: (r) => r.extensions })
export const usePending = () => useQuery({ queryKey: INSTALLED, queryFn: extApi.installed, retry: false, select: (r) => r.pending })

export function useSetLinks() {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: extApi.setLinks,
    onSuccess: (links) => {
      qc.setQueryData(LINKS, links)
      void qc.invalidateQueries({ queryKey: MARKET })
    },
  })
}

/** Install, update, remove, switch: one mutation per action, each refreshing every list that shows sources. */
export function useExtAction() {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: async (a: { do: 'install' | 'update' | 'remove'; id: string } | { do: 'enable'; id: string; on: boolean }) => {
      if (a.do === 'enable') return extApi.setEnabled(a.id, a.on)
      if (a.do === 'remove') return extApi.remove(a.id)
      return a.do === 'install' ? extApi.install(a.id) : extApi.update(a.id)
    },
    onMutate: (a) => {
      if (a.do !== 'enable') return
      qc.setQueryData<InstalledList>(INSTALLED, (old) => old && { ...old, extensions: old.extensions.map((x) => (x.id === a.id ? { ...x, enabled: a.on } : x)) })
    },
    onSettled: () => refresh(qc),
  })
}

/** Updates one after another (the server installs one at a time). */
export function useUpdateAll() {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: async (ids: string[]) => {
      for (const id of ids) await extApi.update(id)
    },
    onSettled: () => refresh(qc),
  })
}
