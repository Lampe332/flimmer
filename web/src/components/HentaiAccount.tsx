import { useState } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { useI18n } from '../i18n'
import { useHentaiPrefs } from '../lib/hentaiPrefs'
import { accountKey, accountRequest, useAccount, type Account } from '../lib/hentaiAccount'
import { Toggle } from './Controls'

export default function HentaiAccount() {
  const { online, privateMode } = useHentaiPrefs()
  const { data, isLoading, isError, refetch } = useAccount()
  const de = useI18n().lang === 'de'
  const cache = useQueryClient()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  async function update(action: 'connect' | 'disconnect' | 'switch', enabled?: boolean, token?: string) {
    if (busy) return
    setBusy(true)
    setError('')
    try {
      await cache.cancelQueries({ queryKey: accountKey })
      const result = action === 'connect' ? await accountRequest<Account>('', 'POST', { token })
        : action === 'disconnect' ? await accountRequest<Account>('', 'DELETE')
        : await accountRequest<Account>('/tracking', 'POST', { enabled })
      cache.setQueryData(accountKey, result)
    } catch (e) {
      setError(e instanceof Error && e.message === '429' ? (de ? 'AniList ist ausgelastet. Bitte später erneut versuchen.' : 'AniList is busy. Try again later.')
        : action === 'connect' ? (de ? 'Anmeldung fehlgeschlagen. Prüfe Token und Verbindung.' : 'Sign-in failed. Check your token and connection.')
          : (de ? 'Die Änderung konnte nicht gespeichert werden.' : 'Could not apply this change.'))
      void refetch()
    } finally { setBusy(false) }
  }
  return <section className="hh-account" aria-labelledby="hh-account-title">
    <h2 id="hh-account-title">AniList</h2>
    {isLoading ? <p>{de ? 'Kontostatus wird geladen …' : 'Checking account…'}</p>
      : isError ? <>
          <p role="alert">{de ? 'Kontostatus konnte nicht geladen werden.' : 'Could not check your account.'}</p>
          <button type="button" className="btn btn-glass" onClick={() => void refetch()}>{de ? 'Neu laden' : 'Retry'}</button>
        </>
      : data?.name ? <div className="hh-identity">
          <strong>{de ? 'Verbunden mit ' : 'Connected to '}{data.name}</strong>
          <button className="btn btn-glass" type="button" disabled={busy} onClick={() => void update('disconnect')}>{de ? 'Trennen' : 'Disconnect'}</button>
        </div>
      : <>
        <p>{de ? 'Du kannst ohne Konto suchen. Zum Speichern deines Fortschritts brauchst du einen persönlichen AniList-Zugriffstoken.'
          : 'Search works without an account. To save progress, enter your personal AniList access token.'}</p>
        <p>{de ? 'Flimmer behält den Token nur im Arbeitsspeicher, bis du die App schließt.'
          : 'Flimmer keeps the token in memory only until you quit the app.'}</p>
        {!online && <p role="status">{de ? 'Zum Verbinden schalte unter „Quellen“ den Online-Zugriff ein.' : 'To connect, turn on online access under Sources.'}</p>}
        <form className="hh-connect" autoComplete="off" onSubmit={e => {
          e.preventDefault()
          const form = e.currentTarget
          const input = form.querySelector('input')!
          const token = input.value.trim()
          form.reset()
          if (online && token) void update('connect', undefined, token)
        }}>
          <input type="password" autoComplete="off" spellCheck={false} aria-label={de ? 'AniList-Zugriffstoken' : 'AniList access token'}
            placeholder={de ? 'AniList-Zugriffstoken' : 'AniList access token'} maxLength={8192} required disabled={!online || busy} />
          <button type="submit" className="btn btn-glass" disabled={!online || busy}>{de ? 'Verbinden' : 'Connect'}</button>
        </form>
      </>}
    {error && <p role="alert">{error}</p>}
    <Toggle label={de ? 'Fortschritt auf AniList speichern' : 'Save progress on AniList'}
      checked={!!data?.enabled} disabled={busy || !data?.name || (!online && !data?.enabled)}
      onChange={enabled => void update('switch', enabled)}
      hint={de ? 'Ab 96 % einer Folge sendet Flimmer die Folgennummer an AniList. Das gilt nur für Titel mit AniList-ID.'
        : 'At 96% of an episode, Flimmer sends the episode number to AniList. Only applies to titles with an AniList ID.'} />
    <p>{de ? 'Neue Einträge sind privat. Bestehende Einträge behalten ihre Sichtbarkeit. Dein bisheriger Verlauf wird nicht übertragen.'
      : 'New entries are private. Existing entries keep their visibility. Your previous history is not shared.'}</p>
    {data?.enabled && (privateMode || !online) && <p role="status">{de ? 'Die Übertragung pausiert, solange du privat oder offline schaust.' : 'Updates pause during private or offline playback.'}</p>}
  </section>
}
