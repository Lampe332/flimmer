import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type MouseEvent as ReactMouseEvent, type PointerEvent as ReactPointerEvent } from 'react'
import { createPortal } from 'react-dom'
import { useNavigate } from 'react-router'
import type { T } from '../../i18n'
import { formatClock } from '../../lib/format'
import { IS_ANDROID_APP } from '../../lib/platform'
import { setPrefs, usePrefs } from '../../lib/prefs'
import Icon, { type IconName } from '../Icon'
import {
  HIDE_MS,
  HUD_MS,
  LOCK_SHOW_MS,
  LONG_PRESS_MS,
  LONG_PRESS_RATE,
  PINCH,
  RIPPLE_MS,
  SLOP,
  TAP_MS,
  UNLOCK_MS,
  WIDE_MIN_WIDTH,
  controlSizes,
  fineScrub,
} from './phone/controls'
import { useDeck } from './phone/deck'
import EpisodeSheet from './phone/EpisodeSheet'
import TouchIcon, { type TouchIconName } from './phone/icons'
import PlayerSettings, { speedLabel, type SettingsPage, type SubMenu } from './PlayerSettings'
import { useSleep } from './sleepTimer'
import { useTuning } from './tuning'
import './touch.css'

/**
 * The player's controls for a finger, after the phone player of Seanime Mobile (sizes and rules: ./phone/controls.ts):
 * - a tap on the picture shows or hides the bars after TAP_MS (so a double tap does not also toggle them);
 *   they hide 5 s after the last touch while playing, never while paused or with a sheet open
 * - a double tap on the left half goes 10 s back, on the right 10 s forward; every further quick tap adds up
 * - holding the picture plays at 2x until the finger lifts; two fingers apart fill the screen, together show the whole
 *   picture (no swipe gestures: brightness and volume stay with the system)
 * - dragging on the time bar shows the time large; the further up the finger goes, the finer it searches
 * - top: back, title and episode, settings; middle: back, play/pause, forward; bottom: the time bar, below it one row
 *   with episodes, sound and subtitles, quality and source, speed, lock, fill. Upright that row stands under the picture
 * - locked: nothing reacts but the lock itself, which opens after a hold
 */

export const TOUCH_HIDE_MS = HIDE_MS

export type Choice = { id: number; label: string; hint?: string }
/** The finger that opened the lock still rests on the glass: its click must not press the button that appears there. */
function swallowGhostClick() {
  const stop = (e: Event) => {
    e.preventDefault()
    e.stopPropagation()
  }
  const lifted = () => window.setTimeout(() => window.removeEventListener('click', stop, true), 400)
  window.addEventListener('click', stop, true)
  window.addEventListener('pointerup', lifted, { once: true })
  window.addEventListener('pointercancel', lifted, { once: true })
}

export type MenuId = 'quality' | 'audio' | 'subs' | 'settings' | 'episodes' | 'source' | 'speed' | 'sleep'
type Pick = { title: string; icon: IconName; value: number; options: Choice[]; onPick: (id: number) => void }

type Props = {
  t: T
  title: string
  subtitle?: string
  playing: boolean
  /** Loading or not started yet: the spinner takes the middle. */
  busy: boolean
  time: number
  duration: number
  buffered: [number, number][]
  ahead: { from: number; seconds: number } | null
  status?: string
  /** The bars are visible (the player's own idle logic). */
  shown: boolean
  show: () => void
  hide: () => void
  toggle: () => void
  seekTo: (seconds: number) => void
  nowAt: () => number
  scrub: number | null
  setScrub: (s: number | null) => void
  fullscreen: boolean
  toggleFullscreen: () => void
  next?: { label: string; go: () => void }
  muted: boolean
  toggleMute: () => void
  /** The current volume (0 when muted) and a way to set it. */
  volume: number
  setVolume: (v: number) => void
  media: () => HTMLVideoElement | null
  menu: MenuId | null
  setMenu: (m: MenuId | null) => void
  quality: Pick | null
  audio: Pick | null
  subs: Pick | null
  /** Text subtitles exist / one is on (the delay and style entries). */
  hasSubs: boolean
  /** Sound may move earlier (torrent/local file: the server trims it). */
  canEarlier: boolean
  subOn: boolean
  /** the gear menu's subtitle page */
  subMenu?: SubMenu
  /** The back button goes here (the title page, replacing the player entry); without it: history, else home. */
  backTo?: string
  /** "Resumed at …" with a restart button: sits in the bottom row, the bars stay up while it shows. */
  resume?: { text: string; restart: string; onRestart: () => void }
}

