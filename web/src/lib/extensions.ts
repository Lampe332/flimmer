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
  /** Installed here as a local extension from the builder: marketplaces leave it alone. */
  local?: boolean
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
  /** Unix milliseconds of the last update check, absent before the first. */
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
  /** Installed from the extension builder on this device only: never synced, never updated by a marketplace. */
  local?: boolean
  source?: 'local' | 'marketplace'
}

/** A synced extension that is not here (yet): `waiting` until a marketplace offers its version, `error` is retried. */
export interface Pending {
  version: string
  status: 'waiting' | 'error'
  reason: string
}

/** One extension in full (`GET /extensions/{id}/details`). */
export interface ExtDetails {
  version: string
  /** The websites its links and code name. */
  hosts: string[]
  /** Those the installed version does not name. */
  newHosts: string[]
  /** What is new in this version, in the author's words. */
  changes?: string | null
  source?: string | null
  /** Offers only: the marketplace names a checksum. */
  checked?: boolean | null
}

/** An update that waits for a yes: its new version names websites the installed one does not. */
export interface HostAsk {
  version: string
  newHosts: string[]
}

export interface InstalledList {
  extensions: Installed[]
  /** By id: what the sync with the other devices still waits for. */
  pending: Record<string, Pending>
}

// ---------- extension builder (`/extensions/playground/*`, PC only) ----------

/** A manifest as the builder edits it (see docs/EXTENSIONS.md); a torrent provider carries its code in `payload`. */
export type BuilderManifest = Record<string, unknown>

/** One thing wrong with a manifest: the field (`id`, `data.movie`, ...) and why. */
export interface ManifestProblem {
  field: string
  reason: string
}

export interface ValidateResult {
  ok: boolean
  problems: ManifestProblem[]
  id?: string
  type?: ExtKind
}

export interface LogLine {
  level: 'info' | 'warn' | 'error'
  text: string
}

/** A torrent hit mapped like a real search maps it. */
export interface TestHit {
  source: string
  infohash: string
  name: string
  size: number
  seeders: number
  leechers: number
  trackers: string[]
  file_index: number | null
  exact: boolean
  added: number | null
  languages: string[]
  no_seeds: boolean
}

export interface ScriptError {
  message: string
  line?: number
  column?: number
}

/** A title the stream templates are filled for; `imdb` is looked up through TMDB when missing and needed. */
export interface TestTitle {
  tmdb: number
  type: 'movie' | 'tv'
  season?: number
  episode?: number
  imdb?: string
}

export interface TestLink {
  title: TestTitle
  url?: string
  /** Why no link could be filled. */
  error?: string
  /** With `check`: the HTTP status, or why the request failed. */
  status?: number
  checkError?: string
}

/** `ok: false` with `problems` when the manifest is invalid; otherwise the run of its type. */
export interface RunResult {
  ok: boolean
  problems: ManifestProblem[]
  type?: ExtKind
  // torrent provider
  hits?: TestHit[]
  /** Answer entries that were no usable hit. */
  skipped?: number
  logs?: LogLine[]
  ms?: number
  error?: ScriptError
  // stream provider
  links?: TestLink[]
}

export type RunRequest =
  | { manifest: BuilderManifest; query?: string; search?: Record<string, unknown> }
  | { manifest: BuilderManifest; title?: TestTitle; titles?: TestTitle[]; check?: boolean }

const post = (body: unknown): RequestInit => ({ method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })

const json = (body: unknown): RequestInit => ({ method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })

