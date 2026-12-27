import { useEffect, useMemo, useRef, useState, type CSSProperties, type PointerEvent, type ReactNode } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Link, NavLink, Navigate, useLocation, useNavigate, useParams, useSearchParams } from 'react-router'
import { PrefRow, Reveal, Segmented, Toggle, useShown } from '../components/Controls'
import Icon, { type IconName } from '../components/Icon'
import { LanSettings, ThisDevice } from '../components/LanSettings'
import { SyncSettings } from '../components/SyncSettings'
import LiveSubs from '../components/LiveSubs'
import PlayerPrefGroups, { NoAdsToggle } from '../components/player/PlayerPrefGroups'
import ProviderList from '../components/ProviderList'
import ExtensionsSettings from '../components/ExtensionsSettings'
import { OpenPage, ProtonSteps, VpnImport } from '../components/SetupParts'
import TmdbGuide from '../components/TmdbGuide'
import { startTour } from '../components/Tour'
import { VpnBadge } from '../components/Torrents'
import { UpdateDot, UpdateRows } from '../components/UpdateWindow'
import { DirectSwitch, QueueFields, SourceList } from '../components/TorrentSettingsParts'
import { LANGUAGES, textIn, useI18n, type Dict, type Key, type Lang, type Vars } from '../i18n'
import { ApiError, api, type AudioLang, type MediaType, type MinHeight, type Settings as ScanSettings, type SortKey, type SubtitleSettings } from '../lib/api'
import { extra, region } from '../lib/extra'
import { formatRating } from '../lib/format'
import { ACCENTS, CARD_SIZES, COUNTDOWNS, HOME_ROWS, PREVIEW_MODES, START_PAGES, TEXT_SIZES, loadPrefs, resetLocalPrefs, setPrefs, usePrefs, type Accent, type HomeRow } from '../lib/prefs'
import { lockScreen, useConcealed } from '../lib/hentaiLock'
import { resetHentaiPrefs } from '../lib/hentaiPrefs'
import { clearMarks, forgetSeen } from '../lib/localMarks'
import { setAniListLinked, setDiscreet, setHentaisTab, useAniListLinked, useDiscreet, useHentaisPages, useHentaisTab, useLocalPages } from '../lib/localTab'
import HentaiUnlock from '../components/HentaiUnlock'
import { FINE_MQ, IS_ANDROID_APP, useFinePointer, useIsPhone } from '../lib/platform'
import { useSession } from '../lib/session'
import { fileAccept, readTextFile, setupApi, useSetup, type Page } from '../lib/setup'
import { useTitle } from '../lib/title'
import { formatBytes, refreshTorrents, torrentApi, useTorrents, type TorrentSettings } from '../lib/torrents'
import { useUpdate } from '../lib/update'
import MobileSettings from './MobileSettings'

/**
 * One area of the settings, its own page at /einstellungen/<id>, shared with the phone's list (MobileSettings).
 * `pc`: only where the server runs on this device (PC window, Android app), not on a device paired to a PC.
 */
export type SectionDef = { id: string; label: Key; icon: IconName; summary: Key; pc?: boolean }

export const SECTIONS: SectionDef[] = [
  { id: 'allgemein', label: 'pref.general', icon: 'sliders', summary: 'einst.sumGeneral' },
  { id: 'wiedergabe', label: 'pref.playback', icon: 'play', summary: 'einst.sumPlay' },
  { id: 'quellen', label: 'pref.sources', icon: 'layers', summary: 'einst.sumSources' },
  { id: 'downloads', label: 'einst.downloads', icon: 'download', summary: 'einst.sumDownloads', pc: true },
  { id: 'geraete', label: 'einst.devices', icon: 'app', summary: 'einst.sumDevices' },
  { id: 'daten', label: 'einst.data', icon: 'folder', summary: 'einst.sumData' },
]
const shownHere = (s: SectionDef, device: boolean) => !(device && s.pc)

/** Areas that moved: old addresses (also ?s=player, #torrents) open the new area at the right row. */
const MOVED: Partial<Record<string, { s: string; find?: Key }>> = {
  player: { s: 'wiedergabe' },
  erweiterungen: { s: 'quellen', find: 'ext.links' },
  torrents: { s: 'downloads', find: 'einst.vpnFile' },
  geraet: { s: 'geraete' },
  sync: { s: 'geraete', find: 'sync.title' },
  tmdb: { s: 'daten', find: 'einst.tmdb' },
  info: { s: 'daten', find: 'pref.licenses' },
}

/** A second click (double-click) on a link to the page already open must not add a history entry. */
export const onceTo = (to: string) => (e: { preventDefault: () => void }) => {
  if (window.location.pathname === to) e.preventDefault()
}

/** Rows that need a hovering mouse (or a PC's media keys): hidden on touch, also from the search. */
const MOUSE_ONLY = new Set<Key>(['pref.tilt', 'pref.preview', 'pref.wheel', 'einst.mediaKeys'])
/**
 * Rows the Android app leaves out, also from the search: the phone's server never learns intros (detect.rs SUPPORTED)
 * and cannot read the free space of its storage (torrent.rs free_space is None there, so the reserve never applies).
 */
const NOT_IN_APP = new Set<Key>(['einst.introLearn', 'set.minFree'])

/** `pc`: not on a paired device; `desk`: also not in the Android app; `device`: only on a paired one; `app`: only in the Android app. */
type Where = 'pc' | 'desk' | 'device' | 'app'
const isHere = (at: Where | undefined, device: boolean) =>
  !at || (at === 'pc' ? !device : at === 'desk' ? !device && !IS_ANDROID_APP : at === 'device' ? device : IS_ANDROID_APP)

/**
 * Every setting the search can find: its area, its label (the text of the row on the page) and its hint.
 * `o`: the label it had before, still a word people search for; `w`: other words, German and English
 * ("autoplay" finds the next-episode switch).
 */
