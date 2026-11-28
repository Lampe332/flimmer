/**
 * "Ton später": the video element's sound runs through Web Audio with a DelayNode. Built only on the first value
 * above 0, once per element; the element is hung on the context only while it runs (a halted context means no
 * sound at all). Volume, mute and speed keep working on the element. "Ton früher" (below 0) is not done here.
 */
type Chain = { ctx: AudioContext; delay: DelayNode }

const chains = new WeakMap<HTMLMediaElement, Chain>()
export const AUDIO_DELAY_MAX_S = 2.5

export type AudioDelayResult = 'ok' | 'failed' | 'unsupported'

/**
 * A media element source only carries sound the page may read: a foreign address without CORS plays as silence.
 * Fine are blob: (hls.js / MSE), the page's own origin, or an element loaded with crossOrigin.
 */
function readable(el: HTMLMediaElement): boolean {
  const src = el.currentSrc || el.src
  if (!src) return false
  if (src.startsWith('blob:') || src.startsWith('data:')) return true
  if (el.crossOrigin !== null) return true
  try {
    return new URL(src, window.location.href).origin === window.location.origin
  } catch {
    return false
  }
}

/**
 * Sets the sound delay in ms (values at or below 0 mean no delay). 'failed': the audio context did not start.
 * 'unsupported': the source's sound cannot be routed (see readable), nothing was built.
 */
export async function applyAudioDelay(el: HTMLMediaElement, ms: number): Promise<AudioDelayResult> {
  const sec = Math.min(AUDIO_DELAY_MAX_S, Math.max(0, ms) / 1000)
  let chain = chains.get(el)
  if (!chain) {
    if (sec <= 0) return 'ok'
    if (!readable(el)) return 'unsupported'
    let ctx: AudioContext | undefined
    try {
      ctx = new AudioContext({ latencyHint: 'playback' })
      await ctx.resume()
    } catch {
      void ctx?.close().catch(() => undefined)
      return 'failed'
    }
    if (ctx.state !== 'running') {
      void ctx.close().catch(() => undefined)
      return 'failed'
    }
    // a second call may have built the chain while this one waited
    const built = chains.get(el)
    if (built) {
      void ctx.close().catch(() => undefined)
      chain = built
    } else {
      try {
        const source = ctx.createMediaElementSource(el)
        const delay = ctx.createDelay(AUDIO_DELAY_MAX_S)
        source.connect(delay).connect(ctx.destination)
        chain = { ctx, delay }
        chains.set(el, chain)
      } catch {
        void ctx.close().catch(() => undefined)
        return 'failed'
      }
    }
  }
  chain.delay.delayTime.setTargetAtTime(sec, chain.ctx.currentTime, 0.02)
  return 'ok'
}

/** Tears the chain down; only when the element itself goes away (a closed context leaves it silent). */
export function closeAudioDelay(el: HTMLMediaElement) {
  const chain = chains.get(el)
  if (!chain) return
  chains.delete(el)
  void chain.ctx.close().catch(() => undefined)
}
