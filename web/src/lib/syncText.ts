import type { Key } from '../i18n'
import { ApiError } from './api'
import { locale } from './format'
import { lanAllowed, type SyncStatus } from './sync'

export type T = (k: Key, vars?: Record<string, string | number>) => string

/** "vor 5 Sekunden" / "5 seconds ago"; the first two seconds "gerade eben". */
export function ago(at: number | string, t: T): string {
  const ms = typeof at === 'number' ? at : new Date(at).getTime()
  if (Number.isNaN(ms)) return ''
  const s = Math.max(0, (Date.now() - ms) / 1000)
  if (s < 2) return t('sync.justNow')
  const rtf = new Intl.RelativeTimeFormat(locale(), { numeric: 'auto' })
  if (s < 60) return rtf.format(-Math.round(s), 'second')
  if (s < 3600) return rtf.format(-Math.round(s / 60), 'minute')
  if (s < 86400) return rtf.format(-Math.round(s / 3600), 'hour')
  return rtf.format(-Math.round(s / 86400), 'day')
}

/** `192.168.1.20:43300` from `http://192.168.1.20:43300`. */
export const host = (url: string) => url.replace(/^https?:\/\//, '').replace(/\/$/, '')

/** The phone's model from the WebView's user agent ("Pixel 8"), for the PC's device list. */
export function deviceName(): string | undefined {
  const m = /Android [\d.]+; ([^;)]+)/.exec(navigator.userAgent)?.[1]?.replace(/ Build\/.*$/, '').trim()
  return m && m !== 'K' ? m : undefined
}

/** Unreachable: on Android 17 often only because the home network is not allowed for Flimmer. */
const unreachable = (t: T) => t(lanAllowed() ? 'sync.errUnreachable' : 'sync.errLocalNetwork')

/** What went wrong while connecting and what to do, in one sentence. */
export function errorText(e: unknown, t: T): string {
  const vars = { area: t('einst.devices'), button: t('lan.pairStart') }
  if (!(e instanceof ApiError)) return t('sync.errOther')
  switch (e.code) {
    case 'denied':
      return t('sync.errDenied')
    case 'expired':
      return t('sync.errExpired')
    case 'busy':
      return t('sync.errBusy')
    case 'wrong_pin':
      return t('sync.errPin')
    case 'closed':
      return t('sync.errClosed', vars)
    case 'locked': {
      // The server names the wait as "try again in m:ss".
      const time = /in (\d+:\d{2})/.exec(e.message)?.[1]
      return time ? t('sync.errLockedFor', { time }) : t('sync.errLocked')
    }
    case 'self_pair':
      return t('sync.errSelf')
    case 'full':
      return t('sync.errFull')
    case 'hub_unreachable':
      return unreachable(t)
    case 'hub_too_old':
      return t('sync.errOld')
    case 'hub_refused':
    case 'pair_failed':
      return t('sync.errRefused')
  }
  if (e.status === 0) return unreachable(t)
  if (e.status === 400) return t('sync.errAddress')
  return t('sync.errOther')
}

/** Why the last round failed, in the user's language (the server's `last_error` is English). */
export function lastErrorText(s: SyncStatus, t: T): string {
  switch (s.last_error_code) {
    case 'unreachable':
    case 'timeout':
    case 'network':
      return unreachable(t)
    case 'refused':
      return t('sync.errHubRefused', { area: t('einst.devices'), button: t('lan.pairStart') })
    case undefined:
    case null:
      return s.last_error ?? ''
  }
  return t('sync.errOther')
}

export type SyncState = 'none' | 'running' | 'off' | 'problem' | 'ok'

/** The one word for the sync that every place shows. */
export function syncState(s: SyncStatus): SyncState {
  if (!s.connected) return 'none'
  // Right after connecting there is no result yet: the first round is on its way.
  if (s.running || (!s.last_ok && !s.last_error)) return 'running'
  if (!s.last_error) return 'ok'
  // Android blocking the home network looks the same but needs the user, not the PC.
  return ['unreachable', 'timeout', 'network'].includes(s.last_error_code ?? '') && lanAllowed() ? 'off' : 'problem'
}

/** The line for a state: "PC ist aus. 3 Änderungen warten und gehen später raus." */
export function syncLine(s: SyncStatus, t: T): string {
  switch (syncState(s)) {
    case 'none':
      return t('sync.stNone')
    case 'running':
      return t('sync.stRunning')
    case 'ok':
      return t('sync.stOk')
    case 'problem':
      return t('sync.stProblem')
    case 'off': {
      const n = s.pending
      if (n == null) return t('sync.stOff')
      return n === 0 ? t('sync.stOffNone') : n === 1 ? t('sync.stOffOne') : t('sync.stOffMany', { n })
    }
  }
}
