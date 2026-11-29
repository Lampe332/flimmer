/**
 * Index of the subtitle track to turn on at the start: the wanted language, else the fallback language, else -1.
 * `want` "off" keeps subtitles off; a fallback of "off" (or the same as `want`) means no second try.
 */
export function pickSubtitle<T>(
  tracks: readonly T[],
  lang: (t: T) => string | null,
  want: string,
  fallback: string,
  match: (trackLang: string | null, want: string) => boolean,
): number {
  if (want === 'off') return -1
  const i = tracks.findIndex((x) => match(lang(x), want))
  if (i >= 0 || fallback === 'off' || fallback === want) return i
  return tracks.findIndex((x) => match(lang(x), fallback))
}