const INDEX: { s: string; k: Key; h?: Key; o?: Key; at?: Where; w?: string }[] = [
  { s: 'allgemein', k: 'settings.language', h: 'einst.langHint', w: 'sprache language ui' },
  { s: 'allgemein', k: 'pref.start', h: 'pref.startHint', w: 'startseite startup home' },
  { s: 'allgemein', k: 'einst.country', h: 'einst.countryHint', w: 'land region gebiet österreich schweiz deutschland country where to watch wo läuft' },
  { s: 'allgemein', k: 'einst.services', h: 'einst.servicesHint', w: 'netflix disney prime wow abo dienste streaming anbieter subscriptions services' },
  { s: 'allgemein', k: 'einst.accent', h: 'einst.accentHint', o: 'pref.accent', w: 'farbe color colour theme akzent lampe' },
  { s: 'allgemein', k: 'pref.cards', w: 'karten kartengröße poster cover größe groß klein kompakt card size large small compact' },
  { s: 'allgemein', k: 'pref.textSize', w: 'text schrift schriftgröße größe zoom skalierung lesbar tv 4k font size scale' },
  { s: 'allgemein', k: 'pref.motion', h: 'pref.motionHint', w: 'animation animationen bewegung reduce motion' },
  { s: 'allgemein', k: 'pref.tilt', h: 'pref.tiltHint', w: 'neigung neigen kippen wackeln 3d maus tilt lean mouse hover' },
  { s: 'allgemein', k: 'pref.ambient', h: 'pref.ambientHint', w: 'stimmungslicht licht schein leuchten hintergrund mood light glow ambient background' },
  { s: 'allgemein', k: 'pref.preview', w: 'vorschau drüberfahren aufpoppen popup verzögerung hover preview delay' },
  { s: 'allgemein', k: 'taste.adjust', h: 'einst.tasteHint', w: 'geschmack vorschläge empfehlungen genres taste recommendations' },
  { s: 'allgemein', k: 'pref.spoiler', h: 'pref.spoilerHint', w: 'spoiler spoilerschutz unscharf verschwommen verraten folgen beschreibung standbild blur spoilers hide episodes description thumbnail unwatched' },
  { s: 'allgemein', k: 'pref.homeRows', h: 'pref.homeRowsHint', w: 'startseite reihen zeilen regale reihenfolge sortieren ausblenden verstecken anordnen home rows shelves order sort reorder hide layout' },
  { s: 'allgemein', k: 'einst.all', h: 'einst.allHint', w: 'erweitert experte profi advanced expert mehr' },
  { s: 'wiedergabe', k: 'pref.audioLang', h: 'einst.audioHint', w: 'tonspur audio track dub synchro' },
  { s: 'wiedergabe', k: 'pref.rememberVolume', h: 'pref.rememberVolumeHint', w: 'lautstärke volume sound ton' },
  { s: 'wiedergabe', k: 'pref.volume', w: 'lautstärke volume sound ton' },
  { s: 'wiedergabe', k: 'pref.subLang', h: 'einst.subHint', w: 'untertitel subtitles subs cc captions' },
  { s: 'wiedergabe', k: 'pref.subFallback', h: 'pref.subFallbackHint', w: 'ersatz ersatzsprache zweite sprache untertitel englisch fallback second language subtitles subs backup' },
  { s: 'wiedergabe', k: 'einst.subEngine', h: 'pref.subEngineHint', o: 'pref.subEngine', at: 'pc', w: 'übersetzen übersetzung untertitel translate translation subtitles google deepl lm studio ki ai' },
  { s: 'wiedergabe', k: 'einst.lmUrl', h: 'einst.lmHint', at: 'desk', w: 'lm studio adresse url lokal local' },
  { s: 'wiedergabe', k: 'pref.deeplKey', h: 'einst.deeplHint', at: 'pc', w: 'deepl api key schlüssel übersetzen translate' },
  { s: 'wiedergabe', k: 'pref.osKey', h: 'einst.osHint', at: 'pc', w: 'opensubtitles open subtitles api key schlüssel untertitel subtitles' },
  { s: 'wiedergabe', k: 'sub.liveTitle', h: 'sub.liveHint', at: 'desk', w: 'live untertitel erzeugen modell model whisper ki ai download laden spracherkennung automatisch generate subtitles speech recognition transcribe' },
  { s: 'wiedergabe', k: 'pref.autoNext', h: 'pref.autoNextHint', w: 'autoplay auto play automatisch abspielen binge next episode nächste folge' },
  { s: 'wiedergabe', k: 'pref.countdown', w: 'autoplay countdown timer sekunden seconds' },
  { s: 'wiedergabe', k: 'pref.fullscreen', h: 'pref.fullscreenHint', w: 'vollbild fullscreen full screen' },
  { s: 'wiedergabe', k: 'pref.grpSubStyle', w: 'untertitel größe untertitelgröße untertitel-größe untertitelgrösse schriftgröße textgröße subtitlesize subtitle-size subtitles text size schrift hintergrund farbe gelb weiß kontur rand umriss lesbar subtitle size font background colour color yellow white outline edge readable cc' },
  { s: 'wiedergabe', k: 'pref.seekStep', h: 'pref.seekStepHint', w: 'sprungweite spulen vorspulen zurückspulen pfeiltasten doppeltipp seek step skip forward rewind arrow keys double tap jump 10 sekunden seconds' },
  { s: 'wiedergabe', k: 'pref.wheel', h: 'einst.wheelHint', w: 'mausrad scrollrad maus scrollen lautstärke spulen mouse wheel scroll volume seek' },
  { s: 'wiedergabe', k: 'pref.hideControls', h: 'einst.hideControlsHint', w: 'steuerleiste ausblenden verschwindet bedienleiste leiste zeit controls hide auto hide toolbar bar timeout' },
  { s: 'wiedergabe', k: 'einst.mediaKeys', h: 'einst.mediaKeysHint', o: 'pref.mediaKeys', w: 'medientasten tastatur play pause windows mediensteuerung overlay sperrbildschirm media keys keyboard media session controls lock screen' },
  { s: 'wiedergabe', k: 'pref.vivid', h: 'einst.vividHint', w: 'sättigung saettigung farben kräftiger kräftigere farben farbig bunter kontrast bild saturation increase saturation colours colors vivid stronger colours contrast picture' },
  { s: 'wiedergabe', k: 'pref.speed', h: 'pref.speedHint', w: 'tempo geschwindigkeit wiedergabegeschwindigkeit schneller langsamer speed playback rate faster slower 1.25x 1.5x' },
  { s: 'wiedergabe', k: 'pref.resumeBack', h: 'pref.resumeBackHint', w: 'fortsetzen weiterschauen zurückspringen zurückspulen resume continue rewind back start position' },
  { s: 'wiedergabe', k: 'pref.stillWatching', h: 'einst.stillHint', w: 'schaust du noch noch da binge einschlafen schlaf pause frage still watching are you there sleep' },
  { s: 'wiedergabe', k: 'pref.grpSkip', h: 'einst.skipHint', w: 'überspringen intro vorspann rückblick abspann skip intro recap credits opening ending button knopf' },
  { s: 'wiedergabe', k: 'einst.introLearn', h: 'einst.introLearnHint', o: 'pref.introLearn', w: 'intro abspann credits outro erkennen lernen selbst fingerabdruck ton learn detect intros fingerprint sound skip überspringen' },
  { s: 'quellen', k: 'ext.links', h: 'ext.linksHint', w: 'erweiterungen erweiterung extensions extension marketplace addons add-ons plugins quellen quelle sources provider anbieter installieren install github repo link' },
  { s: 'quellen', k: 'ext.installedTitle', w: 'installiert installed löschen entfernen delete remove aktualisieren update updates an aus enable disable stream torrent' },
  { s: 'quellen', k: 'scan.minQuality', h: 'einst.minQualityHint', w: 'qualität quality auflösung resolution 1080p 4k hd' },
  { s: 'quellen', k: 'pref.sourceLang', h: 'einst.sourceLangHint' },
  { s: 'quellen', k: 'scan.tie', h: 'einst.tieHint' },
  { s: 'quellen', k: 'pref.noAds', h: 'pref.noAdsHint', w: 'werbung werbefrei ohne werbung seiten quellen anbieter ads ad free no ads sites sources providers' },
  { s: 'quellen', k: 'einst.prefetch', h: 'pref.prefetchHint', o: 'scan.prefetch', w: 'puffer buffer ruckeln preload' },
  { s: 'quellen', k: 'einst.parallel', h: 'einst.parallelHint', o: 'pref.parallel' },
  { s: 'quellen', k: 'einst.hideFailed', h: 'einst.hideFailedHint', o: 'pref.hideFailed' },
  { s: 'quellen', k: 'einst.sourceTime', h: 'einst.sourceTimeHint', o: 'pref.sourceTime', w: 'zeitlimit time limit timeout zeit sekunden seconds scan quelle source webseite website' },
  { s: 'quellen', k: 'einst.web', h: 'einst.webHint', o: 'web.title' },
  { s: 'downloads', k: 'set.moviesDir', w: 'ordner speicherort folder location' },
  { s: 'downloads', k: 'set.seriesDir', w: 'ordner speicherort folder location' },
  { s: 'downloads', k: 'set.download', h: 'einst.downHint', w: 'download tempo speed geschwindigkeit bandbreite bandwidth drosseln throttle limit begrenzen' },
  { s: 'downloads', k: 'set.upload', h: 'einst.upHint' },
  { s: 'downloads', k: 'dl.maxActive', h: 'einst.maxActiveHint' },
  { s: 'downloads', k: 'set.minFree', h: 'einst.minFreeHint' },
  { s: 'downloads', k: 'einst.auto', h: 'einst.autoHint', w: 'automatisch regeln neue folgen automatic rules' },
  { s: 'downloads', k: 'einst.vpnFile', h: 'einst.vpnFileHint', o: 'set.vpnFile', w: 'vpn proton wireguard conf' },
  { s: 'downloads', k: 'direct.allow', h: 'direct.allowHint' },
  { s: 'downloads', k: 'einst.torrentSources', h: 'src.hint', o: 'src.title' },
  { s: 'geraete', k: 'lan.address', h: 'lan.addressHint', at: 'desk' },
  { s: 'geraete', k: 'lan.devices', at: 'desk' },
  { s: 'geraete', k: 'lan.pairStart', at: 'desk', w: 'verbinden koppeln handy tablet qr code pin wlan wifi connect pair phone sync' },
  { s: 'geraete', k: 'lan.thisDevice', at: 'device' },
  { s: 'geraete', k: 'sync.title', h: 'sync.intro', at: 'app', w: 'sync abgleich abgleichen synchronisieren pc computer koppeln verbinden pair connect pin handy tablet qr code' },
  { s: 'daten', k: 'pref.historyPause', h: 'einst.historyPauseHint', at: 'pc', w: 'verlauf history pausieren pause privat private gast guest inkognito incognito statistik statistics' },
  { s: 'daten', k: 'pref.continueAge', h: 'einst.continueHint', at: 'pc', w: 'weiterschauen continue watching alt old ausblenden hide tage days' },
  { s: 'daten', k: 'einst.historyClear', h: 'einst.historyClearHint', o: 'pref.history', at: 'pc' },
  { s: 'daten', k: 'einst.backup', h: 'einst.backupHint', o: 'pref.backup', at: 'pc', w: 'export import datei file umzug' },
  { s: 'daten', k: 'einst.csv', h: 'einst.csvHint', at: 'pc', w: 'letterboxd imdb trakt csv import watchlist' },
  { s: 'daten', k: 'pref.cache', at: 'pc', w: 'speicher platz storage space' },
  { s: 'daten', k: 'einst.tmdb', h: 'einst.tmdbHint', o: 'pref.tmdb', at: 'pc', w: 'tmdb token schlüssel key api' },
  { s: 'daten', k: 'pref.reset', h: 'einst.resetHint', at: 'pc' },
  { s: 'daten', k: 'einst.help', h: 'einst.helpHint', w: 'hilfe fragen faq tastenkürzel shortcuts questions' },
  { s: 'daten', k: 'pref.tour' },
  { s: 'daten', k: 'pref.setup', at: 'pc' },
  { s: 'daten', k: 'einst.version', w: 'version update aktualisieren über about' },
  { s: 'daten', k: 'update.row', h: 'update.check', w: 'update version aktualisieren aktualisierung upgrade' },
  { s: 'daten', k: 'update.auto', h: 'update.autoHint', w: 'update version aktualisieren automatisch' },
  { s: 'daten', k: 'pref.licenses', w: 'lizenz lizenzen open source' },
]

type Hit = { sec: SectionDef; k?: Key; h?: Key }

const ACCENT_SWATCH: Record<Accent, string> = {
  amber: '#ffb443',
  rose: '#ff7f9c',
  mint: '#5fd8b0',
  sky: '#7db4ff',
  violet: '#b48cff',
  red: '#ff6450',
  green: '#8fd65c',
  white: '#eef0f7',
}

/** lower case without accents, so "qualitat" finds "Qualität" */
const norm = (s: string) => s.toLocaleLowerCase().normalize('NFD').replace(/\p{M}/gu, '').replace(/\s+/g, ' ').trim()

/** Edits between a and b (a swap of neighbours counts once), or `max + 1` once more are needed. */
function edits(a: string, b: string, max: number): number {
  if (Math.abs(a.length - b.length) > max) return max + 1
  let pp: number[] = []
  let p = Array.from({ length: b.length + 1 }, (_, j) => j)
  for (let i = 1; i <= a.length; i++) {
    const c = [i]
    let low = i
    for (let j = 1; j <= b.length; j++) {
      let v = Math.min(p[j]! + 1, c[j - 1]! + 1, p[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1))
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) v = Math.min(v, pp[j - 2]! + 1)
      c.push(v)
      low = Math.min(low, v)
    }
    if (low > max) return max + 1
    pp = p
    p = c
  }
  return p[b.length] ?? max + 1
}

/** A typed word with a slip ("kreftiger", "saturaton") still finds its word or the start of it; short words stay
 * exact, so "rot" never finds "tor". */
function nearWord(w: string, hay: string[]): boolean {
  if (w.length < 5) return false
  const max = w.length >= 8 ? 2 : 1
  return hay.some((h) => {
    for (let l = w.length - 1; l <= w.length + 1; l++) if (h.length >= l && edits(w, h.slice(0, l), max) <= max) return true
    return false
  })
}

/** One area: its groups one under the other. */
function Section({ id, children }: { id: string; children: ReactNode }) {
  return (
    <div className="prefs-sec" id={`sec-${id}`}>
      {children}
    </div>
  )
}

/** A card of related rows under a short heading. */
function Group({ title, children }: { title?: string; children: ReactNode }) {
  return (
    <section className="set-card pref-card pref-group" aria-label={title}>
      {title && <h3 className="pref-group-title">{title}</h3>}
      {children}
    </section>
  )
}

function SectionBody({ id, device, name }: { id: string; device: boolean; name: string | null }) {
  switch (id) {
    case 'wiedergabe':
      return <Player device={device} />
    case 'quellen':
      return <Sources />
    case 'downloads':
      return <Downloads />
    case 'geraete':
      return <Devices device={device} name={name} />
    case 'daten':
      return <Data device={device} />
    default:
      return <General />
  }
}