/** Where the settings sheet opens for a button of the controls. */
const START: Partial<Record<MenuId, SettingsPage>> = { quality: 'quality', source: 'source', audio: 'audio', subs: 'subs', speed: 'speed', sleep: 'sleep' }

type Side = 'left' | 'right'
type Gesture = {
  id: number
  x: number
  y: number
  side: Side
  /** moved past SLOP: no tap, no long press any more */
  moved: boolean
  mode: 'pending' | 'long'
  rate: number
  /** started on a middle-row button: a plain tap stays that button's click */
  onButton?: boolean
}

export default function TouchControls(p: Props) {
  const { seekStep, videoFit } = usePrefs()
  const { speed } = useTuning()
  const timer = useSleep()
  const deck = useDeck()
  const { t } = p
  const box = useRef<HTMLDivElement>(null)
  const [size, setSize] = useState({ w: 412, h: 915 })
  const [ripple, setRipple] = useState<{ side: Side; total: number; key: number } | null>(null)
  const [hud, setHud] = useState<{ text: string } | null>(null)
  const [remaining, setRemaining] = useState(false)

  useLayoutEffect(() => {
    const el = box.current
    if (!el) return
    const measure = () => setSize({ w: el.clientWidth, h: el.clientHeight })
    measure()
    const ro = new ResizeObserver(measure)
    ro.observe(el)
    return () => ro.disconnect()
  }, [])

  useEffect(() => {
    if (!ripple) return
    const timer = window.setTimeout(() => setRipple(null), RIPPLE_MS)
    return () => window.clearTimeout(timer)
  }, [ripple])

  // ---- gestures on the picture ----
  const gesture = useRef<Gesture | null>(null)
  const longTimer = useRef<number | undefined>(undefined)
  const tapTimer = useRef<number | undefined>(undefined)
  const hudTimer = useRef<number | undefined>(undefined)
  const lastTap = useRef<{ side: Side; at: number } | null>(null)
  useEffect(
    () => () => {
      window.clearTimeout(longTimer.current)
      window.clearTimeout(tapTimer.current)
      window.clearTimeout(hudTimer.current)
    },
    [],
  )
  // two fingers on the picture
  const fingers = useRef(new Map<number, { x: number; y: number }>())
  const pinch = useRef<{ from: number; done: boolean } | null>(null)
  const live = useRef(p)
  live.current = p

  const showHud = (h: { text: string }) => {
    window.clearTimeout(hudTimer.current)
    setHud(h)
  }
  const flashHud = (text: string) => {
    showHud({ text })
    hudTimer.current = window.setTimeout(() => setHud(null), HUD_MS + 300)
  }
  const setFill = (fill: boolean) => {
    setPrefs({ videoFit: fill ? 'cover' : 'contain' })
    flashHud(t(fill ? 'hplayer.filled' : 'hplayer.fitted'))
  }
  const spread = () => {
    const [a, b] = [...fingers.current.values()]
    return a && b ? Math.hypot(a.x - b.x, a.y - b.y) : 0
  }

  // ---- lock ----
  const [locked, setLocked] = useState(false)
  const [lockShown, setLockShown] = useState(false)
  const [holding, setHolding] = useState(false)
  const holdTimer = useRef<number | undefined>(undefined)
  useEffect(() => {
    if (!locked || !lockShown || holding) return
    const id = window.setTimeout(() => setLockShown(false), LOCK_SHOW_MS)
    return () => window.clearTimeout(id)
  }, [locked, lockShown, holding])
  useEffect(() => () => window.clearTimeout(holdTimer.current), [])
  const lock = () => {
    dropGesture()
    setLocked(true)
    setLockShown(true)
    p.hide()
  }
  const unlock = () => {
    window.clearTimeout(holdTimer.current)
    setHolding(false)
    setLocked(false)
    p.show()
  }
  const holdStart = () => {
    setHolding(true)
    window.clearTimeout(holdTimer.current)
    holdTimer.current = window.setTimeout(() => {
      swallowGhostClick()
      unlock()
    }, UNLOCK_MS)
  }
  const holdEnd = () => {
    window.clearTimeout(holdTimer.current)
    setHolding(false)
  }

  const onTap = (side: Side, now: number) => {
    const last = lastTap.current
    if (last && last.side === side && now - last.at < TAP_MS) {
      // second and every further quick tap: seek; the bars stay as they were
      window.clearTimeout(tapTimer.current)
      tapTimer.current = undefined
      const step = side === 'left' ? -seekStep : seekStep
      p.seekTo(p.nowAt() + step)
      setRipple((r) => ({ side, total: (r && r.side === side ? r.total : 0) + Math.abs(step), key: now }))
      if (p.shown) p.show()
      lastTap.current = { side, at: now }
      return
    }
    lastTap.current = { side, at: now }
    window.clearTimeout(tapTimer.current)
    tapTimer.current = window.setTimeout(() => {
      tapTimer.current = undefined
      const q = live.current
      if (q.shown) q.hide()
      else q.show()
    }, TAP_MS)
  }

  const onDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    // the middle row (play, -10, +10) covers the centre of an upright phone while the bars are up:
    // a hold that starts on it still belongs to the video, a plain tap stays the button's click
    const onRow = e.currentTarget.classList.contains('vt-mid-row')
    if (e.pointerType !== 'mouse') {
      if (e.isPrimary) fingers.current.clear()
      fingers.current.set(e.pointerId, { x: e.clientX, y: e.clientY })
      if (fingers.current.size === 2) {
        // the second finger ends whatever the first one had begun
        if (onRow || gesture.current?.onButton) swallowClick.current = true
        dropGesture()
        pinch.current = { from: spread(), done: false }
        return
      }
    }
    const onButton = e.currentTarget !== e.target && onRow
    if (!e.isPrimary || (e.pointerType === 'mouse' && e.button !== 0) || (e.target !== e.currentTarget && !onButton)) return
    if (!onButton) {
      try {
        e.currentTarget.setPointerCapture(e.pointerId)
      } catch {
        // synthetic or already gone pointer
      }
    }
    const r = (box.current ?? e.currentTarget).getBoundingClientRect()
    const g: Gesture = {
      id: e.pointerId,
      x: e.clientX,
      y: e.clientY,
      side: e.clientX - r.left < r.width / 2 ? 'left' : 'right',
      moved: false,
      mode: 'pending',
      rate: 1,
      onButton,
    }
    gesture.current = g
    window.clearTimeout(longTimer.current)
    if (p.playing) {
      longTimer.current = window.setTimeout(() => {
        const el = live.current.media()
        if (gesture.current !== g || g.moved || g.mode !== 'pending' || !el) return
        g.mode = 'long'
        g.rate = el.playbackRate
        el.playbackRate = LONG_PRESS_RATE
        showHud({ text: t('hplayer.fast') })
      }, LONG_PRESS_MS)
    }
  }

  const onMove = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (fingers.current.has(e.pointerId)) fingers.current.set(e.pointerId, { x: e.clientX, y: e.clientY })
    const two = pinch.current
    if (two) {
      const by = two.from > 0 ? spread() / two.from : 1
      if (!two.done && (by > PINCH || by < 1 / PINCH)) {
        two.done = true
        setFill(by > 1)
      }
      return
    }
    const g = gesture.current
    if (!g || g.id !== e.pointerId || g.mode === 'long') return
    const dx = e.clientX - g.x
    const dy = e.clientY - g.y
    if (!g.moved && Math.hypot(dx, dy) > SLOP) {
      g.moved = true
      window.clearTimeout(longTimer.current)
    }
  }

  const end = (e: ReactPointerEvent<HTMLDivElement>, cancelled: boolean) => {
    fingers.current.delete(e.pointerId)
    if (pinch.current && fingers.current.size === 0) pinch.current = null
    const g = gesture.current
    if (!g || g.id !== e.pointerId) return
    gesture.current = null
    window.clearTimeout(longTimer.current)
    try {
      if (e.currentTarget.hasPointerCapture(e.pointerId)) e.currentTarget.releasePointerCapture(e.pointerId)
    } catch {
      // synthetic or already gone pointer
    }
    // a long press or a drag is never the first half of a double tap
    if (g.mode !== 'pending' || g.moved || cancelled) lastTap.current = null
    // the bars that are up stay up a full idle time after a gesture, so the next tap finds its button
    if (p.shown) p.show()
    // a hold or drag that began on a button must not also press it
    if (g.onButton && (g.mode !== 'pending' || g.moved)) swallowClick.current = true
    if (g.mode === 'long') {
      const el = p.media()
      if (el) el.playbackRate = g.rate
      window.clearTimeout(hudTimer.current)
      setHud(null)
      return
    }
    if (!cancelled && !g.moved && !g.onButton) onTap(g.side, e.timeStamp)
  }
  const swallowClick = useRef(false)
  const rowClick = (e: ReactMouseEvent) => {
    if (!swallowClick.current) return
    swallowClick.current = false
    e.preventDefault()
    e.stopPropagation()
  }

  // ---- time bar ----
  const bar = useRef<HTMLDivElement>(null)
  const drag = useRef<{ x: number; y: number; last: number; at: number; scrubbing: boolean } | null>(null)
  const [fine, setFine] = useState('')
  const ratio = (clientX: number) => {
    const r = bar.current?.getBoundingClientRect()
    return r && r.width > 0 ? Math.min(1, Math.max(0, (clientX - r.left) / r.width)) : 0
  }
  const barDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (p.duration <= 0) return
    try {
      e.currentTarget.setPointerCapture(e.pointerId)
    } catch {
      // synthetic pointer
    }
    drag.current = { x: e.clientX, y: e.clientY, last: e.clientX, at: 0, scrubbing: false }
    p.show()
  }
  const barMove = (e: ReactPointerEvent<HTMLDivElement>) => {
    const d = drag.current
    if (!d) return
    const width = bar.current?.clientWidth ?? 0
    if (width <= 0) return
    if (!d.scrubbing) {
      if (Math.abs(e.clientX - d.x) < SLOP) return
      d.scrubbing = true
      d.at = ratio(e.clientX) * p.duration
    } else {
      const f = fineScrub(d.y - e.clientY)
      setFine(f.label)
      d.at = Math.min(p.duration, Math.max(0, d.at + ((e.clientX - d.last) / width) * p.duration * f.rate))
    }
    d.last = e.clientX
    p.setScrub(d.at)
    p.show()
  }
  const barUp = (e: ReactPointerEvent<HTMLDivElement>) => {
    const d = drag.current
    drag.current = null
    setFine('')
    if (!d) return
    p.seekTo(d.scrubbing ? d.at : ratio(e.clientX) * p.duration)
    p.setScrub(null)
    p.show()
  }
  const barCancel = () => {
    drag.current = null
    setFine('')
    p.setScrub(null)
  }

  // ---- sizes ----
  const s = controlSizes(size.w, size.h)
  const wide = size.w >= WIDE_MIN_WIDTH
  const vars = {
    '--vt-btn': `${s.button}px`,
    '--vt-play': `${s.play}px`,
    '--vt-seek': `${s.seek}px`,
    '--vt-gap': `${s.centerGap}px`,
    '--vt-px': `${s.padX}px`,
    '--vt-pt': `${s.padTop}px`,
    '--vt-pb': `${s.padBottom}px`,
    '--vt-time': `${s.timeText}px`,
    '--vt-title': `${s.titleText}px`,
    '--vt-track': `${s.track}px`,
    '--vt-thumb': `${s.thumb}px`,
  } as CSSProperties

  const shownTime = p.scrub ?? p.time
  const pct = (sec: number) => (p.duration > 0 ? Math.min(100, Math.max(0, (sec / p.duration) * 100)) : 0)
  const keep = () => p.show()
  const dropGesture = () => {
    const g = gesture.current
    if (g?.mode === 'long') {
      const el = p.media()
      if (el) el.playbackRate = g.rate
      setHud(null)
    }
    gesture.current = null
    lastTap.current = null
    window.clearTimeout(longTimer.current)
    window.clearTimeout(tapTimer.current)
    tapTimer.current = undefined
  }
  const navigate = useNavigate()
  const close = () => {
    if (p.fullscreen) p.toggleFullscreen()
    // the title page of this film or show, whatever page led here (replace: Back there does not return here)
    else if (p.backTo?.startsWith('/titel/')) navigate(p.backTo, { replace: true })
    // came here from inside Flimmer (the router counts its entries): back to that page, else home
    else if (((window.history.state as { idx?: number } | null)?.idx ?? 0) > 0) window.history.back()
    else window.location.assign(p.backTo ?? '/')
  }

  // the box is wide even on an upright phone, so the window decides unless the player fills the screen
  const sideways = size.w > size.h && (p.fullscreen || window.innerWidth > window.innerHeight)
  const slot = !p.fullscreen && !sideways ? (deck?.slot ?? null) : null
  const open = p.menu
  const inSettings = open !== null && open !== 'episodes'
  const filled = videoFit === 'cover'
  // the side sheet docks to the picture when that fills the window, else to the window
  const inline = p.fullscreen || (sideways && size.h >= window.innerHeight * 0.9)
  const frame = `tp-sheet ${sideways ? 'is-side' : 'is-bottom'}`
  const playsNow = p.quality?.options.find((o) => o.id === p.quality?.value)
  const timerText = timer.sleep < 0 ? t('hplayer.timerEnd') : t('hplayer.minutes', { n: timer.left })

  const act = (icon: IconName | { touch: TouchIconName }, label: string, run: () => void, extra: { name?: string; dialog?: boolean; on?: boolean } = {}) => (
    <button
      type="button"
      className={`vt-act${extra.on ? ' is-on' : ''}`}
      onClick={run}
      aria-label={extra.name ?? label}
      aria-haspopup={extra.dialog ? 'dialog' : undefined}
      aria-pressed={extra.on}
    >
      {typeof icon === 'string' ? <Icon name={icon} size={s.icon} /> : <TouchIcon name={icon.touch} size={s.icon} />}
      <span className="vt-act-label">{label}</span>
    </button>
  )
  const speedText = speed === 1 ? t('hplayer.speed') : speedLabel(speed).replace(/0?x$/, 'x')
  const qualityText = playsNow ? (playsNow.id === -1 ? (playsNow.hint ?? playsNow.label) : playsNow.label) : t('hplayer.source')
  const actions = (
    <div className={`vt-acts${slot ? ' is-page' : ''}`} onPointerDownCapture={keep}>
      {!slot && deck?.show && act({ touch: 'list' }, t('player.episodes'), () => p.setMenu('episodes'), { dialog: true })}
      {act('subtitles', t('hplayer.tracks'), () => p.setMenu('subs'), { dialog: true })}
      {(p.quality || deck) && act('layers', qualityText, () => p.setMenu(p.quality ? 'quality' : 'source'), { name: t('hplayer.picture'), dialog: true })}
      {act({ touch: 'speed' }, speedText, () => p.setMenu('speed'), { name: `${t('hplayer.speed')} ${speedLabel(speed)}`, dialog: true })}
      {slot && act('clock', timer.sleep === 0 ? t('hplayer.timer') : timerText, () => p.setMenu('sleep'), { name: t('m.sleep'), dialog: true })}
      {!slot && act({ touch: 'lock' }, t('hplayer.lock'), lock)}
      {!slot && act({ touch: filled ? 'fit' : 'fill' }, t(filled ? 'hplayer.fit' : 'hplayer.fill'), () => setFill(!filled))}
      {!slot && p.next && act('next', t('player.nextEpisode'), p.next.go, { name: t('vp.nextLabel', { label: p.next.label }) })}
    </div>
  )

  return (
    <div
      ref={box}
      className={`vt${p.shown && !locked ? ' is-shown' : ''}${wide ? ' is-wide' : ''}${p.fullscreen ? ' is-fullscreen' : ''}${p.scrub !== null ? ' is-scrubbing' : ''}`}
      style={vars}
    >
      <div
        className="vt-surface"
        onPointerDown={onDown}
        onPointerMove={onMove}
        onPointerUp={(e) => end(e, false)}
        onPointerCancel={(e) => end(e, true)}
        onLostPointerCapture={(e) => end(e, true)}
        onContextMenu={(e) => e.preventDefault()}
        aria-hidden="true"
      />

      {ripple && (
        <div className={`vt-ripple is-${ripple.side}`} key={ripple.key} aria-live="polite">
          <Icon name={ripple.side === 'left' ? 'back10' : 'fwd10'} size={34} />
          <span>{t(ripple.side === 'left' ? 'm.seekBack' : 'm.seekFwd', { n: ripple.total })}</span>
        </div>
      )}
      {hud && (
        <div className="vt-hud" role="status">
          <span className="vt-hud-text">{hud.text}</span>
        </div>
      )}

      {locked && (
        <div className={`vt-lock${lockShown ? ' is-shown' : ''}`} onPointerDown={() => setLockShown((v) => !v)} onContextMenu={(e) => e.preventDefault()}>
          <button
            type="button"
            className={`vt-unlock${holding ? ' is-holding' : ''}`}
            onPointerDown={(e) => {
              e.stopPropagation()
              if (lockShown) holdStart()
              else setLockShown(true)
            }}
            onPointerUp={holdEnd}
            onPointerCancel={holdEnd}
            onPointerLeave={holdEnd}
            onFocus={() => setLockShown(true)}
            // keyboard and screen reader have no hold: their click opens it
            onClick={(e) => e.detail === 0 && unlock()}
          >
            <span className="vt-unlock-fill" aria-hidden="true" />
            <TouchIcon name={holding ? 'unlock' : 'lock'} />
            <span className="vt-unlock-text">{t('hplayer.unlock')}</span>
          </button>
        </div>
      )}

      <div className="vt-chrome" onPointerDownCapture={dropGesture} inert={locked || undefined}>
        {p.resume && (
          <span className="vt-resume" role="status">
            <span className="vt-resume-text">{p.resume.text}</span>
            <button type="button" className="vt-resume-btn" onClick={p.resume.onRestart}>
              <Icon name="refresh" size={14} />
              {p.resume.restart}
            </button>
          </span>
        )}
        <div className="vt-top" onPointerDownCapture={keep}>
          <button type="button" className="vt-btn" onClick={close} aria-label={t('m.back')}>
            <Icon name="left" size={s.icon} />
          </button>
          <div className="vt-title">
            {!slot && <p className="vt-title-main">{p.title}</p>}
            {!slot && p.subtitle && <p className="vt-title-sub">{p.subtitle}</p>}
          </div>
          {timer.sleep !== 0 && !slot && (
            <button type="button" className="vt-timer" onClick={() => p.setMenu('sleep')} aria-label={`${t('m.sleep')}: ${timerText}`} aria-haspopup="dialog">
              <Icon name="clock" size={18} />
              {timerText}
            </button>
          )}
          <button type="button" className="vt-btn" onClick={() => p.setMenu('settings')} aria-label={t('vp.settings')} aria-haspopup="dialog">
            <Icon name="gear" size={s.icon} />
          </button>
          {!IS_ANDROID_APP && (
            <button
              type="button"
              className="vt-btn"
              onClick={p.toggleMute}
              aria-label={p.muted ? t('vp.unmute') : t('vp.mute')}
              aria-pressed={p.muted}
            >
              <Icon name={p.muted ? 'mute' : 'volume'} size={s.icon} />
            </button>
          )}
        </div>

        <div className="vt-mid">
          {p.scrub === null && (
            <div
              className="vt-mid-row"
              onPointerDownCapture={(e) => {
                swallowClick.current = false
                keep()
                onDown(e)
              }}
              onPointerMove={onMove}
              onPointerUp={(e) => end(e, false)}
              onPointerCancel={(e) => end(e, true)}
              onClickCapture={rowClick}
              onContextMenu={(e) => e.preventDefault()}
            >
              <button type="button" className="vt-seek" onClick={() => p.seekTo(p.nowAt() - seekStep)} aria-label={t('m.seekBackLabel', { n: seekStep })}>
                <Icon name="back10" size={Math.round(s.seek * 0.46)} />
                <span aria-hidden="true">{seekStep}</span>
              </button>
              {p.busy ? (
                <span className="vt-play is-spacer" aria-hidden="true" />
              ) : (
                <button type="button" className="vt-play" onClick={p.toggle} aria-label={p.playing ? t('vp.pause') : t('common.play')}>
                  <Icon name={p.playing ? 'pause' : 'play'} size={s.playIcon} />
                </button>
              )}
              <button type="button" className="vt-seek" onClick={() => p.seekTo(p.nowAt() + seekStep)} aria-label={t('m.seekFwdLabel', { n: seekStep })}>
                <Icon name="fwd10" size={Math.round(s.seek * 0.46)} />
                <span aria-hidden="true">{seekStep}</span>
              </button>
            </div>
          )}
        </div>

        <div className="vt-bottom" onPointerDownCapture={keep}>
          {p.status && <p className="vt-status">{p.status}</p>}
          <div className="vt-row">
          <span className="vt-time" aria-hidden="true">
            {formatClock(shownTime)}
          </span>
          <div
            ref={bar}
            className={`vt-bar${p.scrub !== null ? ' is-scrubbing' : ''}`}
            role="slider"
            tabIndex={0}
            aria-label={t('vp.position')}
            aria-valuemin={0}
            aria-valuemax={Math.round(p.duration)}
            aria-valuenow={Math.round(shownTime)}
            aria-valuetext={t('vp.positionText', { a: formatClock(shownTime), b: formatClock(p.duration) })}
            onPointerDown={barDown}
            onPointerMove={barMove}
            onPointerUp={barUp}
            onPointerCancel={barCancel}
          >
            <div className="vt-track">
              {p.ahead && <span className="vt-ahead" style={{ left: `${pct(p.ahead.from)}%`, width: `${pct(p.ahead.seconds)}%` }} />}
              {p.buffered.map(([a, z]) => (
                <span key={a} className="vt-buffered" style={{ left: `${pct(a)}%`, width: `${pct(z - a)}%` }} />
              ))}
              <span className="vt-played" style={{ transform: `scaleX(${pct(shownTime) / 100})` }} />
            </div>
            <span className="vt-thumb" style={{ left: `${pct(shownTime)}%` }} />
            {p.scrub !== null && (
              <span className="vt-bubble" style={{ '--at': `${pct(p.scrub)}%` } as CSSProperties} aria-hidden="true">
                {formatClock(p.scrub)}
                {fine && <span className="vt-bubble-fine">{t('hplayer.fine', { n: fine })}</span>}
              </span>
            )}
          </div>
          <button type="button" className="vt-time is-end" onClick={() => setRemaining((r) => !r)} aria-label={t('m.timeToggle')}>
            {remaining ? `-${formatClock(p.duration - shownTime)}` : formatClock(p.duration)}
          </button>
          <button type="button" className="vt-btn" onClick={p.toggleFullscreen} aria-label={p.fullscreen ? t('vp.exitFullscreen') : t('vp.fullscreen')}>
            <Icon name={p.fullscreen ? 'shrink' : 'expand'} size={s.icon} />
          </button>
          </div>
          {!slot && actions}
        </div>
      </div>
      {slot && createPortal(actions, slot)}

      {deck?.show && <EpisodeSheet show={deck.show} open={open === 'episodes'} onClose={() => p.setMenu(null)} inline={inline} frame={frame} />}
      <PlayerSettings
        t={t}
        open={inSettings}
        start={open ? START[open] : undefined}
        onClose={() => p.setMenu(null)}
        variant={sideways ? 'panel' : 'sheet'}
        inline={inline}
        hasSubs={p.hasSubs}
        canEarlier={p.canEarlier}
        subOn={p.subOn}
        subMenu={p.subMenu}
        subs={p.subs}
        tracks={p.audio}
        deck={deck}
        quality={p.quality}
      />
    </div>
  )
}
