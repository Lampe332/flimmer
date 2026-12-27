import { IS_ANDROID_APP } from '../lib/platform'
import { useEffect, useLayoutEffect, useState } from 'react'
import { Link, Outlet } from 'react-router'
import { useI18n } from '../i18n'
import { changePin, useEncryptedLibrary, checkLock, lockScreen, pinDelay, setPin, unlock, useScreenLock } from '../lib/hentaiLock'
import Icon from './Icon'
import '../hentai-hub.css'

function PinForm({ mode, close }: { mode: 'enable' | 'unlock' | 'disable' | 'change'; close?: (changed: boolean) => void }) {
  const de = useI18n().lang === 'de'
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState('')
  const [delay, setDelay] = useState(pinDelay)
  const waiting = delay > 0
  useEffect(() => {
    if (!waiting) return
    const timer = window.setInterval(() => setDelay(pinDelay()), 500)
    return () => window.clearInterval(timer)
  }, [waiting])
  const setup = mode === 'enable'
  const changing = mode === 'change'
  const label = changing ? de ? 'PIN ändern' : 'Change PIN' : setup ? de ? 'PIN festlegen' : 'Set PIN' : mode === 'disable' ? de ? 'PIN entfernen' : 'Remove PIN' : de ? 'Entsperren' : 'Unlock'
  return <form className="hh-pin" onSubmit={async event => {
    event.preventDefault()
    const form = event.currentTarget
    const data = new FormData(form)
    const pin = String(data.get('pin'))
    if (busy || delay) return
    const next = String(data.get('newPin'))
    if (changing && next === pin) {
      setMessage(de ? 'Wähle eine andere PIN.' : 'Choose a different PIN.')
      return
    }
    if ((setup || changing) && data.get('again') !== (changing ? next : pin)) {
      setMessage(de ? 'Die beiden PINs stimmen nicht überein.' : 'The two PINs do not match.')
      return
    }
    setBusy(true)
    try {
      const ok = await (changing ? changePin(pin, next) : setup ? setPin(pin) : unlock(pin, mode === 'disable'))
      if (ok) close?.(changing)
      else {
        setDelay(pinDelay())
        setMessage(pinDelay() ? '' : de ? 'PIN ist falsch.' : 'Incorrect PIN.')
        form.reset()
        form.querySelector('input')?.focus()
      }
    } catch { setMessage(de ? 'PIN ist auf diesem Gerät nicht verfügbar.' : 'PIN unavailable on this device.') }
    finally { setBusy(false) }
  }}>
    {(changing ? ['pin', 'newPin', 'again'] : setup ? ['pin', 'again'] : ['pin']).map(name => <label key={name}>
      {name === 'newPin' ? de ? 'Neue PIN (4–8 Ziffern)' : 'New PIN (4–8 digits)'
        : name === 'again' ? de ? 'PIN wiederholen' : 'Repeat PIN'
        : changing ? de ? 'Bisherige PIN' : 'Current PIN' : de ? 'PIN (4–8 Ziffern)' : 'PIN (4–8 digits)'}
      <input autoFocus={name === 'pin'} type="password" name={name} inputMode="numeric" autoComplete="off" pattern="[0-9]{4,8}" maxLength={8} required />
    </label>)}
    {delay > 0 && <p role="status">{de ? 'Erneut versuchen in ' : 'Try again in '}{delay} s</p>}
    {message && <p role="alert">{message}</p>}
    <div className="actions">
      <button className="btn btn-primary" disabled={busy || !!delay}>{busy ? '…' : label}</button>
      {close ? <button className="btn btn-glass" type="button" disabled={busy} onClick={() => close(false)}>{de ? 'Abbrechen' : 'Cancel'}</button>
        : <Link className="btn btn-glass" to="/">{de ? 'Zurück' : 'Back'}</Link>}
    </div>
  </form>
}

export function PinSettings() {
  const de = useI18n().lang === 'de'
  const lock = useScreenLock()
  const vault = useEncryptedLibrary()
  const [changed, setChanged] = useState(false)
  const [editing, setEditing] = useState(false)
  return <>
    <h2 className="hh-pin-heading">{de ? 'PIN-Sperre' : 'PIN lock'}
      <span>{vault ? de ? 'Verschlüsselt' : 'Encrypted' : lock === 'off' ? de ? 'Aus' : 'Off' : de ? 'Aktiv' : 'On'}</span>
    </h2>
    {vault ? <p>{de
      ? 'Die PIN entsperrt „Local“ und diesen Bereich. Flimmer entschlüsselt die Dateien bei Bedarf im Arbeitsspeicher. Im Explorer bleiben sie verschlüsselt. Eine neue PIN gilt nur für die aktive Bibliothek. Bestehende Sicherungen behalten ihre bisherige PIN.'
      : 'Your PIN unlocks Local and this section. Files are decrypted in memory on demand and stay encrypted in Explorer. Changing the PIN affects only the active library. Existing backups keep their previous PIN.'}</p>
      : <p>{IS_ANDROID_APP ? (de ? 'Eine PIN schützt diesen Bereich. Sobald du ihn verlässt, sperrt Flimmer ihn und blendet seine Einträge aus.' : 'A PIN protects this section. Flimmer locks it and hides its entries as soon as you leave.')
        : de ? 'Eine PIN schützt diesen Bereich und „Local“. Beim Verlassen beider Bereiche sperrt Flimmer den Zugriff auf Medien und blendet die Einträge aus. Die Originaldateien im Explorer bleiben zugänglich.' : 'One PIN protects this section and Local. Leaving both sections blocks media access in Flimmer and hides their entries. Original files remain accessible in Explorer.'}</p>}
    {changed && <p role="status">{de ? 'Die PIN wurde geändert.' : 'PIN changed.'}</p>}
    {editing ? <PinForm mode={vault ? 'change' : lock === 'off' ? 'enable' : 'disable'} close={ok => {
      setChanged(ok)
      setEditing(false)
    }} />
      : <div className="actions">
        <button className="btn btn-glass" onClick={() => { setEditing(true); setChanged(false) }}>{vault ? de ? 'PIN ändern' : 'Change PIN' : lock === 'off' ? de ? 'PIN festlegen' : 'Set PIN' : de ? 'PIN entfernen' : 'Remove PIN'}</button>
        {lock !== 'off' && <button className="btn btn-glass" onClick={lockScreen}>{de ? 'Jetzt sperren' : 'Lock now'}</button>}
      </div>}
  </>
}

export default function HentaiGate() {
  const de = useI18n().lang === 'de'
  const lock = useScreenLock()
  useLayoutEffect(() => {
    if (lock === 'locked' || lock === 'unavailable') {
      window.scrollTo({ top: 0, behavior: 'instant' })
      document.title = 'Flimmer'
    }
  }, [lock])
  if (lock === 'checking') return <section className="hh-screen" aria-busy="true" />
  if (lock === 'unavailable') return <section className="hh-screen">
    <p role="alert">{de ? 'Sperre konnte nicht geprüft werden.' : 'Could not check the lock.'}</p>
    <button className="btn btn-glass" onClick={() => void checkLock()}>{de ? 'Erneut versuchen' : 'Try again'}</button>
  </section>
  if (lock !== 'locked') return <Outlet />
  return <section className="hh-screen">
    <Icon name="shield" size={32} />
    <h1>{de ? 'Bereich gesperrt' : 'Section locked'}</h1>
    <PinForm mode="unlock" />
  </section>
}