/** The search over all settings, in the app language, English and German (loaded on the first query). */
function useSettingsSearch(q: string, sections: SectionDef[], device: boolean): Hit[] {
  const { t } = useI18n()
  const [dicts, setDicts] = useState<[Lang, Dict][] | null>(null)
  const want = q.trim() !== ''
  useEffect(() => {
    if (!want || dicts) return
    let on = true
    void Promise.all(
      LANGUAGES.filter((l) => l.id === 'en' || l.id === 'de').map((l) => l.load().then((d): [Lang, Dict] => [l.id, d])),
    ).then((d) => on && setDicts(d))
    return () => {
      on = false
    }
  }, [want, dicts])
  const update = !!useUpdate()
  // the website names, so a website name finds the group of website switches
  const sites = useQuery({ queryKey: ['providers'], queryFn: api.providers, enabled: want, retry: false, staleTime: 60_000 }).data
  return useMemo(() => {
    const words = norm(q).split(' ').filter(Boolean)
    if (!words.length) return []
    const names = (sites ?? []).map((p) => p.name).join(' ')
    const text = (k?: Key) => (k ? `${t(k)} ${(dicts ?? []).map(([l, d]) => textIn(d, l, k)).join(' ')}${k === 'einst.webHint' ? ` ${names}` : ''}` : '')
    // exact parts first; only when they find nothing, words with a slip count too
    let loose = false
    const fits = (hay: string) => {
      const h = norm(hay)
      if (!loose) return words.every((w) => h.includes(w))
      const parts = h.split(/[^\p{L}\p{N}]+/u).filter(Boolean)
      return words.every((w) => h.includes(w) || nearWord(w, parts))
    }
    const hits: Hit[] = []
    // on touch the mouse-only rows are not on the page, so the search does not offer them either
    const fine = window.matchMedia(FINE_MQ).matches
    const collect = () => {
      for (const sec of sections) if (fits(`${text(sec.label)} ${text(sec.summary)}`)) hits.push({ sec })
      for (const e of INDEX) {
        if (!fine && MOUSE_ONLY.has(e.k)) continue
        if (IS_ANDROID_APP && NOT_IN_APP.has(e.k)) continue
        if (!isHere(e.at, device)) continue
        if (!update && e.k.startsWith('update.')) continue
        const sec = sections.find((s) => s.id === e.s)
        if (sec && fits(`${text(e.k)} ${text(e.h)} ${text(e.o)} ${e.w ?? ''} ${text(sec.label)}`)) hits.push({ sec, k: e.k, h: e.h })
      }
    }
    collect()
    if (!hits.length) {
      loose = true
      collect()
    }
    // the rows whose own label fits come first
    return hits.sort((a, z) => Number(!!z.k && fits(text(z.k))) - Number(!!a.k && fits(text(a.k)))).slice(0, 24)
  }, [q, sections, device, t, dicts, sites, update])
}

function hitTo(h: Hit) {
  return { pathname: `/einstellungen/${h.sec.id}` }
}

function SearchField({ q, setQ, first }: { q: string; setQ: (q: string) => void; first: Hit | undefined }) {
  const { t } = useI18n()
  const navigate = useNavigate()
  return (
    <label className="pref-search">
      <Icon name="search" size={17} />
      <input
        type="search"
        value={q}
        placeholder={t('pref.searchPh')}
        aria-label={t('pref.searchLabel')}
        aria-controls="pref-results"
        enterKeyHint="go"
        autoComplete="off"
        spellCheck={false}
        onChange={(e) => setQ(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Escape' && q) {
            e.preventDefault()
            setQ('')
          }
          if (e.key === 'Enter' && first) {
            e.preventDefault()
            setQ('')
            navigate(hitTo(first), { state: { find: first.k } })
          }
        }}
      />
      {q && (
        <button type="button" className="pref-search-clear" onClick={() => setQ('')} aria-label={t('common.cancel')}>
          <Icon name="close" size={15} />
        </button>
      )}
    </label>
  )
}

function Results({ q, hits, done }: { q: string; hits: Hit[]; done: () => void }) {
  const { t } = useI18n()
  if (!hits.length)
    return (
      <p className="pref-results-none" id="pref-results" role="status">
        {t('pref.searchNone', { q: q.trim() })}
      </p>
    )
  return (
    <ul className="pref-results" id="pref-results" aria-label={t('pref.searchLabel')}>
      {hits.map((h) => (
        <li key={`${h.sec.id}-${h.k ?? ''}`}>
          <Link to={hitTo(h)} state={{ find: h.k }} className="pref-result" onClick={done}>
            <span className="pref-result-ico">
              <Icon name={h.sec.icon} size={17} />
            </span>
            <span className="pref-result-text">
              <span className="pref-result-title">{t(h.k ?? h.sec.label)}</span>
              <span className="pref-result-sub">{h.k ? (h.h ? `${t(h.sec.label)}: ${t(h.h)}` : t(h.sec.label)) : t(h.sec.summary)}</span>
            </span>
            <Icon name="right" size={16} />
          </Link>
        </li>
      ))}
    </ul>
  )
}

const FINDABLE = '.pref-label, .field-label, h3, h4, summary, button, a, label'

/** Rows that only exist once something else is switched on: the search then leads to that switch. */
const UNTIL: Partial<Record<Key, Key>> = {
  'einst.services': 'einst.country',
  'lan.devices': 'lan.pairStart',
  'lan.address': 'lan.pairStart',
  'ext.installedTitle': 'ext.tabInstalled',
}

