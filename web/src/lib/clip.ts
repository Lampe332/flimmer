import { useEffect, useRef, useState } from 'react'
import { request } from './api'

export type ClipKind = 'tmdb' | 'anilist' | 'link'
interface Answer {
  works: boolean
  seq: number
  text: string | null
}

const EVERY_MS = 900

/** Flimmer needs the user, who is looking at something else: the desktop app lets its taskbar button blink. */
export function callAttention() {
  if (document.hasFocus()) return
  try {
    ;(window as { chrome?: { webview?: { postMessage: (m: string) => void } } }).chrome?.webview?.postMessage('attention')
  } catch {
    /* no desktop app around the page */
  }
}

/**
 * While `on`, a copied key or link of this kind arrives in `onText` by itself, each text once. The server on the PC
 * looks and only answers with something of the right shape. Returns whether that works here (not on phones).
 */
export function useClip(kind: ClipKind, on: boolean, onText: (text: string) => void): boolean {
  const [works, setWorks] = useState(false)
  const take = useRef(onText)
  take.current = onText
  const had = useRef(new Set<string>())
  useEffect(() => {
    if (!on) return
    let stop = false
    let timer = 0
    let seen: number | undefined
    const look = async () => {
      let a: Answer
      try {
        a = await request<Answer>('/setup/clipboard', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ kind, seen }) })
      } catch {
        return setWorks(false)
      }
      if (stop) return
      setWorks(a.works)
      if (!a.works) return
      seen = a.seq
      if (a.text && !had.current.has(a.text)) {
        had.current.add(a.text)
        callAttention()
        take.current(a.text)
      }
      timer = window.setTimeout(() => void look(), EVERY_MS)
    }
    void look()
    return () => {
      stop = true
      window.clearTimeout(timer)
    }
  }, [kind, on])
  return works
}
