import type { Filter, ScanResult } from '../../lib/api'
import { fit, rank } from '../../lib/pick'

/**
 * Provider streams, best first. Sorted by quality, the server's `quality` (real picture: bitrate counted up to what the
 * resolution can show) decides, so a thin 4K loses to a 1080p with more bits; the settings' height and language
 * wishes stay first, a tie goes to the faster source. Results without `quality` (an older scan) keep the height order.
 */
export function rankSources(results: ScanResult[], f: Filter): ScanResult[] {
  const ranked = rank(results, f)
  if (f.sort !== 'quality') return ranked
  const q = (r: ScanResult) => r.quality ?? null
  const ms = (r: ScanResult) => r.ms ?? Number.MAX_SAFE_INTEGER
  return ranked.sort((a, z) => {
    const fa = fit(a, f)
    const fz = fit(z, f)
    const wish = Number(fz.height) - Number(fa.height) || Number(fz.lang) - Number(fa.lang)
    if (wish) return wish
    const qa = q(a)
    const qz = q(z)
    if (qa === null || qz === null) return (z.max_height ?? 0) - (a.max_height ?? 0) || ms(a) - ms(z)
    return qz - qa || (z.max_height ?? 0) - (a.max_height ?? 0) || ms(a) - ms(z)
  })
}