/** After a search hit: the row with that label is scrolled into view, its control takes the focus and the row glows once. */
function useFindOnArrival(sec: string | undefined) {
  const location = useLocation()
  const { t } = useI18n()
  const reduce = usePrefs().reduceMotion
  const find = (location.state as { find?: Key } | null)?.find
  useEffect(() => {
    if (!sec || !find) return
    let text = norm(t(find))
    let until = UNTIL[find]
    let tries = 0
    let timer = 0
    let clear = 0
    let row: HTMLElement | null = null
    const look = () => {
      const root = document.getElementById(`sec-${sec}`)
      const within = (r: Element | null, css: string) =>
        r ? [...r.querySelectorAll<HTMLElement>(css)].filter((e) => e.getClientRects().length > 0 || e.closest('details:not([open])')) : []
      // the labels of the rows come first, then headings and buttons, last the switch beside the area
      const all = [...within(root, '.pref-label'), ...within(root, FINDABLE), ...(root ? within(root.closest('.pg-body, main'), '.einst-all .pref-label') : [])]
      const el = all.find((e) => norm(e.textContent ?? '') === text) ?? all.find((e) => norm(e.textContent ?? '').startsWith(text))
      // rows that wait for the server (sources, folders) come a moment later
      if (!el) {
        if (++tries >= 25) {
          if (!until) return
          text = norm(t(until))
          until = undefined
          tries = 0
        }
        timer = window.setTimeout(look, 120)
        return
      }
      const fold = el.closest('details')
      if (fold && !fold.open) fold.open = true
      row = el.matches('button, a') ? el : (el.closest<HTMLElement>('.pref-row, .field') ?? el.closest<HTMLElement>('.pref-group') ?? el)
      const still = reduce || window.matchMedia('(prefers-reduced-motion: reduce)').matches
      row.scrollIntoView({ block: 'center', behavior: still ? 'auto' : 'smooth' })
      const ctl = row.matches('button, a, input, select, summary')
        ? row
        : row.querySelector<HTMLElement>("[role='radio'][aria-checked='true'], [role='switch'], select, input:not([type='hidden']):not([tabindex='-1']), button")
      ctl?.focus({ preventScroll: true })
      row.classList.add('pref-hit')
      clear = window.setTimeout(() => row?.classList.remove('pref-hit'), 2400)
    }
    timer = window.setTimeout(look, 40)
    return () => {
      window.clearTimeout(timer)
      window.clearTimeout(clear)
      row?.classList.remove('pref-hit')
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- once per arrival
  }, [sec, location.key])
}

/** Upright the section list is one sideways row of chips: the chosen one is moved into the middle of that row once,
    so it is never cut off at the edge. Only the row scrolls, the page keeps its place. */
function centerActive(el: HTMLAnchorElement | null) {
  const nav = el?.parentElement
  if (!el || !nav || !el.hasAttribute('aria-current') || nav.dataset.centered === el.href) return
  nav.dataset.centered = el.href
  if (nav.scrollWidth <= nav.clientWidth + 1) return
  const r = el.getBoundingClientRect()
  const n = nav.getBoundingClientRect()
  nav.scrollLeft += r.left + r.width / 2 - (n.left + n.width / 2)
}

export default function Settings() {
  const { t } = useI18n()
  const phone = useIsPhone()
  const { bereich } = useParams()
  const [params] = useSearchParams()
  const location = useLocation()
  const session = useSession().data
  const device = session?.role === 'device'
  const deviceName = session?.device ?? null
  const sections = useMemo(() => SECTIONS.filter((s) => shownHere(s, device)), [device])
  const wanted = bereich ?? (params.get('s') || location.hash.slice(1) || null)
  const moved = wanted ? MOVED[wanted] : undefined
  const sec = wanted ? (sections.find((s) => s.id === (moved?.s ?? wanted)) ?? null) : null
  const [q, setQ] = useState('')
  const hits = useSettingsSearch(q, sections, device)
  const find = (location.state as { find?: Key } | null)?.find
  // the row a search or an old link asked for stays on the page until another area opens
  const [asked, setAsked] = useState<{ sec: string; find: Key } | null>(null)
  if (sec && find && (asked?.sec !== sec.id || asked.find !== find)) setAsked({ sec: sec.id, find })
  else if (asked && asked.sec !== sec?.id) setAsked(null)
  useFindOnArrival(sec?.id)
  useTitle(sec ? t(sec.label) : t('settings.title'))

  // a search ends when the page changes (rail, Back)
  useEffect(() => setQ(''), [location.key])

  // old addresses (/einstellungen/tmdb, ?s=player, #torrents) open the new area at the right place
  if (sec && sec.id !== bereich) {
    const rest = new URLSearchParams(params)
    rest.delete('s')
    return <Navigate to={{ pathname: `/einstellungen/${sec.id}`, search: rest.toString() }} state={{ find: moved?.find ?? find }} replace />
  }
  // a session still loading knows no device yet; an unknown area falls back to the start
  if (bereich && !sec && session) return <Navigate to="/einstellungen" replace />
  if (!wanted && !phone) return <Navigate to="/einstellungen/allgemein" state={location.state} replace />

  const searching = q.trim() !== ''
  const field = <SearchField q={q} setQ={setQ} first={hits[0]} />
  const results = searching ? <Results q={q} hits={hits} done={() => setQ('')} /> : null
  const body = sec ? (
    <Reveal.Provider value={asked ? t(asked.find) : null}>
      <SectionBody key={sec.id} id={sec.id} device={device} name={deviceName} />
      {sec.id !== 'geraete' && (
        <div className="einst-all is-end">
          <AllSwitch />
        </div>
      )}
    </Reveal.Provider>
  ) : null

  if (phone) return <MobileSettings sections={sections} open={sec} search={field} results={results} body={body} />
  return (
    <div className="home browse pg prefs">
      <div className="pg-body prefs-layout">
        <aside className="prefs-rail">
          <h1 className="einst-title">{t('settings.title')}</h1>
          {field}
          <nav className="prefs-nav" aria-label={t('pref.sections')}>
            {sections.map((s) => (
              <NavLink key={s.id} to={`/einstellungen/${s.id}`} className="prefs-nav-link" ref={centerActive} onClick={onceTo(`/einstellungen/${s.id}`)}>
                <Icon name={s.icon} size={18} />
                {t(s.label)}
                {s.id === 'daten' && <UpdateDot />}
              </NavLink>
            ))}
          </nav>
          <div className="einst-all is-rail">
            <AllSwitch />
          </div>
        </aside>
        <div className="prefs-main">
          {!results && sec && <h2 className="einst-sec-title">{t(sec.label)}</h2>}
          {results ?? body}
        </div>
      </div>
    </div>
  )
}

/** "Show all settings": off, the page keeps to what most people need. */
function AllSwitch() {
  const { t } = useI18n()
  const { advanced } = usePrefs()
  return <Toggle label={t('einst.all')} hint={t('einst.allHint')} checked={advanced} onChange={(on) => setPrefs({ advanced: on })} />
}

const COUNTRIES = ['DE', 'AT', 'CH', 'LI', 'LU', 'BE', 'NL', 'FR', 'IT', 'ES', 'PT', 'GB', 'IE', 'DK', 'SE', 'NO', 'FI', 'PL', 'CZ', 'HU', 'GR', 'TR', 'US', 'CA', 'AU', 'NZ', 'JP', 'BR', 'MX', 'IN']

/** Country and the streaming services one pays for: both decide what "where to watch" shows first. */
function WhereRows() {
  const { t, lang } = useI18n()
  const prefs = usePrefs()
  const names = useMemo(() => new Intl.DisplayNames([lang], { type: 'region' }), [lang])
  const list = useMemo(() => {
    const all = prefs.region === 'auto' || COUNTRIES.includes(prefs.region) ? COUNTRIES : [prefs.region, ...COUNTRIES]
    return all.map((c) => ({ c, name: names.of(c) ?? c })).sort((a, z) => a.name.localeCompare(z.name, lang))
  }, [names, lang, prefs.region])
  const own = prefs.region === 'auto' ? region() : null
  return (
    <>
      <PrefRow label={t('einst.country')} hint={t('einst.countryHint')} htmlFor="pref-country">
        <span className="select">
          <select id="pref-country" value={prefs.region} onChange={(e) => setPrefs({ region: e.target.value })}>
            <option value="auto">{own ? t('einst.countryAuto', { name: names.of(own) ?? own }) : t('pref.audioAuto')}</option>
            {list.map((x) => (
              <option key={x.c} value={x.c}>
                {x.name}
              </option>
            ))}
          </select>
          <Icon name="down" size={14} />
        </span>
      </PrefRow>
      <OwnServices />
    </>
  )
}

const FEW_SERVICES = 10

function OwnServices() {
  const { t } = useI18n()
  const { services: mine } = usePrefs()
  const land = region()
  const all = useQuery({ queryKey: ['services', land], queryFn: extra.services, staleTime: 60 * 60_000, retry: false }).data
  const [open, setOpen] = useState(false)
  if (!all?.length) return null
  const shown = open ? all : all.filter((s, n) => n < FEW_SERVICES || mine.includes(s.id))
  const flip = (id: number) => setPrefs({ services: mine.includes(id) ? mine.filter((x) => x !== id) : [...mine, id] })
  return (
    <div className="pref-row einst-stack">
      <div className="pref-text">
        <span className="pref-label">{t('einst.services')}</span>
        <span className="field-hint">{t('einst.servicesHint')}</span>
      </div>
      <div className="einst-services" role="group" aria-label={t('einst.services')}>
        {shown.map((s) => (
          <button key={s.id} type="button" className="einst-service" aria-pressed={mine.includes(s.id)} onClick={() => flip(s.id)}>
            {s.logo ? <img src={s.logo} alt="" width={28} height={28} loading="lazy" decoding="async" /> : <Icon name="tv" size={18} />}
            <span>{s.name}</span>
            {mine.includes(s.id) && <Icon name="check" size={15} stroke={2.4} />}
          </button>
        ))}
        {all.length > FEW_SERVICES && (
          <button type="button" className="link-btn" aria-expanded={open} onClick={() => setOpen(!open)}>
            {open ? t('einst.servicesLess') : t('einst.servicesAll', { n: all.length })}
          </button>
        )}
      </div>
    </div>
  )
}

/** What colour and card size do, on real posters in their real proportions to the page. */
function LookPreview() {
  const { t } = useI18n()
  const home = useQuery({ queryKey: ['home'], queryFn: api.home, staleTime: 5 * 60_000, retry: false }).data
  const items = (home?.trending ?? []).filter((i) => i.poster).slice(0, 8)
  if (!items.length) return null
  return (
    <div className="einst-look" aria-hidden="true">
      {items.map((i, n) => (
        <span key={`${i.type}-${i.id}`} className="einst-look-card">
          <span className="einst-look-poster">
            <img src={i.poster ?? ''} alt="" loading="lazy" decoding="async" />
            {n === 0 && <span className="einst-look-bar" />}
          </span>
          <span className="einst-look-name">{i.title}</span>
          {i.rating ? (
            <span className="einst-look-star">
              <Icon name="star" size={13} />
              {formatRating(i.rating)}
            </span>
          ) : null}
        </span>
      ))}
      <span className="sr-only">{t('einst.preview')}</span>
    </div>
  )
}

function General() {
  const { t, lang, setLang } = useI18n()
  const prefs = usePrefs()
  const fine = useFinePointer()
  const localPages = useLocalPages()
  const hentaisPages = useHentaisPages()
  const hentaisTab = useHentaisTab()
  const linked = useAniListLinked()
  const [unlocking, setUnlocking] = useState(false)
  const concealed = useConcealed()
  const discreet = useDiscreet()
  return (
    <Section id="allgemein">
      <Group title={t('pref.grpStart')}>
          <PrefRow label={t('settings.language')} hint={t('einst.langHint')} htmlFor="pref-lang">
            <span className="select">
              <select id="pref-lang" value={lang} onChange={(e) => setLang(e.target.value as typeof lang)}>
                {LANGUAGES.map((l) => (
                  <option key={l.id} value={l.id} lang={l.locale}>
                    {l.name}
                  </option>
                ))}
              </select>
              <Icon name="down" size={14} />
            </span>
          </PrefRow>
        <PrefRow label={t('pref.start')} hint={t('pref.startHint')}>
          <Segmented
            label={t('pref.start')}
            value={prefs.start}
            options={START_PAGES.map((p) => ({ id: p.id, label: t(p.id === 'watchlist' ? 'einst.startList' : (`pref.start_${p.id}` as Key)) }))}
            onChange={(start) => setPrefs({ start })}
          />
        </PrefRow>
        <WhereRows />
      </Group>
      <Group title={t('pref.grpLook')}>
        <LookPreview />
        <PrefRow label={t('einst.accent')} hint={t('einst.accentHint')}>
          <Segmented
            dots
            label={t('einst.accent')}
            value={prefs.accent}
            options={ACCENTS.map((a) => ({ id: a, label: t(`pref.accent_${a}` as Key), swatch: ACCENT_SWATCH[a] }))}
            onChange={(accent) => setPrefs({ accent })}
          />
        </PrefRow>
        <PrefRow label={t('pref.cards')}>
          <Segmented
            label={t('pref.cards')}
            value={prefs.cardSize}
            options={CARD_SIZES.map((c) => ({ id: c, label: t(`pref.cards_${c}` as Key) }))}
            onChange={(cardSize) => setPrefs({ cardSize })}
          />
        </PrefRow>
        <PrefRow label={t('pref.textSize')}>
          <Segmented
            label={t('pref.textSize')}
            value={String(prefs.textSize)}
            options={TEXT_SIZES.map((n) => ({ id: String(n), label: `${n} %` }))}
            onChange={(v) => setPrefs({ textSize: Number(v) })}
          />
        </PrefRow>
        <Toggle label={t('pref.motion')} hint={t('pref.motionHint')} checked={prefs.reduceMotion} onChange={(reduceMotion) => setPrefs({ reduceMotion })} />
        {fine && <Toggle expert label={t('pref.tilt')} hint={t('pref.tiltHint')} checked={prefs.tilt} onChange={(tilt) => setPrefs({ tilt })} />}
        <Toggle expert label={t('pref.ambient')} hint={t('pref.ambientHint')} checked={prefs.ambient} onChange={(ambient) => setPrefs({ ambient })} />
        {fine && (
          <PrefRow expert label={t('pref.preview')}>
            <Segmented
              label={t('pref.preview')}
              value={prefs.preview}
              options={PREVIEW_MODES.map((m) => ({ id: m, label: t(`pref.preview_${m}` as Key) }))}
              onChange={(preview) => setPrefs({ preview })}
            />
          </PrefRow>
        )}
        {hentaisPages && (
          <Toggle
            label={concealed ? (lang === 'de' ? 'Tab „???“ zeigen' : 'Show the “???” tab') : lang === 'de' ? 'Tab „Hentais“ zeigen' : 'Show the “Hentais” tab'}
            hint={lang === 'de' ? 'Aus: Der Tab und seine Einträge in Merkliste und Verlauf sind ausgeblendet. Nichts wird gelöscht.' : 'Off: the tab and its entries in Watchlist and History are hidden. Nothing is deleted.'}
            checked={hentaisTab || unlocking}
            // the first time AniList has to be connected, then the tab appears
            onChange={(on) => (on && !linked ? setUnlocking(true) : (setUnlocking(false), setHentaisTab(on)))}
          />
        )}
        {hentaisPages && unlocking && !hentaisTab && <HentaiUnlock onDone={() => setUnlocking(false)} />}
        {localPages && !concealed && (
          <Toggle
            label={lang === 'de' ? '„Hentais“ diskret abspielen' : 'Play “Hentais” discreetly'}
            hint={lang === 'de' ? 'Die Medienanzeige von Windows zeigt nur „Flimmer“, keinen Titel und kein Bild. Medientasten gehen weiter.' : 'The Windows media display shows only “Flimmer”, no title and no picture. Media keys still work.'}
            checked={discreet}
            onChange={setDiscreet}
          />
        )}
      </Group>
      <Group title={t('pref.grpHome')}>
        <PrefRow label={t('taste.adjust')} hint={t('einst.tasteHint')}>
          <Link to="/geschmack" className="btn btn-glass btn-s">
            {t('einst.open')}
          </Link>
        </PrefRow>
        <Toggle label={t('pref.spoiler')} hint={t('pref.spoilerHint')} checked={prefs.spoiler} onChange={(spoiler) => setPrefs({ spoiler })} />
        <HomeRows />
      </Group>
    </Section>
  )
}

const GENRE_ROWS: Partial<Record<HomeRow, [MediaType, number]>> = { sciFi: ['movie', 878], animation: ['movie', 16], crime: ['tv', 80], comedy: ['movie', 35] }
const ROW_KEYS: Partial<Record<HomeRow, Key>> = {
  continue: 'home.continue', newEpisodes: 'home.newEpisodes', forYou: 'home.forYou', likedUnwatched: 'home.likedUnwatched', topMoviesToday: 'home.topMoviesToday',
  topTvToday: 'home.topTvToday', popularMovies: 'home.popularMovies', inCinemas: 'home.inCinemas', popularTv: 'home.popularTv',
  genres: 'pref.rowGenres', because: 'pref.rowBecause', topMovies: 'home.topMovies', onAir: 'home.onAir', topTv: 'home.topTv',
  soon: 'start.soon', whatNow: 'start.what',
}

type Drag = { from: number; to: number; dy: number; h: number }

/** Home rows: each on or off; the order changes by dragging the handle, with its arrow keys, or with the arrow buttons. */
function HomeRows() {
  const { t } = useI18n()
  const prefs = usePrefs()
  const movieGenres = useQuery({ queryKey: ['genres', 'movie'], queryFn: () => api.genres('movie'), staleTime: Infinity })
  const tvGenres = useQuery({ queryKey: ['genres', 'tv'], queryFn: () => api.genres('tv'), staleTime: Infinity })
  const order = prefs.homeRows
  const hidden = new Set(prefs.homeHidden)
  const isDefault = hidden.size === 0 && order.every((r, n) => r === HOME_ROWS[n])
  const [drag, setDrag] = useState<Drag | null>(null)
  const [said, setSaid] = useState('')
  const list = useRef<HTMLOListElement>(null)
  /** ends a running drag; the page may leave while a finger is still down */
  const stop = useRef<(() => void) | null>(null)
  useEffect(() => () => stop.current?.(), [])
  const name = (r: HomeRow) => {
    if (r === 'spotA' || r === 'spotB') return t('pref.rowSpot', { n: r === 'spotA' ? 1 : 2 })
    const g = GENRE_ROWS[r]
    if (g) {
      const all = (g[0] === 'movie' ? movieGenres : tvGenres).data
      const kind = t(g[0] === 'movie' ? 'nav.movies' : 'nav.tv')
      const gname = all?.find((x) => x.id === g[1])?.name
      return gname ? `${kind}: ${gname}` : kind
    }
    return t(ROW_KEYS[r] ?? 'pref.homeRows')
  }
  const move = (n: number, to: number) => {
    const r = order[n]
    if (!r || to < 0 || to >= order.length || to === n) return
    const next = [...order]
    next.splice(to, 0, ...next.splice(n, 1))
    setPrefs({ homeRows: next })
    setSaid(t('einst.rowNow', { name: name(r), n: to + 1 }))
  }
  /** Moving a row moves its element, which can lose the focus: it goes back to the same control. */
  const moveBy = (n: number, by: number, ctl: HTMLElement) => {
    move(n, n + by)
    requestAnimationFrame(() => ctl.isConnected && ctl.focus())
  }
  const flip = (r: HomeRow) =>
    setPrefs({ homeHidden: hidden.has(r) ? prefs.homeHidden.filter((x) => x !== r) : [...prefs.homeHidden, r] })

  const grab = (from: number, e: PointerEvent<HTMLButtonElement>) => {
    const li = e.currentTarget.closest('li')
    if (e.button !== 0 || !li || !list.current) return
    e.preventDefault()
    e.currentTarget.focus()
    const h = li.getBoundingClientRect().height
    const startY = e.clientY
    const startTop = list.current.getBoundingClientRect().top
    let y = startY
    let to = from
    let frame = 0
    const scroller = scrollParent(list.current)
    const place = () => {
      // the list itself moves while the page scrolls under the finger
      const dy = y - startY - ((list.current?.getBoundingClientRect().top ?? startTop) - startTop)
      to = Math.max(0, Math.min(order.length - 1, from + Math.round(dy / h)))
      setDrag({ from, to, dy: Math.max(-from * h, Math.min((order.length - 1 - from) * h, dy)), h })
    }
    const tick = () => {
      const edge = y < 110 ? -9 : y > window.innerHeight - 110 ? 9 : 0
      if (edge) {
        scroller.scrollTop += edge
        place()
      }
      frame = requestAnimationFrame(tick)
    }
    const onMove = (m: globalThis.PointerEvent) => {
      if (m.pointerId !== e.pointerId) return
      y = m.clientY
      place()
    }
    const end = (keep: boolean) => {
      cancelAnimationFrame(frame)
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', onUp)
      window.removeEventListener('pointercancel', onCancel)
      window.removeEventListener('keydown', onEsc, true)
      stop.current = null
      setDrag(null)
      if (keep) move(from, to)
    }
    const onUp = () => end(true)
    const onCancel = () => end(false)
    const onEsc = (k: globalThis.KeyboardEvent) => {
      if (k.key !== 'Escape') return
      k.preventDefault()
      k.stopPropagation()
      end(false)
    }
    stop.current = onCancel
    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', onUp)
    window.addEventListener('pointercancel', onCancel)
    window.addEventListener('keydown', onEsc, true)
    frame = requestAnimationFrame(tick)
    place()
  }
  const shift = (n: number): CSSProperties | undefined => {
    if (!drag) return undefined
    if (n === drag.from) return { transform: `translateY(${drag.dy}px)` }
    if (n > drag.from && n <= drag.to) return { transform: `translateY(${-drag.h}px)` }
    if (n < drag.from && n >= drag.to) return { transform: `translateY(${drag.h}px)` }
    return undefined
  }
  return (
    <details className="einst-fold">
      <summary className="pref-row">
        <span className="pref-text">
          <span className="pref-label">{t('pref.homeRows')}</span>
          <span className="field-hint">{t('einst.rowsHint', { on: order.filter((r) => !hidden.has(r)).length, n: order.length })}</span>
        </span>
        <Icon name="down" size={18} />
      </summary>
      <div className="einst-fold-head">
        <p className="field-hint">{t('einst.rowsHow')}</p>
        <button type="button" className="btn btn-glass btn-s" disabled={isDefault} onClick={() => setPrefs({ homeRows: [...HOME_ROWS], homeHidden: [] })}>
          <Icon name="refresh" size={15} />
          {t('pref.rowsReset')}
        </button>
      </div>
      <ol className={`home-rows${drag ? ' is-dragging' : ''}`} ref={list} aria-label={t('pref.homeRows')}>
        {order.map((r, n) => {
          const label = name(r)
          const off = hidden.has(r)
          return (
            <li key={r} className={`home-rows-item${off ? ' is-off' : ''}${drag?.from === n ? ' is-held' : ''}`} style={shift(n)}>
              <button
                type="button"
                className="home-rows-grip"
                aria-label={t('einst.rowDrag', { name: label })}
                onPointerDown={(e) => grab(n, e)}
                onKeyDown={(e) => {
                  if (e.key !== 'ArrowUp' && e.key !== 'ArrowDown') return
                  e.preventDefault()
                  moveBy(n, e.key === 'ArrowUp' ? -1 : 1, e.currentTarget)
                }}
              >
                <span aria-hidden="true" />
              </button>
              <span className="home-rows-name" onClick={() => flip(r)} aria-hidden="true">
                {label}
              </span>
              <span className="home-rows-move">
                <button type="button" className="home-rows-btn is-up" aria-label={t('pref.rowUp', { name: label })} aria-disabled={n === 0} onClick={(e) => moveBy(n, -1, e.currentTarget)}>
                  <Icon name="down" size={16} />
                </button>
                <button type="button" className="home-rows-btn" aria-label={t('pref.rowDown', { name: label })} aria-disabled={n === order.length - 1} onClick={(e) => moveBy(n, 1, e.currentTarget)}>
                  <Icon name="down" size={16} />
                </button>
              </span>
              <button type="button" role="switch" className="switch" aria-checked={!off} aria-label={label} onClick={() => flip(r)}>
                <span className="switch-knob" aria-hidden="true" />
              </button>
            </li>
          )
        })}
      </ol>
      <span className="sr-only" role="status">
        {said}
      </span>
    </details>
  )
}

/** The element that scrolls around `el`: a panel of the app, else the page. */
function scrollParent(el: HTMLElement): Element {
  for (let p = el.parentElement; p; p = p.parentElement) {
    if (/(auto|scroll)/.test(getComputedStyle(p).overflowY) && p.scrollHeight > p.clientHeight + 1) return p
  }
  return document.scrollingElement ?? document.documentElement
}

function useScanSettings() {
  const qc = useQueryClient()
  const q = useQuery({ queryKey: ['settings'], queryFn: api.settings, staleTime: Infinity, retry: false })
  const m = useMutation({
    mutationFn: api.settingsPut,
    onMutate: (next) => qc.setQueryData(['settings'], next),
    onError: () => void qc.invalidateQueries({ queryKey: ['settings'] }),
  })
  const set = (patch: Partial<ScanSettings>) => q.data && m.mutate({ ...q.data, ...patch })
  return { data: q.data, set, error: m.error, failed: q.isError }
}

function trackOptions(t: (k: Key) => string, base: 'off' | 'auto') {
  return [
    { id: base, label: t(base === 'off' ? 'pref.subOff' : 'pref.audioAuto') },
    { id: 'ui', label: t('pref.sameAsApp') },
    ...LANGUAGES.map((l) => ({ id: l.id as string, label: l.name })),
  ]
}

/** A key is never shown again once saved: only "set" or "not set". */
function KeyRow(p: { id: string; label: string; hint: string; set: boolean; busy: boolean; onSave: (value: string) => void }) {
  const { t } = useI18n()
  const [value, setValue] = useState('')
  return (
    <PrefRow expert label={p.label} hint={p.hint} htmlFor={p.id}>
      <span className={`pref-key-state${p.set ? ' is-set' : ''}`}>{p.set ? t('pref.keySet') : t('pref.keyNotSet')}</span>
      <input
        id={p.id}
        className="input pref-key-input"
        type="password"
        autoComplete="off"
        spellCheck={false}
        value={value}
        placeholder={t('pref.keyPlaceholder')}
        onChange={(e) => setValue(e.target.value)}
      />
      <button
        type="button"
        className="btn btn-glass btn-s"
        disabled={!value.trim() || p.busy}
        onClick={() => {
          p.onSave(value.trim())
          setValue('')
        }}
      >
        {t('pref.keySave')}
      </button>
      {p.set && (
        <button type="button" className="btn btn-glass btn-s" disabled={p.busy} onClick={() => p.onSave('')}>
          {t('pref.keyRemove')}
        </button>
      )}
    </PrefRow>
  )
}

const ENGINE_KEY: Record<string, Key> = { google: 'pref.engineGoogle', lmstudio: 'pref.engineLm', deepl: 'pref.engineDeepl' }

/** Subtitle translation and source keys: kept by the server. LM Studio runs only next to a PC's server. */
function SubtitleTranslation() {
  const { t } = useI18n()
  const qc = useQueryClient()
  const q = useQuery({ queryKey: ['subtitle-settings'], queryFn: api.subtitleSettings, staleTime: 60_000 })
  const save = useMutation({
    mutationFn: api.subtitleSettingsPut,
    onSuccess: (s) => qc.setQueryData(['subtitle-settings'], s),
  })
  const [lm, setLm] = useState<string | null>(null)
  const s = q.data
  if (!s) return null
  const engines = IS_ANDROID_APP ? ['google', 'deepl'] : ['google', 'lmstudio', 'deepl']
  return (
    <>
      <PrefRow expert label={t('einst.subEngine')} hint={t('pref.subEngineHint')} htmlFor="pref-sub-engine">
        <span className="select">
          <select
            id="pref-sub-engine"
            value={engines.includes(s.engine) ? s.engine : 'google'}
            disabled={save.isPending}
            onChange={(e) => save.mutate({ engine: e.target.value as SubtitleSettings['engine'] })}
          >
            {engines.map((e) => (
              <option key={e} value={e}>
                {t(ENGINE_KEY[e] ?? 'pref.engineGoogle')}
              </option>
            ))}
          </select>
          <Icon name="down" size={14} />
        </span>
      </PrefRow>
      {!IS_ANDROID_APP && (
        <PrefRow expert label={t('einst.lmUrl')} hint={t('einst.lmHint')} htmlFor="pref-lm-url">
          <input
            id="pref-lm-url"
            className="input pref-key-input"
            value={lm ?? s.lmstudio_url}
            placeholder="http://localhost:1234"
            spellCheck={false}
            onChange={(e) => setLm(e.target.value)}
            onBlur={() => {
              if (lm === null || lm.trim() === s.lmstudio_url) return setLm(null)
              save.mutate({ lmstudio_url: lm.trim() }, { onSettled: () => setLm(null) })
            }}
          />
        </PrefRow>
      )}
      <KeyRow id="pref-deepl-key" label={t('pref.deeplKey')} hint={t('einst.deeplHint')} set={s.deepl_key_set} busy={save.isPending} onSave={(v) => save.mutate({ deepl_key: v })} />
      <KeyRow id="pref-os-key" label={t('pref.osKey')} hint={t('einst.osHint')} set={s.opensubtitles_key_set} busy={save.isPending} onSave={(v) => save.mutate({ opensubtitles_key: v })} />
      {save.isError && <p className="pref-note">{save.error.message}</p>}
    </>
  )
}

function Player({ device }: { device: boolean }) {
  const { t } = useI18n()
  const prefs = usePrefs()
  const fine = useFinePointer()
  return (
    <Section id="wiedergabe">
      <Group title={t('einst.sound')}>
        <PrefRow label={t('pref.audioLang')} hint={t('einst.audioHint')} htmlFor="pref-audio">
          <Pick id="pref-audio" value={prefs.audioLang} options={trackOptions(t, 'auto')} onChange={(audioLang) => setPrefs({ audioLang })} />
        </PrefRow>
        <Toggle label={t('pref.rememberVolume')} hint={t('pref.rememberVolumeHint')} checked={prefs.rememberVolume} onChange={(rememberVolume) => setPrefs({ rememberVolume })} />
        <PrefRow expert label={t('pref.volume')} htmlFor="pref-volume">
          <span className="pref-range">
            <input
              id="pref-volume"
              type="range"
              min={0}
              max={100}
              step={5}
              value={Math.round(prefs.volume * 100)}
              style={{ '--p': `${Math.round(prefs.volume * 100)}%` } as CSSProperties}
              onChange={(e) => setPrefs({ volume: Number(e.target.value) / 100 })}
            />
            <output htmlFor="pref-volume">{Math.round(prefs.volume * 100)} %</output>
          </span>
        </PrefRow>
      </Group>
      <Group title={t('einst.subs')}>
        <PrefRow label={t('pref.subLang')} hint={t('einst.subHint')} htmlFor="pref-sub">
          <Pick id="pref-sub" value={prefs.subLang} options={trackOptions(t, 'off')} onChange={(subLang) => setPrefs({ subLang })} />
        </PrefRow>
        <PrefRow expert label={t('pref.subFallback')} hint={t('pref.subFallbackHint')} htmlFor="pref-sub-fallback">
          <Pick id="pref-sub-fallback" value={prefs.subFallback} options={trackOptions(t, 'off')} onChange={(subFallback) => setPrefs({ subFallback })} />
        </PrefRow>
        {!device && <SubtitleTranslation />}
      </Group>
      {!device && <LiveSubs />}
      <Group title={t('pref.grpNext')}>
        <Toggle label={t('pref.autoNext')} hint={t('pref.autoNextHint')} checked={prefs.autoNext} onChange={(autoNext) => setPrefs({ autoNext })} />
        <PrefRow expert label={t('pref.countdown')} htmlFor="pref-countdown">
          <Pick
            id="pref-countdown"
            value={String(prefs.autoNextSeconds)}
            disabled={!prefs.autoNext}
            options={COUNTDOWNS.map((n) => ({ id: String(n), label: t('pref.seconds', { n }) }))}
            onChange={(v) => setPrefs({ autoNextSeconds: Number(v) })}
          />
        </PrefRow>
        <Toggle label={t('pref.fullscreen')} hint={fine ? t('pref.fullscreenHint') : undefined} checked={prefs.autoFullscreen} onChange={(autoFullscreen) => setPrefs({ autoFullscreen })} />
      </Group>
      <PlayerPrefGroups />
      {!IS_ANDROID_APP && <IntroLearnGroup />}
    </Section>
  )
}

/** A drop-down in the look of the page. */
function Pick(p: { id: string; value: string; options: { id: string; label: string }[]; onChange: (id: string) => void; disabled?: boolean }) {
  return (
    <span className="select">
      <select id={p.id} value={p.value} disabled={p.disabled} onChange={(e) => p.onChange(e.target.value)}>
        {p.options.map((o) => (
          <option key={o.id} value={o.id}>
            {o.label}
          </option>
        ))}
      </select>
      <Icon name="down" size={14} />
    </span>
  )
}

const PREFETCH = [5, 10, 15, 20, 30, 60]

/** Where films come from: extensions, what the automatic choice prefers, the search itself. */
function Sources() {
  const { t } = useI18n()
  const prefs = usePrefs()
  const scan = useScanSettings()
  const caps = useQuery({ queryKey: ['caps'], queryFn: api.caps, staleTime: 60_000, retry: false })
  const max = caps.data?.parallel_max ?? 12
  const min = caps.data?.parallel_min ?? 2
  const s = scan.data
  const f = s?.filter
  const ahead = s?.prefetch_minutes ?? 10
  return (
    <Section id="quellen">
      <ExtensionsSettings />
      <Group title={t('einst.choice')}>
        {f ? (
          <>
            <PrefRow label={t('scan.minQuality')} hint={t('einst.minQualityHint')}>
              <Segmented<MinHeight>
                label={t('scan.minQuality')}
                value={f.min_height}
                options={([0, 480, 720, 1080, 2160] as MinHeight[]).map((h) => ({
                  id: h,
                  label: h === 0 ? t('scan.any') : h === 2160 ? t('scan.only4k') : t('scan.from', { h: `${h}p` }),
                }))}
                onChange={(min_height) => scan.set({ filter: { ...f, min_height } })}
              />
            </PrefRow>
            <PrefRow label={t('pref.sourceLang')} hint={t('einst.sourceLangHint')}>
              <Segmented<AudioLang>
                label={t('pref.sourceLang')}
                value={f.audio_lang}
                options={[
                  { id: 'any', label: t('scan.any') },
                  { id: 'de', label: t('lang.de') },
                  { id: 'en', label: t('lang.en') },
                ]}
                onChange={(audio_lang) => scan.set({ filter: { ...f, audio_lang } })}
              />
            </PrefRow>
            <PrefRow expert label={t('scan.tie')} hint={t('einst.tieHint')}>
              <Segmented<SortKey>
                label={t('scan.tie')}
                value={f.sort}
                options={[
                  { id: 'quality', label: t('scan.sortQuality') },
                  { id: 'bitrate', label: t('scan.sortBitrate') },
                  { id: 'speed', label: t('scan.sortSpeed') },
                ]}
                onChange={(sort) => scan.set({ filter: { ...f, sort } })}
              />
            </PrefRow>
          </>
        ) : (
          // the rows keep their place while the settings load, so nothing below jumps
          (
            [
              ['scan.minQuality', 'einst.minQualityHint'],
              ['pref.sourceLang', 'einst.sourceLangHint'],
            ] as const
          ).map(([l, h]) => (
            <PrefRow key={l} label={t(l)} hint={t(h)}>
              <span className="select">
                <select disabled aria-busy="true" aria-label={t(l)}>
                  <option>…</option>
                </select>
                <Icon name="down" size={14} />
              </span>
            </PrefRow>
          ))
        )}
        <NoAdsToggle />
        <PrefRow expert label={t('einst.prefetch')} hint={t(scan.failed ? 'pref.prefetchLocked' : 'pref.prefetchHint')} htmlFor="pref-prefetch">
          <Pick
            id="pref-prefetch"
            value={String(ahead)}
            disabled={!s}
            options={[...new Set([...PREFETCH, ahead])].sort((a, z) => a - z).map((n) => ({ id: String(n), label: t('pref.minutes', { n }) }))}
            onChange={(v) => scan.set({ prefetch_minutes: Number(v) })}
          />
        </PrefRow>
        {scan.error && <p className="field-error">{t('set.saveFailed')}</p>}
      </Group>
      <Group title={t('einst.search')}>
        {s && max > min && (
          <PrefRow expert label={t('einst.parallel')} hint={t('einst.parallelHint')} htmlFor="pref-parallel">
            <span className="pref-range">
              <input
                id="pref-parallel"
                type="range"
                min={min}
                max={max}
                step={1}
                value={s.parallel}
                style={{ '--p': `${((s.parallel - min) / (max - min)) * 100}%` } as CSSProperties}
                onChange={(e) => scan.set({ parallel: Number(e.target.value) })}
              />
              <output htmlFor="pref-parallel">{s.parallel}</output>
            </span>
          </PrefRow>
        )}
        <Toggle expert label={t('einst.hideFailed')} hint={t('einst.hideFailedHint')} checked={prefs.hideFailed} onChange={(hideFailed) => setPrefs({ hideFailed })} />
        <PrefRow expert label={t('einst.sourceTime')} hint={t('einst.sourceTimeHint')} htmlFor="pref-source-time">
          <Pick
            id="pref-source-time"
            value={String(s?.source_seconds ?? 16)}
            disabled={!s}
            options={[4, 6, 12, 16].map((n) => ({ id: String(n), label: t('pref.seconds', { n }) }))}
            onChange={(v) => scan.set({ source_seconds: Number(v) })}
          />
        </PrefRow>
        <Fold label={t('einst.web')} hint={t('einst.webHint')}>
          <ProviderList />
        </Fold>
      </Group>
    </Section>
  )
}

/** A row that opens what is long: a list or steps. */
function Fold({ label, hint, children }: { label: string; hint?: string; children: ReactNode }) {
  return (
    <details className="einst-fold">
      <summary className="pref-row">
        <span className="pref-text">
          <span className="pref-label">{label}</span>
          {hint && <span className="field-hint">{hint}</span>}
        </span>
        <Icon name="down" size={18} />
      </summary>
      <div className="einst-fold-body">{children}</div>
    </details>
  )
}

const whole = (v: string, lo: number, hi: number) => Math.max(lo, Math.min(hi, Math.round(Number(v) || lo)))

/** Folders, automatic downloads, the VPN and the rare limits. The form waits for "Save", the rest applies at once. */
function Downloads() {
  const { t } = useI18n()
  const qc = useQueryClient()
  const vpn = useTorrents().data?.vpn
  const saved = useQuery({ queryKey: ['torrent-settings'], queryFn: torrentApi.settings, retry: false })
  const [draft, setDraft] = useState<TorrentSettings | null>(null)
  const sources = useShown(true, t('einst.torrentSources'))
  const form = draft ?? saved.data
  const save = useMutation({
    mutationFn: torrentApi.settingsSave,
    onSuccess: (_v, next) => {
      qc.setQueryData(['torrent-settings'], next)
      setDraft(null)
      refreshTorrents(qc)
    },
  })
  const remove = useMutation({
    mutationFn: setupApi.vpnRemove,
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['setup'] })
      refreshTorrents(qc)
    },
  })
  const set = (patch: Partial<TorrentSettings>) => form && (save.reset(), setDraft({ ...form, ...patch }))
  const bar = !!draft || save.isError || save.isSuccess
  return (
    <Section id="downloads">
      {form && (
        <form
          className="einst-form"
          onSubmit={(e) => {
            e.preventDefault()
            if (draft) save.mutate(draft)
          }}
        >
          <Group title={t('einst.folders')}>
            <PrefRow label={t('set.moviesDir')} htmlFor="set-movies">
              <input id="set-movies" className="input einst-path" value={form.movies_dir} onChange={(e) => set({ movies_dir: e.target.value })} spellCheck={false} />
            </PrefRow>
            <PrefRow label={t('set.seriesDir')} htmlFor="set-series">
              <input id="set-series" className="input einst-path" value={form.series_dir} onChange={(e) => set({ series_dir: e.target.value })} spellCheck={false} />
            </PrefRow>
          </Group>
          <Group title={t('einst.speed')}>
            <PrefRow expert label={t('set.download')} hint={t('einst.downHint')} htmlFor="set-down">
              <span className="set-unit">
                <input id="set-down" className="input einst-num" type="number" min={0} max={1000000} value={form.download_kbps ?? 0} onChange={(e) => set({ download_kbps: whole(e.target.value, 0, 1000000) })} />
                <span>KB/s</span>
              </span>
            </PrefRow>
            <PrefRow expert label={t('set.upload')} hint={t('einst.upHint')} htmlFor="set-up">
              <span className="set-unit">
                <input id="set-up" className="input einst-num" type="number" min={1} max={1000} value={form.upload_kbps} onChange={(e) => set({ upload_kbps: whole(e.target.value, 1, 1000) })} />
                <span>KB/s</span>
              </span>
            </PrefRow>
            <QueueFields form={form} set={set} />
          </Group>
          {bar && (
            <div className="set-actions einst-save">
              {save.isError && (
                <p className="field-error" role="alert">
                  {save.error instanceof ApiError && save.error.code === 'folder_local' ? t('code.folder_local') : t('set.saveFailed')}
                </p>
              )}
              {save.isSuccess && !draft && (
                <p className="set-saved" role="status">
                  <Icon name="check" size={15} stroke={2.2} />
                  {t('set.saved')}
                </p>
              )}
              {draft && (
                <>
                  <button type="button" className="btn btn-glass btn-s" onClick={() => (setDraft(null), save.reset())}>
                    {t('set.reset')}
                  </button>
                  <button type="submit" className="btn btn-primary btn-s" disabled={save.isPending}>
                    {t('set.save')}
                  </button>
                </>
              )}
            </div>
          )}
        </form>
      )}
      <Group>
        <PrefRow label={t('einst.auto')} hint={t('einst.autoHint')}>
          <Link to="/downloads?tab=automatisch" className="btn btn-glass btn-s">
            {t('einst.autoOpen')}
          </Link>
        </PrefRow>
      </Group>
      <Group title={t('einst.vpn')}>
        <PrefRow label={t('einst.vpnFile')} hint={t(vpn?.direct_allowed ? 'einst.vpnFileHintDirect' : 'einst.vpnFileHint')}>
          <VpnBadge vpn={vpn} always />
        </PrefRow>
        <div className="einst-sub">
          <VpnImport has={!!vpn?.config_found} onChange={() => refreshTorrents(qc)} />
          {vpn?.config_found && (
            <Confirmed label={t('pref.vpnRemove')} ask={t('pref.vpnRemoveAsk')} yes={t('pref.vpnRemoveYes')} icon="trash" busy={remove.isPending} run={() => remove.mutate()} />
          )}
        </div>
        {!vpn?.config_found && (
          <Fold label={t('vpn.howTitle')}>
            <ProtonSteps />
          </Fold>
        )}
        <DirectSwitch />
      </Group>
      {sources && (
        <Group title={t('einst.torrentSources')}>
          <SourceList />
        </Group>
      )}
    </Section>
  )
}

