import { useState } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { useI18n } from '../i18n'
import { accountKey, accountRequest, type Account } from '../lib/hentaiAccount'
import { setAniListLinked, setHentaisTab } from '../lib/localTab'
import { OpenPage } from './SetupParts'

/** AniList shows the token on this page of its own, ready to copy. */
const REDIRECT = 'https://anilist.co/api/v2/oauth/pin'

/** Settings > General: the "Hentais" tab appears once the user connected an own AniList access. */
export default function HentaiUnlock({ onDone }: { onDone: () => void }) {
  const de = useI18n().lang === 'de'
  const cache = useQueryClient()
  const [client, setClient] = useState('')
  const [token, setToken] = useState('')
  const [copied, setCopied] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const id = /^\d{1,9}$/.test(client.trim()) ? Number(client) : undefined

  async function connect() {
    setBusy(true)
    setError('')
    try {
      cache.setQueryData(accountKey, await accountRequest<Account>('', 'POST', { token: token.trim() }))
      setAniListLinked(true)
      setHentaisTab(true)
      onDone()
    } catch (e) {
      const code = e instanceof Error ? e.message : ''
      setError(
        code === '429' ? (de ? 'AniList ist ausgelastet. Versuch es in einer Minute noch einmal.' : 'AniList is busy. Try again in a minute.')
          : code === '423' ? (de ? 'Der Bereich ist mit deiner PIN gesperrt. Entsperr ihn zuerst.' : 'This area is locked with your PIN. Unlock it first.')
            : code === '422' ? (de ? 'AniList kennt diesen Token nicht. Kopier ihn noch einmal komplett.' : 'AniList does not know this token. Copy it again, all of it.')
              : de ? 'AniList ist gerade nicht erreichbar. Versuch es gleich noch einmal.' : 'AniList cannot be reached right now. Try again in a moment.',
      )
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="einst-sub is-block hentai-unlock">
      <p className="field-hint">
        {de ? 'Nur für Erwachsene. Der Tab braucht deinen eigenen, kostenlosen AniList-Zugang.' : 'Adults only. The tab needs your own free AniList access.'}
      </p>
      <ol className="ob-howto">
        <li>
          <span>
            {de ? 'Bei AniList anmelden, „Create New Application“ wählen, einen Namen eintippen und als Redirect URL diese Adresse einfügen:' : 'Sign in to AniList, choose “Create New Application”, type any name and paste this address as the redirect URL:'}
            <code className="hentai-unlock-url">{REDIRECT}</code>
          </span>
          <span className="open-page">
            <button type="button" className="btn btn-glass btn-s" onClick={() => void navigator.clipboard.writeText(REDIRECT).then(() => setCopied(true), () => setCopied(false))}>
              {copied ? (de ? 'Kopiert' : 'Copied') : de ? 'Adresse kopieren' : 'Copy address'}
            </button>
            <OpenPage page="anilist_client" label={de ? 'AniList öffnen' : 'Open AniList'} />
          </span>
        </li>
        <li>
          <span>
            <label htmlFor="anilist-id">{de ? 'Die „ID“ von dort hier eintippen und zustimmen:' : 'Type the “ID” you see there and approve:'}</label>
          </span>
          <span className="open-page">
            <input id="anilist-id" className="input" inputMode="numeric" autoComplete="off" maxLength={9} placeholder="12345" value={client} onChange={(e) => setClient(e.target.value)} />
            <OpenPage page="anilist_login" client={id} disabled={id === undefined} label={de ? 'Token holen' : 'Get token'} />
          </span>
        </li>
        <li>
          <span>
            <label htmlFor="anilist-token">{de ? 'Den langen Token, den AniList zeigt, hier einfügen:' : 'Paste the long token AniList shows you:'}</label>
          </span>
          <form
            className="open-page"
            onSubmit={(e) => {
              e.preventDefault()
              void connect()
            }}
          >
            <input id="anilist-token" className="input" type="password" autoComplete="off" spellCheck={false} maxLength={8192} value={token} onChange={(e) => setToken(e.target.value)} />
            <button type="submit" className="btn btn-primary btn-s" disabled={busy || !token.trim()}>
              {busy ? (de ? 'Frage AniList …' : 'Asking AniList …') : de ? 'Verbinden' : 'Connect'}
            </button>
          </form>
        </li>
      </ol>
      {error && (
        <p className="field-error" role="alert">
          {error}
        </p>
      )}
      <p className="field-hint">
        {de ? 'Flimmer merkt sich den Token nur, bis du die App schließt. Der Tab bleibt danach trotzdem da.' : 'Flimmer keeps the token only until you quit the app. The tab stays after that.'}
      </p>
    </div>
  )
}
