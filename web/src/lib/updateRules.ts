import type { Update } from './update'

/** Each version opens the window once. `shown`: opened on this page already, even if the server could not note it. */
export const opensByItself = (u: Update | undefined, shown: string | null) =>
  !!u && u.supported && u.auto && !!u.version && !u.seen && u.version !== shown

export type NoteLine = { text: string; sub: boolean }

/** Markdown to plain words. */
const plain = (s: string) =>
  s
    .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/<(https?:\/\/[^>\s]+)>/g, '$1')
    .replace(/(\*\*|__)(.+?)\1/g, '$2')
    .replace(/(^|[^\w*])\*([^*\s][^*]*)\*(?![\w*])/g, '$1$2')
    .replace(/`+([^`]+)`+/g, '$1')
    .replace(/\s+/g, ' ')
    .trim()

/** The bullet points of the release notes, without the list of files to download. */
export function noteLines(notes: string | null): NoteLine[] {
  const lines: NoteLine[] = []
  let skip = false
  /** The point that may go on in the next line. */
  let open: NoteLine | null = null
  for (const raw of (notes ?? '').split(/\r?\n/)) {
    const heading = /^#{1,6}\s+(.*)/.exec(raw)
    const point = /^(\s*)[-*+]\s+(.*)/.exec(raw)
    if (heading) skip = /^downloads?\b/i.test(plain(heading[1] ?? ''))
    if (skip || heading || !raw.trim()) {
      open = null
    } else if (point && !/^\s*([-*])(\s*\1){2,}\s*$/.test(raw)) {
      const text = plain(point[2] ?? '')
      open = text ? { text, sub: !!point[1] && lines.length > 0 } : null
      if (open) lines.push(open)
    } else if (open && /^\s/.test(raw)) {
      open.text += ` ${plain(raw)}`
    } else {
      open = null
    }
  }
  return lines
}