/** Phone, tablet and PC: the PC lets devices in, a device shows its PC, the Android app also matches with a PC. */
function Devices({ device, name }: { device: boolean; name: string | null }) {
  return (
    <Section id="geraete">
      {device ? (
        <Group>
          <ThisDevice name={name} />
        </Group>
      ) : (
        !IS_ANDROID_APP && (
          <Group>
            <LanSettings />
          </Group>
        )
      )}
      {IS_ANDROID_APP && (
        <Group>
          <SyncSettings />
        </Group>
      )}
    </Section>
  )
}

/** The key for the film database: stored once, never shown again. */
function Tmdb() {
  const { t } = useI18n()
  const setup = useSetup()
  const [replace, setReplace] = useState(false)
  const has = setup.data?.tmdb === 'set'
  return (
    <>
      <PrefRow label={t('einst.tmdb')} hint={t('einst.tmdbHint')}>
        {has && !replace && (
          <>
            <span className="token-status is-ok">
              <Icon name="check" size={16} stroke={2.4} />
              {t('ob.tokenStored')}
            </span>
            <button type="button" className="btn btn-glass btn-s" onClick={() => setReplace(true)}>
              {t('ob.tokenReplace')}
            </button>
          </>
        )}
      </PrefRow>
      {(!has || replace) && setup.data && (
        <div className="einst-sub is-block">
          <TmdbGuide onSaved={() => setReplace(false)} />
        </div>
      )}
    </>
  )
}

