import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { request } from './api'
import { useRole } from './session'

/** `permission`: Android first asks whether Flimmer may install apps. */
export type UpdateState = 'idle' | 'checking' | 'downloading' | 'verifying' | 'ready' | 'permission' | 'installing' | 'failed'
export type UpdateError = 'offline' | 'no_digest' | 'mismatch' | 'disk' | 'install'

export interface Update {
  /** False in builds that do not update themselves; nothing about updates shows then. */
  supported: boolean
  current: string
  /** Look for new versions by itself. */
  auto: boolean
  /** The newer version, null = none known. */
  version: string | null
  notes: string | null
  /** The window for `version` opened by itself already. */
  seen: boolean
  state: UpdateState
  bytes: number
  total: number
  error: UpdateError | null
}

const call = (method: string, path = '', body?: unknown) =>
  request<Update>(`/update${path}`, {
    method,
    ...(body === undefined ? {} : { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }),
  })

export const updateApi = {
  set: (change: { auto?: boolean; seen?: string }) => call('PUT', '', change),
  check: () => call('POST', '/check'),
  download: () => call('POST', '/download'),
  cancel: () => call('DELETE', '/download'),
  install: () => call('POST', '/install'),
}

const BUSY = new Set<UpdateState>(['checking', 'downloading', 'verifying', 'permission', 'installing'])
export const isBusy = (u: Update) => BUSY.has(u.state)

const KEY = ['update']

/** The update as the server knows it; undefined on paired devices, on older servers and where updates are off. */
export function useUpdate(): Update | undefined {
  const pc = useRole() === 'pc'
  const { data } = useQuery({
    queryKey: KEY,
    queryFn: () => request<Update>('/update'),
    enabled: pc,
    retry: false,
    staleTime: 10_000,
    // The server looks 20 seconds after its start and then twice a day.
    refetchInterval: (q) => {
      const u = q.state.data
      if (!u?.supported) return false
      if (isBusy(u)) return 700
      return !u.version && performance.now() < 120_000 ? 15_000 : 30 * 60_000
    },
    refetchIntervalInBackground: true,
  })
  return pc && data?.supported ? data : undefined
}

/** Runs one of `updateApi`; every answer is the new state. */
export function useUpdateCall() {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: (run: () => Promise<Update>) => run(),
    onSuccess: async (next) => {
      await qc.cancelQueries({ queryKey: KEY })
      qc.setQueryData(KEY, next)
    },
  })
}

/** What "try again" has to do after an error. */
export const retryOf = (error: UpdateError | null) => (error === 'install' ? updateApi.install : error === 'no_digest' ? updateApi.check : updateApi.download)