export const extApi = {
  links: () => request<{ links: string[] }>('/extensions/marketplaces').then((r) => r.links),
  setLinks: (links: string[]) => request<{ links: string[] }>('/extensions/marketplaces', json({ links })).then((r) => r.links),
  marketplace: () => request<Marketplace>('/extensions/marketplace'),
  /** The list from last time, at once. */
  keptMarketplace: () => request<Marketplace>('/extensions/marketplace?kept=true'),
  details: (id: string, offered: boolean) => request<ExtDetails>(`/extensions/${encodeURIComponent(id)}/details${offered ? '?offered=true' : ''}`),
  restore: (id: string) => request<unknown>(`/extensions/${encodeURIComponent(id)}/restore`, { method: 'POST' }),
  /** A marketplace link as a QR code for the Flimmer app on another device. */
  share: (link: string) => request<{ link: string; qr: string | null }>('/extensions/marketplaces/share', post({ link })),
  installed: () => request<Partial<InstalledList>>('/extensions').then((r): InstalledList => ({ extensions: r.extensions ?? [], pending: r.pending ?? {} })),
  install: (id: string) => request<unknown>(`/extensions/${encodeURIComponent(id)}/install`, { method: 'POST' }),
  update: (id: string, hosts: string[] = []) => request<{ version: string; newHosts?: string[] }>(`/extensions/${encodeURIComponent(id)}/update`, post({ hosts })),
  remove: (id: string) => request<unknown>(`/extensions/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  setEnabled: (id: string, enabled: boolean) => request<unknown>(`/extensions/${encodeURIComponent(id)}/enabled`, json({ enabled })),
  validate: (manifest: BuilderManifest) => request<ValidateResult>('/extensions/playground/validate', post({ manifest })),
  run: (req: RunRequest) => request<RunResult>('/extensions/playground/run', post(req)),
  /** Installs as a local extension of this device; an id of a marketplace extension is refused (409). */
  installLocal: (manifest: BuilderManifest) =>
    request<{ id: string; name: string; version: string; type: ExtKind; local: true }>('/extensions/playground/install', post({ manifest })),
  /** Writes `<id>.json` into the Downloads (Windows) or media (Android) folder; a browser download does not work in the app windows. */
  exportFile: (manifest: BuilderManifest) => request<{ path: string }>('/extensions/playground/export', post({ manifest })),
}

const LINKS = ['ext-links']
const MARKET = ['ext-market']
const INSTALLED = ['extensions']
const ASKS = ['ext-asks']

/** Everything that reads the installed sources: the lists here, the scan's websites, the torrent search. */
function refresh(qc: QueryClient) {
  for (const key of [MARKET, INSTALLED, ['ext-details'], ['providers'], ['torrent-search'], ['torrent-sources'], ['torrents-for']]) void qc.invalidateQueries({ queryKey: key })
}

export const useExtLinks = () => useQuery({ queryKey: LINKS, queryFn: extApi.links, retry: false })
/** The offers: last time's list first (`isPlaceholderData`), then the fresh one. */
export function useMarketplace(enabled = true) {
  const kept = useQuery({ queryKey: ['ext-market-kept'], queryFn: extApi.keptMarketplace, retry: false, enabled, gcTime: 0 })
  return useQuery({
    queryKey: MARKET,
    queryFn: extApi.marketplace,
    retry: false,
    enabled,
    staleTime: 30_000,
    placeholderData: kept.data?.extensions.length ? kept.data : undefined,
  })
}
export const useExtDetails = (id: string, offered: boolean, enabled: boolean) =>
  useQuery({ queryKey: ['ext-details', id, offered], queryFn: () => extApi.details(id, offered), retry: false, enabled, staleTime: 60_000 })

type Asks = Record<string, HostAsk>
/** Updates that wait for a yes, by id. */
export const useHostAsks = () => useQuery<Asks>({ queryKey: ASKS, queryFn: () => ({}), initialData: {}, staleTime: Infinity }).data
function setAsk(qc: QueryClient, id: string, ask: HostAsk | null) {
  qc.setQueryData<Asks>(ASKS, (old) => {
    const { [id]: _, ...rest } = old ?? {}
    return ask ? { ...rest, [id]: ask } : rest
  })
}
export function useDropAsk() {
  const qc = useQueryClient()
  return (id: string) => setAsk(qc, id, null)
}
async function update(qc: QueryClient, id: string, hosts?: string[]) {
  const r = await extApi.update(id, hosts)
  setAsk(qc, id, r.newHosts?.length ? { version: r.version, newHosts: r.newHosts } : null)
}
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

type Action = { do: 'install' | 'remove' | 'restore'; id: string } | { do: 'update'; id: string; hosts?: string[] } | { do: 'enable'; id: string; on: boolean }

/** Install, update, remove, take back, switch. Each row has its own, so several can run at once. */
export function useExtAction() {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: async (a: Action) => {
      if (a.do === 'enable') return extApi.setEnabled(a.id, a.on)
      if (a.do === 'update') return update(qc, a.id, a.hosts)
      return extApi[a.do](a.id)
    },
    onMutate: (a) => {
      if (a.do !== 'enable') return
      qc.setQueryData<InstalledList>(INSTALLED, (old) => old && { ...old, extensions: old.extensions.map((x) => (x.id === a.id ? { ...x, enabled: a.on } : x)) })
    },
    onSettled: () => refresh(qc),
  })
}

/** Builder: installs a manifest as a local extension and refreshes every list that shows sources. */
export function useInstallLocal() {
  const qc = useQueryClient()
  return useMutation({ mutationFn: extApi.installLocal, onSuccess: () => refresh(qc) })
}

/** Updates one after another. */
export function useUpdateAll() {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: async (ids: string[]) => {
      // One that fails or has to ask does not hold up the others.
      const failed: unknown[] = []
      for (const id of ids) await update(qc, id).catch((e: unknown) => failed.push(e))
      if (failed.length) throw failed[0]
    },
    onSettled: () => refresh(qc),
  })
}