/** Two-step button for actions that delete something. */
function Confirmed({ label, ask, yes, icon, run, busy }: { label: string; ask: string; yes: string; icon: IconName; run: () => void; busy?: boolean }) {
  const { t } = useI18n()
  const [open, setOpen] = useState(false)
  if (!open)
    return (
      <button type="button" className="btn btn-glass btn-s" onClick={() => setOpen(true)}>
        <Icon name={icon} size={15} />
        {label}
      </button>
    )
  return (
    <span className="pref-confirm-row" role="group" aria-label={ask}>
      <span className="pref-confirm">{ask}</span>
      <button
        type="button"
        className="btn btn-danger btn-s"
        disabled={busy}
        autoFocus
        onClick={() => {
          run()
          setOpen(false)
        }}
      >
        {yes}
      </button>
      <button type="button" className="btn btn-glass btn-s" onClick={() => setOpen(false)}>
        {t('common.cancel')}
      </button>
    </span>
  )
}

/** A list exported from Letterboxd, IMDb or Trakt: its titles go to "My list" or count as watched. */
function CsvImport() {
  const { t } = useI18n()
  const qc = useQueryClient()
  const file = useRef<HTMLInputElement>(null)
  const [target, setTarget] = useState<'watchlist' | 'watched'>('watchlist')
  const run = useMutation({
    mutationFn: async (f: File) => extra.importCsv(await readTextFile(f, 8 * 1024 * 1024), target),
    onSuccess: () => void qc.invalidateQueries(),
  })
  const r = run.data
  return (
    <>
      <PrefRow label={t('einst.csv')} hint={t('einst.csvHint')}>
        <Segmented
          label={t('einst.csv')}
          value={target}
          options={[
            { id: 'watchlist' as const, label: t('einst.csvList') },
            { id: 'watched' as const, label: t('einst.csvSeen') },
          ]}
          onChange={setTarget}
        />
        <button type="button" className="btn btn-glass btn-s" disabled={run.isPending} aria-busy={run.isPending} onClick={() => file.current?.click()}>
          <Icon name="folder" size={15} />
          {t('einst.csvPick')}
        </button>
        <input
          ref={file}
          type="file"
          accept={fileAccept('.csv,text/csv')}
          className="sr-only"
          tabIndex={-1}
          aria-hidden="true"
          onChange={(e) => {
            const f = e.target.files?.[0]
            e.target.value = ''
            if (f) run.mutate(f)
          }}
        />
      </PrefRow>
      {run.isPending && (
        <p className="field-hint einst-wait" role="status">
          <span className="bars" aria-hidden="true" />
          {t('einst.csvBusy')}
        </p>
      )}
      {run.isError && (
        <p className="field-error" role="alert">
          {t('einst.csvBad')}
        </p>
      )}
      {r && !run.isPending && (
        <div className="einst-sub is-block" role="status">
          <p className="set-saved">
            <Icon name="check" size={15} stroke={2.2} />
            {t('einst.csvDone', { added: r.added, known: r.known, missed: r.missed.length })}
          </p>
          {r.missed.length > 0 && (
            <details className="einst-missed">
              <summary>{t('einst.csvMissed')}</summary>
              <ul>
                {r.missed.map((m, n) => (
                  <li key={n}>{m}</li>
                ))}
              </ul>
            </details>
          )}
        </div>
      )}
    </>
  )
}

