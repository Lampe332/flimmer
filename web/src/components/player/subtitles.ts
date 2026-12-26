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
    // subtitles the PC has to make first ("speech") start only where they were picked themselves
    const same = c.filter((t) => match(t.lang, m.lang ?? '') && !!t.hi === m.hi && !!t.forced === m.forced && (t.source !== 'speech' || m.source === 'speech'))
    const hit = same.find((t) => t.source === m.source) ?? same[0]
    if (hit) return hit.id
  }
  if (o.want === 'off') return c.find((t) => t.forced && match(t.lang, o.audioLang))?.id ?? -1
  const full = (lang: string) => c.filter((t) => !t.forced && t.source !== 'translated' && t.source !== 'speech' && match(t.lang, lang))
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

/** "Not this one": files the viewer turned down for a movie or series, so the chooser passes them over next time. */
const rejectKey = (titleKey: string) => `flimmer.subReject.${titleKey}`
export function readRejected(titleKey: string): string[] {
  try {
    const raw = localStorage.getItem(rejectKey(titleKey))
    const v: unknown = raw ? JSON.parse(raw) : []
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []
  } catch {
    return []
  }
}
export function saveRejected(titleKey: string, keys: readonly string[]) {
  try {
    // the newest 50 are plenty; a series keeps one list for all its episodes
    localStorage.setItem(rejectKey(titleKey), JSON.stringify(keys.slice(-50)))
  } catch {
    /* private window: the choice lasts for this session only */
  }
}

const assTime = (s: string) => stamp(s.replace(',', '.'))
/** ASS/SSA dialogue lines: the times and the text, without override tags ({\i1}, \N line breaks kept). */
function parseAss(text: string): Cue[] {
  const out: Cue[] = []
  let fields = ['layer', 'start', 'end', 'style', 'name', 'marginl', 'marginr', 'marginv', 'effect', 'text']
  let events = false
  for (const raw of text.replace(/\r\n?/g, '\n').split('\n')) {
    const line = raw.trim()
    if (line.startsWith('[')) {
      events = line.toLowerCase() === '[events]'
      continue
    }
    if (!events) continue
    if (/^format:/i.test(line)) fields = line.slice(7).split(',').map((f) => f.trim().toLowerCase())
    if (!/^dialogue:/i.test(line)) continue
    const parts = line.slice(9).split(',')
    const at = (name: string) => fields.indexOf(name)
    const body = parts.slice(fields.length - 1).join(',')
    const start = assTime(parts[at('start')] ?? '')
    const end = assTime(parts[at('end')] ?? '')
    const textOut = body
      .replace(/\{[^}]*\}/g, '')
      .replace(/\[Nn]/g, '\n')
      .replace(/\h/g, ' ')
      .trim()
    if (textOut && Number.isFinite(start) && Number.isFinite(end) && end > start) out.push({ start, end, text: textOut })
  }
  return out.sort((a, b) => a.start - b.start)
}

/** A subtitle file the viewer picked (SRT, WebVTT, ASS/SSA) into cues; an unreadable file gives none. */
export function parseSubtitleFile(text: string): Cue[] {
  const clean = text.replace(/^﻿/, '')
  if (/^\s*\[script info\]/i.test(clean) || /^dialogue:/im.test(clean)) return parseAss(clean)
  // SRT writes "00:01:02,500"; WebVTT a dot
  return parseVtt(clean.replace(/^(.*-->.*)$/gm, (l) => l.replace(/(\d),(\d)/g, '$1.$2')))
}

/** How many cues a subtitle file tries to hold (time lines or dialogue lines), readable or not. */
export function countSubtitleBlocks(text: string): number {
  const clean = text.replace(/^﻿/, '')
  if (/^\s*\[script info\]/i.test(clean) || /^dialogue:/im.test(clean)) return (clean.match(/^dialogue:/gim) ?? []).length
  return clean
    .replace(/\r\n?/g, '\n')
    .split(/\n{2,}/)
    .filter((b) => b.includes('-->')).length
}

const vttStamp = (s: number) => {
  const ms = Math.round(s * 1000)
  const p = (n: number, w = 2) => String(n).padStart(w, '0')
  return `${p(Math.floor(ms / 3600000))}:${p(Math.floor(ms / 60000) % 60)}:${p(Math.floor(ms / 1000) % 60)}.${p(ms % 1000, 3)}`
}
/** Cues back into a WebVTT file (the player hangs it in like any server file). */
export function cuesToVtt(cues: readonly Cue[]): string {
  return `WEBVTT\n\n${cues.map((c) => `${vttStamp(c.start)} --> ${vttStamp(c.end)}\n${c.text}`).join('\n\n')}\n`
}
