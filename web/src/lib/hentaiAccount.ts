import { useRef } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { useI18n } from '../i18n'
import { showAction } from '../components/Toasts'
import { useHentaiPrefs } from './hentaiPrefs'

export interface Account { name: string | null; enabled: boolean }
export const accountKey = ['hentai-account'] as const
export async function accountRequest<T>(suffix = '', method = 'GET', body?: object): Promise<T> {
  const response = await fetch('/api/hentai/account' + suffix, {
    method, cache: 'no-store', headers: body ? { 'Content-Type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  })
  if (!response.ok) throw new Error(String(response.status))
  return response.json()
}
export function useAccount(enabled = true) {
  return useQuery({ queryKey: accountKey, queryFn: () => accountRequest<Account>(), enabled, retry: false, staleTime: 30_000 })
}

// Only called from actual playback. No history import, manual ticks or list actions.
export function useEpisodeTracking(mediaId?: number | null, episode?: number) {
  const { online, privateMode } = useHentaiPrefs()
  const { lang } = useI18n()
  const cache = useQueryClient()
  const eligible = online && !privateMode && !!mediaId && !!episode && Number.isInteger(episode)
  const account = useAccount(eligible)
  const sent = useRef('')
  return (time: number, duration: number) => {
    const key = mediaId + '/' + episode
    if (!eligible || !account.data?.enabled || !Number.isFinite(duration) || !Number.isFinite(time)
      || duration <= 0 || time < duration * 0.96 || sent.current === key) return
    sent.current = key
    void accountRequest('/progress', 'POST', { mediaId, episode }).catch(() => {
      // The section may have been locked while playback was winding down.
      if (!cache.getQueryData(accountKey)) return
      void cache.invalidateQueries({ queryKey: accountKey })
      showAction('anilist-sync', lang === 'de' ? 'AniList konnte den Fortschritt nicht übernehmen.' : 'Could not update progress on AniList.',
        lang === 'de' ? 'Schließen' : 'Close', () => {})
    })
  }
}