type Note = { at: 'history' | 'backup' | 'storage'; ok: boolean; k: Key; v?: Vars }

function NoteLine({ note, at }: { note: Note | null; at: Note['at'] }) {
  const { t } = useI18n()
  if (note?.at !== at) return null
  return (
    <p className={`${note.ok ? 'set-saved' : 'field-error'} pref-done`} role={note.ok ? 'status' : 'alert'}>
      {note.ok && <Icon name="check" size={15} stroke={2.2} />}
      <span className="pref-done-text">{t(note.k, note.v)}</span>
    </p>
  )
}

/** History, backup, storage and the film database: all kept by this device's own server. */
function OwnData() {
  const { t } = useI18n()
  const qc = useQueryClient()
  const navigate = useNavigate()
  const sizes = useQuery({ queryKey: ['maintenance'], queryFn: setupApi.maintenance })
  // kept as a key, not as text: an import that changes the app language shows its note in the new language
  const [note, setNote] = useState<Note | null>(null)
  const file = useRef<HTMLInputElement>(null)

  const say = (at: Note['at'], ok: boolean, k: Key, v?: Vars) => setNote({ at, ok, k, v })
  const clearHistory = useMutation({
    mutationFn: api.historyClear,
    onSuccess: () => {
      forgetSeen()
      void qc.invalidateQueries({ queryKey: ['history'] })
      say('history', true, 'pref.historyCleared')
    },
    onError: () => say('history', false, 'pref.failed'),
  })
  const clearCache = useMutation({
    mutationFn: setupApi.clearCache,
    onSuccess: () => {
      void sizes.refetch()
      say('storage', true, 'pref.cacheCleared')
    },
    onError: () => say('storage', false, 'pref.failed'),
  })
  const exportIt = useMutation({
    mutationFn: setupApi.exportFile,
    onSuccess: (r) => say('backup', true, 'pref.exported', { path: r.path }),
    onError: () => say('backup', false, 'pref.failed'),
  })
  const importIt = useMutation({
    mutationFn: async (f: File) => setupApi.importFile(await readTextFile(f, 2 * 1024 * 1024)),
    onSuccess: async (r) => {
      await loadPrefs()
      await qc.invalidateQueries()
      say('backup', true, 'pref.imported', { n: r.watchlist })
    },
    onError: () => say('backup', false, 'pref.importBad'),
  })
  const reset = useMutation({
    mutationFn: setupApi.reset,
    onSuccess: async () => {
      resetLocalPrefs()
      clearMarks()
      resetHentaiPrefs()
      lockScreen()
      setHentaisTab(false)
      setAniListLinked(false)
      setDiscreet(true)
      try {
        localStorage.removeItem('flimmer.volume')
      } catch {
        /* storage blocked */
      }
      qc.clear()
      navigate('/', { replace: true })
      await qc.invalidateQueries()
    },
    onError: () => say('storage', false, 'pref.failed'),
  })

  const histSet = useQuery({ queryKey: ['history', 'settings'], queryFn: api.historySettings, retry: false })
  const saveHist = useMutation({
    mutationFn: api.historySettingsSave,
    onMutate: (next) => qc.setQueryData(['history', 'settings'], next),
    onSettled: () => {
      void qc.invalidateQueries({ queryKey: ['history', 'settings'] })
      void qc.invalidateQueries({ queryKey: ['continue'] })
    },
    onError: () => say('history', false, 'pref.failed'),
  })
  const hist = histSet.data
  const cacheBytes = (sizes.data?.stream_cache_bytes ?? 0) + (sizes.data?.webview_bytes ?? 0)
  return (
    <>
      <Group title={t('pref.history')}>
        {hist && (
          <>
            <Toggle label={t('pref.historyPause')} hint={t('einst.historyPauseHint')} checked={hist.paused} onChange={(paused) => saveHist.mutate({ ...hist, paused })} />
            <PrefRow expert label={t('pref.continueAge')} hint={t('einst.continueHint')} htmlFor="pref-continue-age">
              <Pick
                id="pref-continue-age"
                value={String(hist.continue_days)}
                options={[0, 30, 90].map((n) => ({ id: String(n), label: n === 0 ? t('pref.never') : t('pref.afterDays', { n }) }))}
                onChange={(v) => saveHist.mutate({ ...hist, continue_days: Number(v) })}
              />
            </PrefRow>
          </>
        )}
        <PrefRow label={t('einst.historyClear')} hint={t('einst.historyClearHint')}>
          <Confirmed label={t('pref.historyClear')} ask={t('pref.historyAsk')} yes={t('pref.historyYes')} icon="trash" busy={clearHistory.isPending} run={() => clearHistory.mutate()} />
        </PrefRow>
        <NoteLine note={note} at="history" />
      </Group>
      <Group title={t('einst.backupGrp')}>
        <PrefRow label={t('einst.backup')} hint={t('einst.backupHint')}>
          <button type="button" className="btn btn-glass btn-s" disabled={exportIt.isPending} onClick={() => exportIt.mutate()}>
            <Icon name="download" size={15} />
            {t('pref.export')}
          </button>
          <button type="button" className="btn btn-glass btn-s" disabled={importIt.isPending} onClick={() => file.current?.click()}>
            <Icon name="folder" size={15} />
            {t('pref.import')}
          </button>
          <input
            ref={file}
            type="file"
            accept={fileAccept('.json,application/json')}
            className="sr-only"
            tabIndex={-1}
            aria-hidden="true"
            onChange={(e) => {
              const f = e.target.files?.[0]
              e.target.value = ''
              if (f) importIt.mutate(f)
            }}
          />
        </PrefRow>
        <NoteLine note={note} at="backup" />
        <CsvImport />
      </Group>
      <Group title={t('einst.storage')}>
        <PrefRow
          label={t('pref.cache')}
          hint={sizes.data ? t('einst.cacheHint', { stream: formatBytes(sizes.data.stream_cache_bytes), web: formatBytes(sizes.data.webview_bytes) }) : t('common.loading')}
        >
          <button type="button" className="btn btn-glass btn-s" disabled={clearCache.isPending || cacheBytes === 0} onClick={() => clearCache.mutate()}>
            {t('pref.cacheClear', { size: formatBytes(cacheBytes) })}
          </button>
        </PrefRow>
        <Tmdb />
        <PrefRow label={t('pref.reset')} hint={t('einst.resetHint')}>
          <Confirmed label={t('pref.resetBtn')} ask={t('pref.resetAsk')} yes={t('pref.resetYes')} icon="warn" busy={reset.isPending} run={() => reset.mutate()} />
        </PrefRow>
        <NoteLine note={note} at="storage" />
        {sizes.data && <p className="field-hint pref-path">{t('pref.dataDir', { path: sizes.data.data_dir })}</p>}
      </Group>
    </>
  )
}

