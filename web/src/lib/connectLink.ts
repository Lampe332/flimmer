import { useSyncExternalStore } from 'react'

/** A scanned QR code from the PC: address, PIN and the PC's name as a label. */
export interface ConnectLink {
  url: string
  pin: string
  name: string
}

interface LinkWindow {
  /** Called by MainActivity with the checked parts of `flimmer://connect`; true = taken over. */
  flimmerConnect?: (address: string, pin: string, name: string) => boolean
  /** The same for `flimmer://marketplace`: the link of a marketplace; true = taken over. */
  flimmerMarketplace?: (link: string) => boolean
  FlimmerLink?: { ready(): void }
}

let current: ConnectLink | null = null
const listeners = new Set<() => void>()
const set = (next: ConnectLink | null) => {
  current = next
  listeners.forEach((l) => l())
}

/** A private IPv4 address with a port, as the app checks it too. */
function isHomeAddress(text: string): boolean {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3}):(\d{1,5})$/.exec(text)
  if (!m) return false
  const [a, b, c, d, port] = m.slice(1).map(Number) as [number, number, number, number, number]
  if ([a, b, c, d].some((n) => n > 255) || port < 1 || port > 65535) return false
  return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168)
}

/** From the first render on: take scanned codes from the app and tell it that the page listens. */
function listen() {
  const w = window as unknown as LinkWindow
  if (w.flimmerConnect) return
  w.flimmerConnect = (address, pin, name) => {
    if (!isHomeAddress(String(address)) || !/^\d{6}$/.test(String(pin))) return true
    // Only plain letters in the label: no control or direction characters.
    set({ url: String(address), pin: String(pin), name: String(name).replace(/[\p{C}]/gu, '').trim().slice(0, 40) })
    return true
  }
  w.flimmerMarketplace = (link) => {
    // The settings page shows the link in its field; nothing is added without a tap there.
    if (!/^https?:\/\//i.test(String(link)) || String(link).length > 300) return true
    history.pushState({}, '', `/einstellungen/quellen?tab=market&add=${encodeURIComponent(String(link))}`)
    window.dispatchEvent(new PopStateEvent('popstate', { state: {} }))
    return true
  }
  w.FlimmerLink?.ready()
}

export function useConnectLink(): [ConnectLink | null, () => void] {
  const link = useSyncExternalStore(
    (on) => {
      listeners.add(on)
      listen()
      return () => listeners.delete(on)
    },
    () => current,
  )
  return [link, () => set(null)]
}
