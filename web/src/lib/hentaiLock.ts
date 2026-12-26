import { useSyncExternalStore } from 'react'

// The server owns PIN verification and media access. This window always starts closed.
const legacy = 'flimmer.hentais.screen-lock'
const eventKey = 'flimmer.private.changed'
type LockState = 'checking' | 'off' | 'locked' | 'unlocked' | 'unavailable'
type Status = { enabled: boolean; unlocked: boolean; vault?: boolean }
let encrypted = false
let state: LockState = 'checking'
let retryAt = 0
let started = false
let generation = 0
let closing: Promise<void> | undefined
const listeners = new Set<() => void>()
const subscribe = (fn: () => void) => {
  listeners.add(fn)
  return () => { listeners.delete(fn) }
}
const change = (next: LockState) => {
  state = next
  if (next === 'locked' || next === 'unavailable') window.dispatchEvent(new Event('flimmer:private-closed'))
  listeners.forEach(fn => fn())
}
export const useEncryptedLibrary = () => useSyncExternalStore(subscribe, () => encrypted)
export const useScreenLock = () => useSyncExternalStore(subscribe, () => state)
export const useConcealed = () => !['off', 'unlocked'].includes(useScreenLock())
export const privateRoute = (path: string) => /^\/(?:local|hentais|private)(?:\/|$)/i.test(path)
export const pinDelay = () => Math.max(0, Math.ceil((retryAt - Date.now()) / 1000))

function broadcast() {
  try { localStorage.setItem(eventKey, crypto.randomUUID()) } catch { /* one window */ }
}

async function request(body?: object, keepalive = false): Promise<Status> {
  const response = await fetch('/api/private-lock', {
    method: body ? 'POST' : 'GET', cache: 'no-store', keepalive,
    headers: body ? { 'Content-Type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  })
  if (response.status === 429) retryAt = Date.now() + (Number(response.headers.get('Retry-After')) || 30) * 1000
  if (!response.ok) throw new Error(String(response.status))
  const status = await response.json()
  if (typeof status.enabled !== 'boolean' || typeof status.unlocked !== 'boolean') throw new Error('Invalid lock state')
  encrypted = status.vault === true
  return status
}

export async function checkLock(initial = false) {
  if (initial && started) return
  started = true
  const turn = ++generation
  change('checking')
  try {
    let status = await request()
    if (turn !== generation) return
    const old = localStorage.getItem(legacy)
    if (old && !status.enabled) {
      const { salt, hash } = JSON.parse(old)
      status = await request({ action: 'migrate', salt, hash })
      if (!status.enabled) throw new Error('Migration failed')
    }
    if (old && status.enabled) {
      localStorage.removeItem(legacy)
      broadcast()
    }
    if (turn !== generation) return
    if (status.enabled && status.unlocked) {
      status = await request({ action: 'lock' })
      broadcast()
    }
    if (turn === generation) change(status.enabled ? 'locked' : 'off')
  } catch { if (turn === generation) change('unavailable') }
}

export function lockScreen() {
  if (state !== 'unlocked') return
  const turn = ++generation
  change('locked')
  closing = request({ action: 'lock' }, true).then(result => {
    if (result.enabled && result.unlocked) throw new Error('Lock failed')
    broadcast()
  }).catch(() => { if (turn === generation) change('unavailable') })
}

async function applyPin(action: 'enable' | 'unlock' | 'disable' | 'change', pin: string, newPin?: string) {
  if (!/^\d{4,8}$/.test(pin) || pinDelay()) return false
  await closing
  const turn = ++generation
  try {
    const result = await request({ action, pin, newPin })
    if (turn !== generation || !privateRoute(location.pathname)) {
      change(result.enabled ? 'locked' : 'off')
      if (result.enabled && result.unlocked) await request({ action: 'lock' }, true)
      broadcast()
      return false
    }
    if (!result.unlocked || result.enabled !== (action !== 'disable')) return false
    retryAt = 0
    change(result.enabled ? 'unlocked' : 'off')
    broadcast()
    return true
  } catch (error) {
    if (error instanceof Error && (error.message === '403' || error.message === '429')) return false
    if (turn === generation) change('unavailable')
    throw error
  }
}

export const changePin = (pin: string, newPin: string) => applyPin('change', pin, newPin)
export const setPin = (pin: string) => applyPin('enable', pin)
export const unlock = (pin: string, remove = false) => applyPin(remove ? 'disable' : 'unlock', pin)

window.addEventListener('pagehide', lockScreen)
// Never grant a second window access just because the browser shares its cookies.
async function refresh(revoked: boolean) {
  if (!started || (!revoked && (state === 'checking' || state === 'unavailable'))) return
  if (revoked) {
    generation++
    change('locked')
  }
  const turn = generation
  try {
    const status = await request()
    if (turn !== generation) return
    if (!status.enabled) change('off')
    else if (!status.unlocked || state !== 'unlocked') change('locked')
  } catch {
    if (turn === generation) change('unavailable')
  }
}
window.addEventListener('storage', e => {
  if (e.key === eventKey) void refresh(true)
})
window.addEventListener('focus', () => void refresh(false))
window.addEventListener('pageshow', e => { if (e.persisted) void refresh(true) })
