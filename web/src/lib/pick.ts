import type { AudioLang, Filter, ScanResult, Track, Variant } from './api'

const CODES: Record<Exclude<AudioLang, 'any'>, string[]> = {
  de: ['de', 'ger', 'deu'],
  en: ['en', 'eng'],
}
const NAMES: Record<Exclude<AudioLang, 'any'>, string[]> = {
  de: ['deutsch', 'german'],
  en: ['english', 'englisch'],
}

function hasLanguage(tracks: Track[], want: AudioLang): boolean {
  if (want === 'any') return true
  return tracks.some((t) => {
    const lang = (t.lang ?? '').toLowerCase().split('-')[0] ?? ''
    const name = (t.name ?? '').toLowerCase()
    return CODES[want].includes(lang) || NAMES[want].some((n) => name.includes(n))
  })
}

type Fit = { height: boolean; lang: boolean }

export function fit(r: ScanResult, f: Filter): Fit {
  return {
    height: f.min_height === 0 || (r.max_height ?? 0) >= f.min_height,
    lang: hasLanguage(r.audio, f.audio_lang),
  }
}

/** Playable results, best first: filter matches win, the sort setting breaks ties. */
export function rank(results: ScanResult[], f: Filter): ScanResult[] {
  const h = (r: ScanResult) => r.max_height ?? 0
  const b = (r: ScanResult) => r.max_bandwidth ?? 0
  const ms = (r: ScanResult) => r.ms ?? Number.MAX_SAFE_INTEGER
  const tie: Record<Filter['sort'], (a: ScanResult, z: ScanResult) => number> = {
    quality: (a, z) => h(z) - h(a) || b(z) - b(a) || ms(a) - ms(z),
    bitrate: (a, z) => b(z) - b(a) || h(z) - h(a) || ms(a) - ms(z),
    speed: (a, z) => ms(a) - ms(z) || h(z) - h(a) || b(z) - b(a),
  }
  return results
    .filter((r) => r.status === 'ok' && r.stream_id)
    .sort((a, z) => {
      const fa = fit(a, f)
      const fz = fit(z, f)
      return Number(fz.height) - Number(fa.height) || Number(fz.lang) - Number(fa.lang) || tie[f.sort](a, z)
    })
}

/** Height that is good enough to start right away when no minimum is set under Einstellungen. */
const WISH_HEIGHT = 1080

/** The source has the wanted resolution and audio language: playback may start without waiting for the rest of the scan. */
export function meetsWish(r: ScanResult, f: Filter): boolean {
  return (r.max_height ?? 0) >= (f.min_height || WISH_HEIGHT) && hasLanguage(r.audio, f.audio_lang)
}

/**
 * What the automatic start still waits for while the scan runs, given the best source found so far:
 * `taller`: a provider that is still open (pending or running) is known for a higher resolution than `best`;
 * `unknown`: none of those, but an open provider has no height on record yet; null: nothing better can come.
 */
export function awaited(results: ScanResult[], best: ScanResult): 'taller' | 'unknown' | null {
  const open = results.filter((r) => r.status === 'pending' || r.status === 'running')
  const height = best.max_height ?? 0
  if (open.some((r) => (r.known_height ?? 0) > height)) return 'taller'
  return open.some((r) => r.known_height == null) ? 'unknown' : null
}

/** Seeders from which a torrent is labelled "Startet schnell", and below which "Startet langsam" (as in the torrent rows). */
const FAST_SEEDS = 25
const SLOW_SEEDS = 10

/** The word shown instead of a seeder count; null between the two limits and when no source reports seeders. */
export function startSpeed(seeders: number, unknown?: boolean): 'fast' | 'slow' | null {
  if (unknown && seeders === 0) return null
  return seeders >= FAST_SEEDS ? 'fast' : seeders < SLOW_SEEDS ? 'slow' : null
}

/** Seeders a torrent needs before the automatic choice trusts it to stream smoothly. */
const TORRENT_MIN_SEEDS = 10
/** A resolution win alone needs a well seeded torrent. */
const TORRENT_HEIGHT_SEEDS = 25

/**
 * Recommendation rule between the best provider stream and the best torrent (both already ranked by the saved
 * filter). It only marks the torrent as the better choice and offers it as a button: a torrent never starts on its own.
 * Providers stay first: they start in seconds and leave nothing on disk. The torrent only wins when it clearly
 * beats them for this filter AND is healthy (at least TORRENT_MIN_SEEDS seeders, meets the minimum height, no CAM):
 *   1. language: an audio language is wanted, the torrent has it and the best provider does not;
 *   2. resolution: the torrent is at least one step sharper (e.g. 1080p over 720p), has TORRENT_HEIGHT_SEEDS
 *      seeders, and is not worse on the wanted language than the provider.
 * Without any playable provider the torrent is only suggested, never started on its own: starting a torrent opens
 * the VPN tunnel and writes the file to disk, so that stays a click.
 */
export function torrentBeatsProvider(
  provider: ScanResult | undefined,
  torrent: { height: number | null; seeders: number; belowMin: boolean; cam: boolean; hasLang: boolean } | undefined,
  f: Filter,
): boolean {
  if (!provider || !torrent) return false
  if (torrent.seeders < TORRENT_MIN_SEEDS || torrent.belowMin || torrent.cam) return false
  const pFit = fit(provider, f)
  if (f.audio_lang !== 'any' && torrent.hasLang && !pFit.lang) return true
  // An unknown provider resolution is no reason to switch.
  const sharper = provider.max_height !== null && (torrent.height ?? 0) > provider.max_height && (torrent.height ?? 0) >= 720
  const langOk = f.audio_lang === 'any' || torrent.hasLang || !pFit.lang
  return sharper && langOk && torrent.seeders >= TORRENT_HEIGHT_SEEDS
}

/**
 * Sources left when the playing one (`activeKey`: a provider id or `t:<infohash>`) breaks: playable providers plus
 * listed torrents, without the playing one.
 */
export function otherSources(ranked: ScanResult[], torrentHashes: string[], activeKey: string | null | undefined): number {
  return (
    ranked.filter((r) => r.provider_id !== activeKey).length + torrentHashes.filter((h) => `t:${h}` !== activeKey).length
  )
}

/** Index into the server's variant list (best first) for a level the player reports. */
export function variantIndex(variants: Variant[], height: number, bitrate: number): number {
  const exact = variants.findIndex((v) => v.height === height && v.bandwidth === bitrate)
  if (exact >= 0) return exact
  const byHeight = variants.findIndex((v) => v.height === height)
  return byHeight >= 0 ? byHeight : 0
}
