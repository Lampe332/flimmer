import { IS_ANDROID_APP } from '../lib/platform'
import { useState } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { useI18n } from '../i18n'
import { useClip } from '../lib/clip'
import { accountKey, accountRequest, type Account } from '../lib/hentaiAccount'
import { setupApi } from '../lib/setup'
import { Guide, Waiting } from './Guide'
import Icon from './Icon'

/** AniList shows the token on this page of its own, ready to copy. */
const REDIRECT = 'https://anilist.co/api/v2/oauth/pin'
const CLIENT = 'flimmer.anilist.client'

/** Connects AniList with the user's own client. The ID is kept (it is no secret), so the next time is one click. */
export default function AniListGuide({ onDone }: { onDone?: () => void }) {
  const de = useI18n().lang === 'de'
  const cache = useQueryClient()
  const [client, setClient] = useState(() => {
    try {
      return localStorage.getItem(CLIENT) ?? ''
    } catch {
      return ''
    }
  })
  const [at, setAt] = useState(client ? 1 : 0)
  const [token, setToken] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const id = /^\d{1,9}$/.test(client.trim()) ? Number(client) : undefined

  async function connect(raw: string) {
    setBusy(true)
    setError('')
    try {
      const account = await accountRequest<Account>('', 'POST', { token: raw.trim() })
      onDone?.()
      cache.setQueryData(accountKey, account)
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
  const watching = useClip('anilist', at === 1 && !busy, (text) => void connect(text))
  const failed = () => setError(de ? 'Der Browser ließ sich nicht öffnen.' : 'The browser could not be opened.')

  return (
    <div className="anilist-guide">
      <Guide
        at={at}
        onAt={setAt}
        steps={[
          {
            title: de ? 'Zugang bei AniList anlegen' : 'Create an access at AniList',
            body: (
              <>
                <p>
                  {de
                    ? 'Klick bei AniList auf „Create New Application“. Name: egal. Redirect URL: einfach einfügen, Flimmer hat sie dir schon kopiert.'
                    : 'At AniList choose “Create New Application”. Name: anything. Redirect URL: just paste, Flimmer has copied it for you.'}
                </p>
                <div className="gd-row">
                  <button
                    type="button"
                    className="btn btn-primary"
                    onClick={() => {
                      setError('')
                      void navigator.clipboard.writeText(REDIRECT).catch(() => undefined)
                      setupApi.open('anilist_client').then(() => setAt(1), failed)
                    }}
                  >
                    {de ? 'Adresse kopieren und AniList öffnen' : 'Copy address and open AniList'}
                    <Icon name="right" size={15} />
                  </button>
                </div>
                <code className="gd-url">{REDIRECT}</code>
              </>
            ),
          },
          {
            title: de ? 'Verbinden' : 'Connect',
            body: (
              <>
                <p>
                  {de
                    ? 'AniList zeigt dir jetzt eine „ID“. Tipp sie hier ein, hol den Token und kopier ihn.'
                    : 'AniList now shows an “ID”. Type it here, get the token and copy it.'}
                </p>
                <form
                  className="gd-row"
                  onSubmit={(e) => {
                    e.preventDefault()
                    if (id === undefined) return
                    setError('')
                    try {
                      localStorage.setItem(CLIENT, String(id))
                    } catch {
                      /* storage blocked: typed again next time */
                    }
                    setupApi.open('anilist_login', id).catch(failed)
                  }}
                >
                  <input className="input anilist-id" inputMode="numeric" autoComplete="off" maxLength={9} placeholder="ID" aria-label="AniList ID" value={client} onChange={(e) => setClient(e.target.value)} />
                  <button type="submit" className="btn btn-primary" disabled={id === undefined}>
                    {de ? 'Token holen' : 'Get token'}
                    <Icon name="right" size={15} />
                  </button>
                </form>
                {busy ? <Waiting>{de ? 'Frage AniList …' : 'Asking AniList …'}</Waiting> : watching && <Waiting>{de ? 'Kopier den Token. Flimmer erkennt ihn von selbst.' : 'Copy the token. Flimmer notices by itself.'}</Waiting>}
                <form
                  className="token-row"
                  onSubmit={(e) => {
                    e.preventDefault()
                    if (token.trim()) void connect(token)
                  }}
                >
                  <input
                    className="input token-input"
                    type="password"
                    autoComplete="off"
                    spellCheck={false}
                    maxLength={8192}
                    placeholder={IS_ANDROID_APP ? (de ? 'Token hier einfügen' : 'Paste the token here') : de ? 'Oder den Token hier einfügen' : 'Or paste the token here'}
                    aria-label={de ? 'AniList-Token' : 'AniList token'}
                    value={token}
                    onChange={(e) => setToken(e.target.value)}
                  />
                  {token.trim() && (
                    <button type="submit" className="btn btn-primary btn-s" disabled={busy}>
                      {de ? 'Verbinden' : 'Connect'}
                    </button>
                  )}
                </form>
              </>
            ),
          },
        ]}
      />
      {error && (
        <p className="field-error" role="alert">
          {error}
        </p>
      )}
    </div>
  )
}
