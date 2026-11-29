import { useMemo } from 'react'
import { useQuery } from '@tanstack/react-query'
import { api, type Filter, type ScanResult } from '../../lib/api'
import { fit, rank } from '../../lib/pick'
import { usePrefs } from '../../lib/prefs'

/**
 * Provider streams, best first. Sorted by quality, the server's `quality` (real picture: bitrate counted up to what the
 * resolution can show) decides, so a thin 4K loses to a 1080p with more bits; the settings' height and language
 * wishes stay first, a tie goes to the faster source. Results without `quality` (an older scan) keep the height order.
 * With `noAds` (ids of sites without ads, setting "prefer ad-free sites"), those come first among sources that are
 * otherwise equal: when sorting by quality only after wishes and real quality, so an ad-free site never beats a
 * better picture; with other sort orders right after the wishes.
 */
export function rankSources(results: ScanResult[], f: Filter, noAds?: ReadonlySet<string>): ScanResult[] {
  const ranked = rank(results, f)
  const wish = (a: ScanResult, z: ScanResult) => {
    const fa = fit(a, f)
    const fz = fit(z, f)
    return Number(fz.height) - Number(fa.height) || Number(fz.lang) - Number(fa.lang)
  }
  const ads = (a: ScanResult, z: ScanResult) => (noAds ? Number(noAds.has(z.provider_id)) - Number(noAds.has(a.provider_id)) : 0)
  if (f.sort !== 'quality') return noAds ? ranked.sort((a, z) => wish(a, z) || ads(a, z)) : ranked
  const q = (r: ScanResult) => r.quality ?? null
  const ms = (r: ScanResult) => r.ms ?? Number.MAX_SAFE_INTEGER
  return ranked.sort((a, z) => {
    const first = wish(a, z)
    if (first) return first
    const qa = q(a)
    const qz = q(z)
    if (qa === null || qz === null) return (z.max_height ?? 0) - (a.max_height ?? 0) || ads(a, z) || ms(a) - ms(z)
    return qz - qa || (z.max_height ?? 0) - (a.max_height ?? 0) || ads(a, z) || ms(a) - ms(z)
  })
}

/** Ids of the sites marked without ads (providers.json `no_ads`), when the setting is on; else undefined. */
export function useNoAds(): ReadonlySet<string> | undefined {
  const { preferNoAds } = usePrefs()
  const list = useQuery({ queryKey: ['providers'], queryFn: api.providers, enabled: preferNoAds, retry: false, staleTime: 60_000 }).data
  const ids = preferNoAds && list ? list.filter((p) => p.no_ads).map((p) => p.id).join(',') : null
  return useMemo(() => (ids === null ? undefined : new Set(ids ? ids.split(',') : [])), [ids])
}
