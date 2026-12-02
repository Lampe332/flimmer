/** One subtitle the player can show: its own (hls.js, torrent file) or one from the server list. */
export type SubCandidate = { id: number; lang: string | null; source: string; forced?: boolean; hi?: boolean }
/** The viewer's last pick for a movie or a whole series: off, or what the track was like. */
export type SubMemory = { off: true } | { off?: false; lang: string | null; source: string; hi: boolean; forced: boolean }

const memoryKey = (titleKey: string) => `flimmer.subPick.${titleKey}`
export function readSubMemory(titleKey: string): SubMemory | null {
  try {
    const raw = localStorage.getItem(memoryKey(titleKey))
    return raw ? (JSON.parse(raw) as SubMemory) : null
  } catch {
    return null
  }
}
export function rememberSub(titleKey: string, track: SubCandidate | null) {
  const m: SubMemory = track ? { lang: track.lang, source: track.source, hi: !!track.hi, forced: !!track.forced } : { off: true }
  try {
    localStorage.setItem(memoryKey(titleKey), JSON.stringify(m))
  } catch {
    /* private window: the pick lasts for this title only */
  }
}

/**
 * The subtitle to start with (id, or -1 = off), like Seanime's pickTrack: the remembered pick for this title →
 * the wanted language (full, not for the hard of hearing) → the fallback language translated into the wanted one →
 * the fallback language itself → hearing-impaired tracks when nothing else exists → off. With `want` "off" only a
 * forced track in the sound's language is shown. `skip` holds tracks that failed to load.
 */
export function chooseSubtitle(
  list: readonly SubCandidate[],
  o: { want: string; fallback: string; audioLang: string; memory: SubMemory | null; skip: ReadonlySet<number> },
  match: (trackLang: string | null, want: string) => boolean,
): number {
  const c = list.filter((t) => !o.skip.has(t.id))
  const m = o.memory
  if (m?.off) return -1
  if (m) {
    const same = c.filter((t) => match(t.lang, m.lang ?? '') && !!t.hi === m.hi && !!t.forced === m.forced)
    const hit = same.find((t) => t.source === m.source) ?? same[0]
    if (hit) return hit.id
  }
  if (o.want === 'off') return c.find((t) => t.forced && match(t.lang, o.audioLang))?.id ?? -1
  const full = (lang: string) => c.filter((t) => !t.forced && t.source !== 'translated' && match(t.lang, lang))
  const second = o.fallback !== 'off' && o.fallback !== o.want ? o.fallback : null
  const translated = c.filter((t) => t.source === 'translated' && match(t.lang, o.want))
  const pick =
    full(o.want).find((t) => !t.hi) ??
    translated.find((t) => !t.hi) ??
    (second ? full(second).find((t) => !t.hi) : undefined) ??
    full(o.want)[0] ??
    translated[0] ??
    (second ? full(second)[0] : undefined)
  return pick?.id ?? -1
}

export type Cue = { start: number; end: number; text: string }
const stamp = (s: string) => {
  const p = s.trim().split(':').map(Number)
  return p.reduce((acc, n) => acc * 60 + n, 0)
}
/** WebVTT cues (start, end, text with its markup); styles, notes and cue settings are left out. */
export function parseVtt(text: string): Cue[] {
  const out: Cue[] = []
  for (const block of text.replace(/\r\n?/g, '\n').split(/\n{2,}/)) {
    const lines = block.split('\n')
    const at = lines.findIndex((l) => l.includes('-->'))
    if (at < 0) continue
    const [a = '', rest = ''] = lines[at]!.split('-->')
    const start = stamp(a)
    const end = stamp(rest.trim().split(/\s+/)[0] ?? '')
    const body = lines.slice(at + 1).join('\n').trim()
    if (body && Number.isFinite(start) && Number.isFinite(end) && end > start) out.push({ start, end, text: body })
  }
  return out
}
