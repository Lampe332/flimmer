import { useEffect, useRef } from 'react'

interface Session {
  title: string
  artist?: string
  artwork?: string | null
  playing: boolean
  duration: number
  /** Seconds a seek key jumps when the system gives no offset. */
  step: number
  play: () => void
  pause: () => void
  seekTo: (seconds: number) => void
  nowAt: () => number
  next?: () => void
}

const ACTIONS: MediaSessionAction[] = ['play', 'pause', 'seekbackward', 'seekforward', 'seekto', 'nexttrack']

const session = (): MediaSession | null => (typeof navigator !== 'undefined' && 'mediaSession' in navigator ? navigator.mediaSession : null)

function handle(ms: MediaSession, action: MediaSessionAction, fn: MediaSessionActionHandler | null) {
  try {
    ms.setActionHandler(action, fn)
  } catch {
    // this browser does not know the action
  }
}

/** Media keys and the system's media overlay (Windows, Android): title, picture, play/pause, seek, next episode. */
export function useMediaSession(on: boolean, s: Session) {
  const ref = useRef(s)
  ref.current = s
  const hasNext = !!s.next

  useEffect(() => {
    const ms = session()
    if (!on || !ms) return
    handle(ms, 'play', () => ref.current.play())
    handle(ms, 'pause', () => ref.current.pause())
    handle(ms, 'seekbackward', (d) => ref.current.seekTo(Math.max(0, ref.current.nowAt() - (d.seekOffset ?? ref.current.step))))
    handle(ms, 'seekforward', (d) => ref.current.seekTo(ref.current.nowAt() + (d.seekOffset ?? ref.current.step)))
    handle(ms, 'seekto', (d) => {
      if (typeof d.seekTime === 'number') ref.current.seekTo(d.seekTime)
    })
    handle(ms, 'nexttrack', hasNext ? () => ref.current.next?.() : null)
    return () => {
      for (const a of ACTIONS) handle(ms, a, null)
      ms.metadata = null
      ms.playbackState = 'none'
    }
  }, [on, hasNext])

  useEffect(() => {
    const ms = session()
    if (!on || !ms || typeof MediaMetadata === 'undefined') return
    ms.metadata = new MediaMetadata({ title: s.title, artist: s.artist ?? '', artwork: s.artwork ? [{ src: s.artwork }] : [] })
  }, [on, s.title, s.artist, s.artwork])

  useEffect(() => {
    const ms = session()
    if (!on || !ms) return
    ms.playbackState = s.playing ? 'playing' : 'paused'
    const d = s.duration
    if (!(d > 0) || !Number.isFinite(d)) return
    try {
      ms.setPositionState({ duration: d, position: Math.min(d, Math.max(0, ref.current.nowAt())), playbackRate: 1 })
    } catch {
      // position state is optional
    }
  }, [on, s.playing, s.duration])
}
