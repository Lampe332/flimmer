/**
 * Subtitles drawn by the player itself instead of the browser's cue box: the chosen text track stays "hidden",
 * its cues arrive by `cuechange` and only then does this layer render (no work per frame). The text keeps its
 * line breaks and <i>/<b>/<u>, takes size, colour, edge and background from the settings and moves up over the
 * control bar while it shows (desktop dock and phone bar alike).
 */
import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from 'react'
import { usePrefs } from '../../lib/prefs'
import { subLookVars } from '../../lib/subLook'

/** A sample line shown while no cue is on screen: the settings use it to show size and background on the picture. */
let sample: string | null = null
const watchers = new Set<() => void>()
export function setSubPreview(text: string | null) {
  sample = text
  watchers.forEach((fn) => fn())
}
const watch = (fn: () => void) => {
  watchers.add(fn)
  return () => void watchers.delete(fn)
}

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', lrm: '‎', rlm: '‏' }
const decode = (s: string) => s.replace(/&(#\d+|[a-z]+);/gi, (all, e: string) => (e[0] === '#' ? String.fromCodePoint(Number(e.slice(1))) : (ENTITIES[e.toLowerCase()] ?? all)))

/** Cue text into React nodes: line breaks and italic/bold/underline; every other tag (voice, class, ruby) is dropped. */
function markup(text: string, key: number): ReactNode {
  const nodes: ReactNode[] = []
  const on = { i: 0, b: 0, u: 0 }
  let n = 0
  for (const m of text.matchAll(/<(\/?)([a-z]+)[^>]*>|\n|[^<\n]+/gi)) {
    const [all, close, tag] = m
    if (all === '\n') nodes.push(<br key={n++} />)
    else if (tag) {
      const t = tag.toLowerCase() as keyof typeof on
      if (t in on) on[t] = Math.max(0, on[t] + (close ? -1 : 1))
    } else {
      let node: ReactNode = decode(all)
      if (on.u) node = <u>{node}</u>
      if (on.b) node = <b>{node}</b>
      if (on.i) node = <i>{node}</i>
      nodes.push(<span key={n++}>{node}</span>)
    }
  }
  return (
    <p className="vp-subs-cue" key={key}>
      <span className="vp-subs-text">{nodes}</span>
    </p>
  )
}

type Props = {
  media: () => HTMLVideoElement | null
  /** The control bar shows: the text sits above it. */
  lifted: boolean
  /** Changes when the video element or its tracks are rebuilt. */
  source: string
}

function SubtitleLayer({ media, lifted, source }: Props) {
  const { subLook } = usePrefs()
  const look = useMemo(() => subLookVars(subLook), [subLook])
  const [cues, setCues] = useState<string[]>([])
  const preview = useSyncExternalStore(watch, () => sample)
  const lines = cues.length > 0 ? cues : preview ? [preview] : []
  const host = useRef<HTMLDivElement>(null)
  const live = useRef(media)
  live.current = media

  useEffect(() => {
    const el = live.current()
    if (!el) return
    let last = ''
    const read = () => {
      const parts: string[] = []
      for (const tr of Array.from(el.textTracks)) {
        if (tr.mode === 'disabled' || !tr.activeCues) continue
        for (const c of Array.from(tr.activeCues)) {
          const text = (c as VTTCue).text
          if (text) parts.push(text)
        }
      }
      const next = parts.join('\u0000')
      if (next === last) return
      last = next
      setCues(next ? parts : [])
    }
    const bound = new Set<TextTrack>()
    const bind = () => {
      for (const tr of Array.from(el.textTracks)) {
        if (bound.has(tr)) continue
        bound.add(tr)
        tr.addEventListener('cuechange', read)
      }
      read()
    }
    bind()
    el.textTracks.addEventListener('addtrack', bind)
    el.textTracks.addEventListener('change', read)
    el.addEventListener('emptied', read)
    return () => {
      bound.forEach((tr) => tr.removeEventListener('cuechange', read))
      el.textTracks.removeEventListener('addtrack', bind)
      el.textTracks.removeEventListener('change', read)
      el.removeEventListener('emptied', read)
    }
  }, [source])

  // how far the bar reaches up from the bottom; measured on show and on resize only
  useLayoutEffect(() => {
    const box = host.current
    if (!box) return
    if (!lifted) {
      box.style.setProperty('--vp-sub-lift', '0px')
      return
    }
    const bar = box.parentElement?.querySelector<HTMLElement>('.vp-controls, .vt-bottom')
    if (!bar) return
    const measure = () => {
      // offsets, not the box on screen: the bar may still be sliding in
      const cs = getComputedStyle(bar)
      const bottom = parseFloat(cs.bottom)
      // phone bar: only above its time row, the fade padding on top of it may cover the picture
      const row = bar.classList.contains('vt-bottom') ? bar.querySelector<HTMLElement>('.vt-row') : null
      const rowTop = row && row.offsetParent === bar ? row.offsetTop : 0
      const reach =
        cs.position === 'absolute' && bar.offsetParent === box.offsetParent && Number.isFinite(bottom)
          ? bottom + bar.offsetHeight - rowTop
          : box.getBoundingClientRect().bottom - (row ?? bar).getBoundingClientRect().top
      box.style.setProperty('--vp-sub-lift', `${Math.max(0, Math.round(reach))}px`)
    }
    measure()
    const ro = new ResizeObserver(measure)
    ro.observe(bar)
    ro.observe(box)
    return () => ro.disconnect()
  }, [lifted])

  return (
    <div
      ref={host}
      className="vp-subs"
      style={look}
      aria-live="off"
    >
      {lines.length > 0 && <div className="vp-subs-box">{lines.map((c, i) => markup(c, i))}</div>}
    </div>
  )
}

export default memo(SubtitleLayer)
