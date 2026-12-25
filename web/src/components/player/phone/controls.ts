/**
 * Sizes, timings and gesture rules of the phone player.
 *
 * Taken from Seanime Mobile (github.com/Lampe332/seanime-mobile, GPL-3.0), files
 * native/src/main/_features/player/control-sizes.ts (controlSizes, fitBarButton, BOX_COMPACT_HEIGHT) and
 * the gesture constants of native/src/main/_features/player/player-logic.ts / player-screen.tsx.
 * Adapted to the web: CSS px instead of dp, no React Native imports.
 */

export type ControlSizes = {
  button: number
  icon: number
  play: number
  playIcon: number
  seek: number
  centerGap: number
  padX: number
  padTop: number
  /** under the bottom bar, before the safe area */
  padBottom: number
  timeText: number
  titleText: number
  /** height of the time bar's visible track */
  track: number
  /** the time bar's thumb (1.35x while scrubbing) */
  thumb: number
}

export const TABLET_MIN_WIDTH = 1000
/** The title shows from this width (phone landscape). */
export const WIDE_MIN_WIDTH = 560
/** Under this height the middle row gets smaller buttons. */
export const COMPACT_HEIGHT = 300
/** No button is smaller than this, however full its row. */
export const MIN_BUTTON = 48

export function controlSizes(width: number, height: number): ControlSizes {
  let s: ControlSizes
  if (width >= TABLET_MIN_WIDTH) {
    s = { button: 56, icon: 26, play: 96, playIcon: 42, seek: 76, centerGap: 88, padX: 32, padTop: 16, padBottom: 16, timeText: 16, titleText: 20, track: 6, thumb: 18 }
  } else if (width >= WIDE_MIN_WIDTH) {
    s = { button: MIN_BUTTON, icon: 24, play: 80, playIcon: 36, seek: 64, centerGap: 64, padX: 24, padTop: 8, padBottom: 8, timeText: 14, titleText: 17, track: 5, thumb: 16 }
  } else {
    s = { button: MIN_BUTTON, icon: 24, play: 64, playIcon: 30, seek: 52, centerGap: 28, padX: 8, padTop: 4, padBottom: 4, timeText: 13, titleText: 15, track: 4, thumb: 14 }
  }
  if (height > 0 && height < COMPACT_HEIGHT) return { ...s, play: 60, playIcon: 28, seek: MIN_BUTTON }
  return s
}

/** The bars hide this long after the last touch while playing. */
export const HIDE_MS = 5000
/** A single tap waits this long for a second one (double tap). */
export const TAP_MS = 280
export const RIPPLE_MS = 700
export const LONG_PRESS_MS = 450
export const LONG_PRESS_RATE = 2
/** Moving further than this cancels a tap or a long press. */
export const SLOP = 10
export const HUD_MS = 600
/** Spreading or closing two fingers by this factor fills the screen or shows the whole picture. */
export const PINCH = 1.15
/** The lock opens after holding this long. */
export const UNLOCK_MS = 800
/** The lock button hides again after this. */
export const LOCK_SHOW_MS = 3000
/** Fine search: the further the finger is above the time bar, the slower it moves. [from px, factor, label] */
const FINE: [number, number, string][] = [
  [200, 0.1, '1/10'],
  [130, 0.25, '1/4'],
  [64, 0.5, '1/2'],
]
export function fineScrub(above: number): { rate: number; label: string } {
  const step = FINE.find(([from]) => above >= from)
  return step ? { rate: step[1], label: step[2] } : { rate: 1, label: '' }
}