const LICENSES: { name: string; license: string; page: Page }[] = [
  { name: 'FFmpeg (gyan.dev essentials build)', license: 'GPL-3.0', page: 'ffmpeg' },
  { name: 'uBlock Origin Lite', license: 'GPL-3.0', page: 'ubol' },
  { name: 'librqbit', license: 'Apache-2.0', page: 'librqbit' },
  { name: 'BoringTun', license: 'BSD-3-Clause', page: 'boringtun' },
  { name: 'hls.js', license: 'Apache-2.0', page: 'hlsjs' },
  { name: 'tork', license: 'MIT', page: 'tork' },
]

/** Everything about one's own data, then help and what the app is made of. */
function Data({ device }: { device: boolean }) {
  const { t } = useI18n()
  const navigate = useNavigate()
  const setup = useSetup()
  return (
    <Section id="daten">
      {!device && <OwnData />}
      <Group title={t('pref.about')}>
        <PrefRow label={t('einst.help')} hint={t('einst.helpHint')}>
          <Link to="/hilfe" className="btn btn-glass btn-s">
            {t('einst.helpOpen')}
          </Link>
          <button
            type="button"
            className="btn btn-glass btn-s"
            onClick={() => {
              navigate('/')
              window.setTimeout(startTour, 300)
            }}
          >
            {t('pref.tour')}
          </button>
          {!device && (
            <Link to="/einrichtung" className="btn btn-glass btn-s">
              {t('pref.setup')}
            </Link>
          )}
        </PrefRow>
        <PrefRow label={t('einst.version')} hint={t('pref.tmdbNotice')}>
          <span className="einst-version">Flimmer {setup.data?.version ?? '…'}</span>
        </PrefRow>
        <UpdateRows />
        <Fold label={t('pref.licenses')}>
          <ul className="pref-licenses">
            {LICENSES.map((l) => (
              <li key={l.name}>
                <span>
                  {l.name} <span className="pref-license">{l.license}</span>
                </span>
                {!device && <OpenPage page={l.page} label={t('pref.source')} quiet />}
              </li>
            ))}
            {!device && (
              <li>
                <span>TMDB</span>
                <OpenPage page="tmdb" label="themoviedb.org" quiet />
              </li>
            )}
          </ul>
          <p className="field-hint">{t('pref.noticesFile')}</p>
        </Fold>
      </Group>
    </Section>
  )
}

/** "Detect intros itself": fingerprints the first minutes of an episode's sound on this PC. */
function IntroLearnGroup() {
  const { t } = useI18n()
  const qc = useQueryClient()
  const q = useQuery({ queryKey: ['intro-settings'], queryFn: api.introSettings, staleTime: 60_000 })
  const set = useMutation({
    mutationFn: (enabled: boolean) => api.introSettingsPut({ enabled }),
    onSuccess: (s) => qc.setQueryData(['intro-settings'], s),
  })
  if (!q.data?.supported) return null
  return (
    <Group>
      <Toggle expert label={t('einst.introLearn')} hint={t('einst.introLearnHint')} checked={set.isPending ? set.variables : q.data.enabled} onChange={(v) => set.mutate(v)} />
    </Group>
  )
}
