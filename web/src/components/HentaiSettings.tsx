import { useState } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { useI18n } from '../i18n'
import { setDiscreet, useDiscreet } from '../lib/localTab'
import { IS_ANDROID_APP } from '../lib/platform'
import { setHentaiPrefs, useHentaiPrefs } from '../lib/hentaiPrefs'
import { Toggle } from './Controls'
import { PinSettings } from './HentaiGate'
import HentaiAccount from './HentaiAccount'
import Icon from './Icon'
import './HentaiSettings.css'

function Catalogue() {
  const de = useI18n().lang === 'de'
  const cache = useQueryClient()
  const { online } = useHentaiPrefs()

  return <>
    <h2 className="einst-sec-title">{de ? 'Online-Zugriff' : 'Online access'}</h2>
    <Toggle label={de ? 'Online-Katalog' : 'Online catalogue'} checked={online}
      hint={de ? 'AniList erhält Suchbegriffe, Filter und IDs von Titeln und Studios. Die Suche nutzt kein Konto.'
        : 'AniList receives search terms, filters, title IDs and studio IDs. Search does not use your account.'}
      onChange={on => {
        setHentaiPrefs({ online: on })
        if (!on) cache.removeQueries({ queryKey: ['hentai'] })
      }} />
    {!online && <p role="status">{de ? (IS_ANDROID_APP ? 'Online-Zugriff ist aus.' : 'Online-Zugriff ist aus. Lokale Dateien kannst du weiter abspielen.')
      : IS_ANDROID_APP ? 'Online access is off.' : 'Online access is off. Local files still play.'}</p>}
  </>
}

function Privacy() {
  const de = useI18n().lang === 'de'
  const { privateMode } = useHentaiPrefs()
  const discreet = useDiscreet()
  // The switches are about playing own files, which the Android app does not have.
  if (IS_ANDROID_APP) return <PinSettings />
  return <>
    <h2 className="einst-sec-title">{de ? 'Privatsphäre' : 'Privacy'}</h2>
    <Toggle label={de ? 'Privat abspielen' : 'Private playback'} checked={privateMode}
      hint={de ? 'Verlauf und Fortschritt bleiben unverändert. Flimmer meldet keinen Fortschritt an AniList.'
        : 'Your history and progress stay unchanged. AniList updates pause.'}
      onChange={on => setHentaiPrefs({ privateMode: on })} />
    <Toggle label={de ? 'Titel in Windows verbergen' : 'Hide titles in Windows'} checked={discreet}
      hint={de ? 'In der Mediensteuerung und im Fenstertitel steht nur „Flimmer“.' : 'Show only Flimmer in media controls and the window title.'}
      onChange={setDiscreet} />
    <PinSettings />
  </>
}

function Appearance() {
  const de = useI18n().lang === 'de'
  const { previews, randomRow, hideWatched } = useHentaiPrefs()
  return <>
    <h2 className="einst-sec-title">{IS_ANDROID_APP ? (de ? 'Startseite' : 'Home') : de ? 'Startseite und Vorschau' : 'Home and previews'}</h2>
    <Toggle label={de ? 'Zufallsauswahl anzeigen' : 'Show random picks'} checked={randomRow}
      onChange={on => setHentaiPrefs({ randomRow: on })} />
    {!IS_ANDROID_APP && <><Toggle label={de ? 'Gesehene Titel ausblenden' : 'Hide watched titles'} checked={hideWatched}
      hint={de ? 'Gilt nur für Online-Empfehlungen auf der Startseite. Listen und lokale Dateien bleiben sichtbar.'
        : 'Only affects online recommendations on Home. Your lists and local files stay visible.'}
      onChange={on => setHentaiPrefs({ hideWatched: on })} />
    <Toggle label={de ? 'Vorschau auf dem Cover' : 'Preview on hover'} checked={previews}
      hint={de ? 'Lass die Maus auf einem Cover, um Infos zu sehen. Schnellaktionen bleiben immer verfügbar.'
        : 'Pause over a cover to see details. Quick actions are always available.'}
      onChange={on => setHentaiPrefs({ previews: on })} /></>}
  </>
}

const sections = [
  ['globe', 'Katalog', 'Catalogue', Catalogue],
  ['shield', 'Privat & PIN', 'Privacy & PIN', Privacy],
  ['home', 'Startseite', 'Home', Appearance],
  ['chart', 'AniList', 'AniList', HentaiAccount],
] as const

export default function HentaiSettings() {
  const de = useI18n().lang === 'de'
  const [current, setCurrent] = useState(0)
  return <section className="hh-settings prefs" onFocus={event => {
    // A control can be in the viewport but behind the fixed phone bar or hub tabs.
    if (event.target.matches(':focus-visible')) event.target.scrollIntoView({ block: 'nearest' })
  }}>
    <div className="prefs-rail">
      <h1 className="einst-title">{de ? 'Einstellungen' : 'Settings'}</h1>
      <p>{IS_ANDROID_APP ? (de ? 'Hentais auf diesem Gerät' : 'Hentais on this device') : de ? 'Hentais auf diesem PC' : 'Hentais on this PC'}</p>
      <div className="prefs-nav" role="tablist" aria-label={de ? 'Bereiche' : 'Sections'} onKeyDown={event => {
        const step = window.matchMedia('(max-width: 640px)').matches ? 2 : 1
        const next = new Map([
          ['ArrowUp', current - step], ['ArrowDown', current + step],
          ['ArrowLeft', current - 1], ['ArrowRight', current + 1],
          ['Home', 0], ['End', sections.length - 1],
        ]).get(event.key)
        if (next === undefined) return
        event.preventDefault()
        const index = (next + sections.length) % sections.length
        setCurrent(index)
        event.currentTarget.querySelectorAll('button')[index]?.focus()
      }}>
        {sections.map(([icon, german, english], i) =>
          <button type="button" className="prefs-nav-link" key={icon} role="tab" id={'hh-tab-' + icon}
            aria-selected={current === i} aria-current={current === i || undefined} aria-controls={'hh-panel-' + icon}
            tabIndex={current === i ? 0 : -1} onClick={() => setCurrent(i)}>
            <Icon name={icon} size={18} />{de ? german : english}
          </button>)}
      </div>
    </div>
    {sections.map(([icon, , , Content], i) =>
      <div key={icon} role="tabpanel" id={'hh-panel-' + icon} aria-labelledby={'hh-tab-' + icon} hidden={current !== i}>
        <Content />
      </div>)}
  </section>
}
