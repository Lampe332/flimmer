import type { FreeHit } from '../../lib/extra'

/** The broadcasters of the filter bar: `id` as the server spells it, `name` as the broadcaster writes itself. */
export const CHANNELS = [
  { id: 'ARD', name: 'ARD' },
  { id: 'ZDF', name: 'ZDF' },
  { id: 'ARTE.DE', name: 'arte' },
  { id: '3Sat', name: '3sat' },
  { id: 'SRF', name: 'SRF' },
  { id: 'ORF', name: 'ORF' },
  { id: 'BR', name: 'BR' },
  { id: 'WDR', name: 'WDR' },
  { id: 'NDR', name: 'NDR' },
  { id: 'MDR', name: 'MDR' },
  { id: 'SWR', name: 'SWR' },
  { id: 'HR', name: 'HR' },
  { id: 'RBB', name: 'rbb' },
  { id: 'KiKA', name: 'KiKA' },
] as const

/** Quiet tones for the lettered card, all dark enough for the light text. */
const TONES: Record<string, string> = {
  ard: '#1c3a6b',
  zdf: '#7a3f14',
  arte: '#8c3220',
  '3sat': '#74203f',
  srf: '#6e2323',
  orf: '#872030',
  br: '#1a5476',
  wdr: '#17406c',
  ndr: '#1f4a5e',
  mdr: '#0f5268',
  swr: '#3b3f6d',
  hr: '#224d80',
  rbb: '#6d2036',
  kika: '#1b6158',
  phoenix: '#0f565c',
  'internet archive': '#4b4335',
}

const base = (channel: string) => channel.toLowerCase().replace(/[.-](de|fr|tivi)$/, '')

export function channelName(channel: string): string {
  const b = base(channel)
  return CHANNELS.find((c) => base(c.id) === b)?.name ?? channel
}

export function channelTone(channel: string): string {
  return TONES[base(channel)] ?? '#2c3560'
}

const plain = (s: string) => s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim()

/** Entries of one key are versions of the same film or episode (normal, audio description, original sound). */
export function versionKey(h: FreeHit): string {
  return h.season !== null && h.episode !== null ? `${plain(h.topic)}|${h.season}|${h.episode}` : `${plain(h.topic)}|${plain(h.title)}`
}

/** One card per film: the normal version if there is one, otherwise the first that came. Keeps the order. */
export function mainVersions(hits: FreeHit[]): FreeHit[] {
  const by = new Map<string, FreeHit>()
  for (const h of hits) {
    const k = versionKey(h)
    const had = by.get(k)
    if (!had || (had.note !== null && h.note === null)) by.set(k, h)
  }
  return [...by.values()]
}
