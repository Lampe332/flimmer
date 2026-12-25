/**
 * Small pictures over the seek bar. A second, muted video on the lowest level is made on the first hover, does one
 * seek at a time and goes away 3 s after the pointer left. It waits while the film itself is short of buffer, and
 * gives up for this source on an error or after three slow seeks: the bar then shows the time only.
 */
import Hls from 'hls.js'
import { useEffect, useRef, useState } from 'react'

/** One picture per this many seconds. */
const STEP = 10
const KEEP = 60
const WIDTH = 240
const FIRST_MS = 8000
const SLOW_MS = 2500
const IDLE_MS = 3000
/** The film needs this much ahead before a preview may load. */
const SPARE_S = 6

const slot = (at: number) => Math.floor(at / STEP)

class Previewer {
  private video = document.createElement('video')
  private hls: Hls | null = null
  private want: number | null = null
  private now: number | null = null
  private timer = 0
  private wait = 0
  private slow = 0
  private opened = false

  constructor(
    src: string,
    isHls: boolean,
    private hungry: () => boolean,
    private onFrame: (slot: number, pic: HTMLCanvasElement) => void,
    private onDead: () => void,
  ) {
    const v = this.video
    v.muted = true
    v.playsInline = true
    v.addEventListener('seeked', this.draw)
    v.addEventListener('loadeddata', this.draw)
    v.addEventListener('error', this.die)
    this.timer = window.setTimeout(this.die, FIRST_MS)
    v.addEventListener('loadedmetadata', this.open)
    if (isHls && Hls.isSupported()) {
      const h = new Hls({ autoStartLoad: false, maxBufferLength: 2, maxMaxBufferLength: 4, backBufferLength: 0, startLevel: 0 })
      this.hls = h
      h.on(Hls.Events.MANIFEST_PARSED, () => {
        h.loadLevel = 0
        h.startLoad((this.want ?? 0) * STEP)
      })
      h.on(Hls.Events.ERROR, (_, d) => d.fatal && this.die())
      h.loadSource(src)
      h.attachMedia(v)
    } else {
      v.preload = 'metadata'
      v.src = src
    }
  }

  ask(s: number) {
    this.want = s
    this.next()
  }

  private open = () => {
    window.clearTimeout(this.timer)
    this.opened = true
    this.next()
  }

  private next = () => {
    window.clearTimeout(this.wait)
    if (!this.opened || this.now !== null || this.want === null) return
    if (this.hungry()) {
      this.wait = window.setTimeout(this.next, 500)
      return
    }
    this.now = this.want
    this.want = null
    this.timer = window.setTimeout(() => {
      this.now = null
      if (++this.slow >= 3) this.die()
      else this.next()
    }, SLOW_MS)
    const end = this.video.duration
    this.video.currentTime = Math.min(this.now * STEP + 1, Number.isFinite(end) ? Math.max(0, end - 1) : Infinity)
  }

  private draw = () => {
    const v = this.video
    if (this.now === null || v.seeking || v.readyState < 2) return
    if (!v.videoWidth) return this.die()
    window.clearTimeout(this.timer)
    const pic = document.createElement('canvas')
    pic.width = WIDTH
    pic.height = Math.round((WIDTH * v.videoHeight) / v.videoWidth)
    pic.getContext('2d')?.drawImage(v, 0, 0, pic.width, pic.height)
    const s = this.now
    this.now = null
    this.slow = 0
    this.onFrame(s, pic)
    this.next()
  }

  private die = () => {
    this.destroy()
    this.onDead()
  }

  destroy() {
    window.clearTimeout(this.timer)
    window.clearTimeout(this.wait)
    const v = this.video
    v.removeEventListener('error', this.die)
    v.removeEventListener('seeked', this.draw)
    v.removeEventListener('loadeddata', this.draw)
    v.removeEventListener('loadedmetadata', this.open)
    this.hls?.destroy()
    this.hls = null
    v.removeAttribute('src')
    v.load()
  }
}

/** The picture for second `at` (null = the pointer is not on the bar), or the last one near it while the next loads. */
export function useSeekPreview(src: string | null, isHls: boolean, at: number | null, main: () => HTMLVideoElement | null) {
  const pics = useRef(new Map<number, HTMLCanvasElement>())
  const maker = useRef<Previewer | null>(null)
  const dead = useRef(false)
  const last = useRef(0)
  const [, tick] = useState(0)

  useEffect(() => {
    const cache = pics.current
    return () => {
      maker.current?.destroy()
      maker.current = null
      cache.clear()
      dead.current = false
    }
  }, [src])

  const s = at === null || src === null ? null : slot(at)
  useEffect(() => {
    if (s === null || src === null) {
      const id = window.setTimeout(() => {
        maker.current?.destroy()
        maker.current = null
      }, IDLE_MS)
      return () => window.clearTimeout(id)
    }
    if (dead.current || pics.current.has(s)) return
    // a pointer that only crosses the bar loads nothing
    const id = window.setTimeout(() => {
      maker.current ??= new Previewer(
        src,
        isHls,
        () => {
          const v = main()
          if (!v || v.paused) return false
          const b = v.buffered
          for (let i = 0; i < b.length; i++) if (b.start(i) <= v.currentTime + 0.5 && b.end(i) > v.currentTime) return b.end(i) - v.currentTime < SPARE_S && b.end(i) < v.duration - 1
          return true
        },
        (n, pic) => {
          pics.current.set(n, pic)
          if (pics.current.size > KEEP) pics.current.delete(pics.current.keys().next().value as number)
          last.current = n
          tick((x) => x + 1)
        },
        () => {
          dead.current = true
          maker.current = null
          tick((x) => x + 1)
        },
      )
      maker.current.ask(s)
    }, maker.current ? 40 : 120)
    return () => window.clearTimeout(id)
  }, [s, src, isHls, main])

  if (s === null) return null
  return pics.current.get(s) ?? (Math.abs(last.current - s) <= 6 ? (pics.current.get(last.current) ?? null) : null)
}

export default function SeekPicture({ pic }: { pic: HTMLCanvasElement }) {
  const ref = useRef<HTMLCanvasElement>(null)
  useEffect(() => {
    ref.current?.getContext('2d')?.drawImage(pic, 0, 0)
  }, [pic])
  return <canvas ref={ref} className="vp-seek-pic" width={pic.width} height={pic.height} aria-hidden="true" />
}
