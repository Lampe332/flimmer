import { useEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Link, NavLink, Navigate, useLocation, useNavigate, useParams, useSearchParams } from 'react-router'
import { PrefRow, Segmented, Toggle } from '../components/Controls'
import Icon, { type IconName } from '../components/Icon'
import { LanSettings, ThisDevice } from '../components/LanSettings'
import { SyncSettings } from '../components/SyncSettings'
import PlayerPrefGroups, { NoAdsToggle } from '../components/player/PlayerPrefGroups'
import ProviderList from '../components/ProviderList'
import ExtensionsSettings from '../components/ExtensionsSettings'
import { PageStage } from '../components/States'
import { OpenPage, ProtonSteps, TokenField, VpnImport } from '../components/SetupParts'
import { startTour } from '../components/Tour'
import { VpnBadge } from '../components/Torrents'
import { DirectSwitch, QueueFields, SourceList } from '../components/TorrentSettingsParts'
import { LANGUAGES, useI18n, type Dict, type Key, type Vars } from '../i18n'
import { ApiError, api, type AudioLang, type MediaType, type MinHeight, type Settings as ScanSettings, type SortKey, type SubtitleSettings } from '../lib/api'
import { ACCENTS, CARD_SIZES, COUNTDOWNS, HOME_ROWS, PREVIEW_MODES, START_PAGES, TEXT_SIZES, loadPrefs, resetLocalPrefs, setPrefs, usePrefs, type Accent, type HomeRow } from '../lib/prefs'
import { FINE_MQ, IS_ANDROID_APP, useFinePointer, useIsPhone } from '../lib/platform'
import { useSession } from '../lib/session'
import { fileAccept, readTextFile, setupApi, useSetup, type Page } from '../lib/setup'
import { useTitle } from '../lib/title'
import { formatBytes, refreshTorrents, torrentApi, useTorrents, type TorrentSettings } from '../lib/torrents'
import MobileSettings from './MobileSettings'

/**
 * One area of the settings, its own page at /einstellungen/<id>. Where it shows:
 * `pc`: wherever the server runs on this device (PC window, Android app), never on a device paired to a PC;
 * `desk`: like `pc`, but not in the Android app either (only the PC is the hub for other devices);
 * `device`: only on a device paired to a PC; `app`: only in the Android app (phone and tablet).
 */
export type SectionDef = { id: string; label: Key; icon: IconName; summary: Key; pc?: boolean; desk?: boolean; device?: boolean; app?: boolean }

const SECTIONS: SectionDef[] = [
  { id: 'allgemein', label: 'pref.general', icon: 'sliders', summary: 'm.sumGeneral' },
  { id: 'wiedergabe', label: 'pref.playback', icon: 'play', summary: 'm.sumPlayer' },
  { id: 'quellen', label: 'pref.sources', icon: 'layers', summary: 'm.sumSources' },
  { id: 'erweiterungen', label: 'pref.extensions', icon: 'layers', summary: 'm.sumExtensions', pc: true },
  { id: 'torrents', label: 'pref.torrents', icon: 'download', summary: 'm.sumTorrents', pc: true },
  { id: 'geraete', label: 'lan.title', icon: 'app', summary: 'pref.sumLan', pc: true, desk: true },
  { id: 'geraet', label: 'lan.thisDevice', icon: 'app', summary: 'pref.sumThisDevice', device: true },
  { id: 'sync', label: 'sync.title', icon: 'refresh', summary: 'sync.sum', app: true },
  { id: 'tmdb', label: 'pref.tmdb', icon: 'film', summary: 'm.sumTmdb', pc: true },
  { id: 'daten', label: 'pref.data', icon: 'folder', summary: 'm.sumData', pc: true },
  { id: 'info', label: 'pref.about', icon: 'info', summary: 'pref.sumAbout' },
]
/** older links: /einstellungen?s=player, /einstellungen#torrents */
const ALIAS: Record<string, string> = { player: 'wiedergabe' }

/** A second click (double-click) on a link to the page already open must not add a history entry. */
export const onceTo = (to: string) => (e: { preventDefault: () => void }) => {
  if (window.location.pathname === to) e.preventDefault()
}

/**
 * Every setting the search can find: its area, its label (the text of the row on the page) and its hint.
 * `w`: other words people search for, German and English ("autoplay" finds the next-episode switch).
 */
/** Rows that need a hovering mouse (or a PC's media keys): hidden on touch, also from the search. */
const MOUSE_ONLY = new Set<Key>(['pref.tilt', 'pref.preview', 'pref.wheel', 'pref.mediaKeys'])
/**
 * Rows the Android app leaves out, also from the search: the phone's server never learns intros (detect.rs SUPPORTED)
 * and cannot read the free space of its storage (torrent.rs free_space is None there, so the reserve never applies).
 */
const NOT_IN_APP = new Set<Key>(['pref.introLearn', 'set.minFree'])
/** Rows that only a finger uses (the touch player's gestures): hidden where a mouse is the main pointer, also from the search. */
const TOUCH_ONLY = new Set<Key>(['pref.swipe'])

const INDEX: { s: string; k: Key; h?: Key; w?: string }[] = [
  { s: 'allgemein', k: 'settings.language', h: 'settings.languageHint', w: 'sprache language ui' },
  { s: 'allgemein', k: 'pref.start', h: 'pref.startHint', w: 'startseite startup home' },
  { s: 'allgemein', k: 'pref.accent', w: 'farbe color colour theme akzent lampe' },
  { s: 'allgemein', k: 'pref.motion', h: 'pref.motionHint', w: 'animation animationen bewegung reduce motion' },
  { s: 'allgemein', k: 'pref.tilt', h: 'pref.tiltHint', w: 'neigung neigen kippen wackeln 3d maus tilt lean mouse hover' },
  { s: 'allgemein', k: 'pref.ambient', h: 'pref.ambientHint', w: 'stimmungslicht licht schein leuchten hintergrund mood light glow ambient background' },
  { s: 'allgemein', k: 'pref.cards', w: 'karten kartengröße poster cover größe groß klein kompakt card size large small compact' },
  { s: 'allgemein', k: 'pref.textSize', w: 'text schrift schriftgröße größe zoom skalierung lesbar tv 4k font size scale' },
  { s: 'allgemein', k: 'pref.preview', w: 'vorschau drüberfahren aufpoppen popup verzögerung hover preview delay' },
  { s: 'allgemein', k: 'pref.homeRows', h: 'pref.homeRowsHint', w: 'startseite reihen zeilen regale reihenfolge sortieren ausblenden verstecken anordnen home rows shelves order sort reorder hide layout' },
  { s: 'allgemein', k: 'pref.spoiler', h: 'pref.spoilerHint', w: 'spoiler spoilerschutz unscharf verschwommen verraten folgen beschreibung standbild blur spoilers hide episodes description thumbnail unwatched' },
  { s: 'allgemein', k: 'pref.tour' },
  { s: 'allgemein', k: 'pref.setup' },
  { s: 'wiedergabe', k: 'scan.minQuality', h: 'pref.minQualityHint', w: 'qualität quality auflösung resolution 1080p 4k hd' },
  { s: 'wiedergabe', k: 'pref.sourceLang', h: 'pref.sourceLangHint' },
  { s: 'wiedergabe', k: 'pref.autoNext', h: 'pref.autoNextHint', w: 'autoplay auto play automatisch abspielen binge next episode nächste folge' },
  { s: 'wiedergabe', k: 'pref.countdown', w: 'autoplay countdown timer sekunden seconds' },
  { s: 'wiedergabe', k: 'pref.subLang', h: 'pref.subLangHint', w: 'untertitel subtitles subs cc captions' },
  { s: 'wiedergabe', k: 'pref.subFallback', h: 'pref.subFallbackHint', w: 'ersatz ersatzsprache zweite sprache untertitel englisch fallback second language subtitles subs backup' },
  { s: 'wiedergabe', k: 'pref.subEngine', h: 'pref.subEngineHint', w: 'übersetzen übersetzung untertitel translate translation subtitles google deepl lm studio ki ai' },
  { s: 'wiedergabe', k: 'pref.deeplKey', h: 'pref.deeplKeyHint', w: 'deepl api key schlüssel übersetzen translate' },
  { s: 'wiedergabe', k: 'pref.osKey', h: 'pref.osKeyHint', w: 'opensubtitles open subtitles api key schlüssel untertitel subtitles' },
  { s: 'wiedergabe', k: 'pref.grpSubStyle', w: 'untertitel größe untertitelgröße untertitel-größe untertitelgrösse schriftgröße textgröße subtitlesize subtitle-size subtitles text size schrift hintergrund farbe gelb weiß kontur rand umriss lesbar subtitle size font background colour color yellow white outline edge readable cc' },
  { s: 'wiedergabe', k: 'pref.mediaKeys', h: 'pref.mediaKeysHint', w: 'medientasten tastatur play pause windows mediensteuerung overlay sperrbildschirm media keys keyboard media session controls lock screen' },
  { s: 'wiedergabe', k: 'pref.swipe', h: 'pref.swipeHint', w: 'wischen wischgesten helligkeit lautstärke touch handy tablet swipe gestures brightness volume phone' },
  { s: 'wiedergabe', k: 'pref.noAds', h: 'pref.noAdsHint', w: 'werbung werbefrei ohne werbung seiten quellen anbieter ads ad free no ads sites sources providers' },
  { s: 'wiedergabe', k: 'pref.audioLang', h: 'pref.audioLangHint', w: 'tonspur audio track dub synchro' },
  { s: 'wiedergabe', k: 'pref.rememberVolume', h: 'pref.rememberVolumeHint', w: 'lautstärke volume sound ton' },
  { s: 'wiedergabe', k: 'pref.volume', w: 'lautstärke volume sound ton' },
  { s: 'wiedergabe', k: 'pref.seekStep', h: 'pref.seekStepHint', w: 'sprungweite spulen vorspulen zurückspulen pfeiltasten doppeltipp seek step skip forward rewind arrow keys double tap jump 10 sekunden seconds' },
  { s: 'wiedergabe', k: 'pref.wheel', h: 'pref.wheelHint', w: 'mausrad scrollrad maus scrollen lautstärke spulen mouse wheel scroll volume seek' },
  { s: 'wiedergabe', k: 'pref.hideControls', h: 'pref.hideControlsHint', w: 'steuerleiste ausblenden verschwindet bedienleiste leiste zeit controls hide auto hide toolbar bar timeout' },
  { s: 'wiedergabe', k: 'pref.vivid', h: 'pref.vividHint', w: 'sättigung saettigung farben kräftiger kräftigere farben farbig bunter kontrast bild saturation increase saturation colours colors vivid stronger colours contrast picture' },
  { s: 'wiedergabe', k: 'pref.speed', h: 'pref.speedHint', w: 'tempo geschwindigkeit wiedergabegeschwindigkeit schneller langsamer speed playback rate faster slower 1.25x 1.5x' },
  { s: 'wiedergabe', k: 'pref.resumeBack', h: 'pref.resumeBackHint', w: 'fortsetzen weiterschauen zurückspringen zurückspulen resume continue rewind back start position' },
  { s: 'wiedergabe', k: 'pref.stillWatching', h: 'pref.stillWatchingHint', w: 'schaust du noch noch da binge einschlafen schlaf pause frage still watching are you there sleep' },
  { s: 'wiedergabe', k: 'pref.grpSkip', h: 'pref.skipHint', w: 'überspringen intro vorspann rückblick abspann skip intro recap credits opening ending button knopf' },
  { s: 'wiedergabe', k: 'pref.introLearn', h: 'pref.introLearnHint', w: 'intro abspann credits outro erkennen lernen selbst fingerabdruck ton learn detect intros fingerprint sound skip überspringen' },
  { s: 'wiedergabe', k: 'pref.fullscreen', h: 'pref.fullscreenHint', w: 'vollbild fullscreen full screen' },
  { s: 'wiedergabe', k: 'scan.prefetch', h: 'pref.prefetchHint' },
  { s: 'wiedergabe', k: 'scan.tie' },
  { s: 'quellen', k: 'pref.parallel', h: 'pref.parallelHint' },
  { s: 'quellen', k: 'pref.hideFailed', h: 'pref.hideFailedHint' },
  { s: 'quellen', k: 'pref.sourceTime', h: 'pref.sourceTimeHint', w: 'zeitlimit time limit timeout zeit sekunden seconds scan quelle source webseite website' },
  { s: 'quellen', k: 'web.title', h: 'web.hint' },
  { s: 'erweiterungen', k: 'ext.links', h: 'ext.linksHint', w: 'erweiterungen erweiterung extensions extension marketplace addons add-ons plugins quellen quelle sources provider anbieter installieren install github repo link' },
  { s: 'erweiterungen', k: 'ext.installedTitle', w: 'installiert installed löschen entfernen delete remove aktualisieren update updates an aus enable disable stream torrent' },
  { s: 'torrents', k: 'set.vpnFile', h: 'set.vpnFileHint' },
  { s: 'torrents', k: 'direct.allow', h: 'direct.allowHint' },
  { s: 'torrents', k: 'set.moviesDir' },
  { s: 'torrents', k: 'set.seriesDir' },
  { s: 'torrents', k: 'set.upload', h: 'set.uploadHint' },
  { s: 'torrents', k: 'set.download', h: 'set.downloadHint', w: 'download tempo speed geschwindigkeit bandbreite bandwidth drosseln throttle limit begrenzen' },
  { s: 'torrents', k: 'dl.maxActive', h: 'set.maxActiveHint' },
  { s: 'torrents', k: 'set.minFree', h: 'set.minFreeHint' },
  { s: 'torrents', k: 'src.title', h: 'src.hint' },
  { s: 'geraete', k: 'lan.enable', h: 'lan.enableHint' },
  { s: 'geraete', k: 'lan.address', h: 'lan.addressHint' },
  { s: 'geraete', k: 'lan.devices' },
  { s: 'geraete', k: 'lan.pairStart' },
  { s: 'sync', k: 'sync.title', h: 'sync.intro', w: 'sync abgleich abgleichen synchronisieren pc computer koppeln verbinden pair connect pin' },
  { s: 'tmdb', k: 'pref.tmdb', h: 'pref.tmdbIntro' },
  { s: 'daten', k: 'pref.history', h: 'pref.historyHint' },
  { s: 'daten', k: 'pref.historyPause', h: 'pref.historyPauseHint', w: 'verlauf history pausieren pause privat private gast guest inkognito incognito statistik statistics' },
  { s: 'daten', k: 'pref.continueAge', h: 'pref.continueAgeHint', w: 'weiterschauen continue watching alt old ausblenden hide tage days' },
  { s: 'daten', k: 'pref.cache' },
  { s: 'daten', k: 'pref.backup', h: 'pref.backupHint' },
  { s: 'daten', k: 'pref.reset', h: 'pref.resetHint' },
  { s: 'info', k: 'pref.licenses' },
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

function SectionBody({ id, device, phone, name }: { id: string; device: boolean; phone: boolean; name: string | null }) {
  switch (id) {
    case 'allgemein':
      return <General device={device} phone={phone} />
    case 'wiedergabe':
      return <Player device={device} />
    case 'quellen':
      return <Sources />
    case 'erweiterungen':
      return <ExtensionsSettings />
    case 'torrents':
      return <Torrents />
    case 'geraete':
      return (
        <Section id="geraete">
          <Group>
            <LanSettings />
          </Group>
        </Section>
      )
    case 'geraet':
      return (
        <Section id="geraet">
          <Group>
            <ThisDevice name={name} />
          </Group>
        </Section>
      )
    case 'sync':
      return (
        <Section id="sync">
          <Group>
            <SyncSettings />
          </Group>
        </Section>
      )
    case 'tmdb':
      return <Tmdb />
    case 'daten':
      return <Data />
    default:
      return <About device={device} />
  }
}

/** The search over all settings, in the app language, English and German (loaded on the first query). */
function useSettingsSearch(q: string, sections: SectionDef[]): Hit[] {
  const { t } = useI18n()
  const [extra, setExtra] = useState<Dict[] | null>(null)
  const want = q.trim() !== ''
  useEffect(() => {
    if (!want || extra) return
    let on = true
    void Promise.all(
      LANGUAGES.filter((l) => l.id === 'en' || l.id === 'de').map((l) => l.load() as Promise<Dict>),
    ).then((d) => on && setExtra(d))
    return () => {
      on = false
    }
  }, [want, extra])
  // the website names, so "provider" finds the group of website switches
  const sites = useQuery({ queryKey: ['providers'], queryFn: api.providers, enabled: want, retry: false, staleTime: 60_000 }).data
  return useMemo(() => {
    const words = norm(q).split(' ').filter(Boolean)
    if (!words.length) return []
    const names = (sites ?? []).map((p) => p.name).join(' ')
    const text = (k?: Key) => (k ? `${t(k)} ${(extra ?? []).map((d) => d[k] ?? '').join(' ')}${k === 'web.hint' ? ` ${names}` : ''}` : '')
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
    if (fine && TOUCH_ONLY.has(e.k)) continue
        const sec = sections.find((s) => s.id === e.s)
        if (sec && fits(`${text(e.k)} ${text(e.h)} ${e.w ?? ''} ${text(sec.label)}`)) hits.push({ sec, k: e.k, h: e.h })
      }
    }
    collect()
    if (!hits.length) {
      loose = true
      collect()
    }
    // the rows whose own label fits come first
    return hits.sort((a, z) => Number(!!z.k && fits(text(z.k))) - Number(!!a.k && fits(text(a.k)))).slice(0, 24)
  }, [q, sections, t, extra, sites])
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

/** After a search hit: the row with that label is scrolled into view, its control takes the focus and the row glows once. */
function useFindOnArrival(sec: string | undefined) {
  const location = useLocation()
  const { t } = useI18n()
  const reduce = usePrefs().reduceMotion
  const find = (location.state as { find?: Key } | null)?.find
  useEffect(() => {
    if (!sec || !find) return
    const text = norm(t(find))
    let tries = 0
    let timer = 0
    let clear = 0
    let row: HTMLElement | null = null
    const look = () => {
      const root = document.getElementById(`sec-${sec}`)
      const all = root ? [...root.querySelectorAll<HTMLElement>(FINDABLE)] : []
      const el = all.find((e) => norm(e.textContent ?? '') === text) ?? all.find((e) => norm(e.textContent ?? '').startsWith(text))
      // rows that wait for the server (sources, folders) come a moment later
      if (!el) {
        if (++tries < 25) timer = window.setTimeout(look, 120)
        return
      }
      const fold = el.closest('details')
      if (fold && !fold.open) fold.open = true
      row = el.matches('button, a') ? el : (el.closest<HTMLElement>('.pref-row, .field') ?? el.closest<HTMLElement>('.pref-group') ?? el)
      const still = reduce || window.matchMedia('(prefers-reduced-motion: reduce)').matches
      row.scrollIntoView({ block: 'center', behavior: still ? 'auto' : 'smooth' })
      const ctl = row.matches('button, a, input, select')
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
  const sections = useMemo(() => SECTIONS.filter((s) => (device ? !s.pc : !s.device) && (!s.app || IS_ANDROID_APP) && !(s.desk && IS_ANDROID_APP)), [device])
  const legacy = bereich ? null : params.get('s') || location.hash.slice(1) || null
  const wanted = bereich ?? legacy
  const sec = wanted ? (sections.find((s) => s.id === (ALIAS[wanted] ?? wanted)) ?? null) : null
  const [q, setQ] = useState('')
  const hits = useSettingsSearch(q, sections)
  useFindOnArrival(sec?.id)
  useTitle(sec ? t(sec.label) : t('settings.title'))

  // a search ends when the page changes (rail, Back)
  useEffect(() => setQ(''), [location.key])

  if (legacy && sec) return <Navigate to={`/einstellungen/${sec.id}`} replace />
  // a session still loading knows no device sections yet; an unknown area falls back to the overview
  if (bereich && !sec && session) return <Navigate to="/einstellungen" replace />

  const searching = q.trim() !== ''
  const field = <SearchField q={q} setQ={setQ} first={hits[0]} />
  const results = searching ? <Results q={q} hits={hits} done={() => setQ('')} /> : null
  const body = sec ? <SectionBody key={sec.id} id={sec.id} device={device} phone={phone} name={deviceName} /> : null

  if (phone) return <MobileSettings sections={sections} open={sec} search={field} results={results} body={body} />
  return (
    <div className="home browse pg prefs">
      <PageStage
        icon={sec?.icon ?? 'gear'}
        kicker={sec ? t('settings.title') : 'Flimmer'}
        title={sec ? t(sec.label) : t('settings.title')}
        sub={sec ? t(sec.summary) : t('pref.subNote')}
        className={`prefs-stage${sec ? ' is-sec' : ''}`}
      />
      <div className="pg-body prefs-layout">
        <aside className="prefs-rail">
          {field}
          <nav className="prefs-nav" aria-label={t('pref.sections')}>
            <NavLink to="/einstellungen" end className="prefs-nav-link">
              <Icon name="gear" size={16} />
              {t('pref.overview')}
            </NavLink>
            {sections.map((s) => (
              <NavLink key={s.id} to={`/einstellungen/${s.id}`} className="prefs-nav-link" ref={centerActive} onClick={onceTo(`/einstellungen/${s.id}`)}>
                <Icon name={s.icon} size={16} />
                {t(s.label)}
              </NavLink>
            ))}
            <Link to="/hilfe" className="prefs-nav-link prefs-nav-help">
              <Icon name="help" size={16} />
              {t('help.title')}
            </Link>
          </nav>
        </aside>
        <div className="prefs-main">{results ?? body ?? <Overview sections={sections} device={device} />}</div>
      </div>
    </div>
  )
}

/** /einstellungen on a PC or tablet: every area as a tile with what it holds, and the way into tour, setup and help. */
function Overview({ sections, device }: { sections: SectionDef[]; device: boolean }) {
  const { t } = useI18n()
  return (
    <div className="prefs-sec">
      <ul className="prefs-tiles" aria-label={t('pref.sections')}>
        {sections.map((s) => (
          <li key={s.id}>
            <Link to={`/einstellungen/${s.id}`} className="prefs-tile" onClick={onceTo(`/einstellungen/${s.id}`)}>
              <span className="prefs-tile-ico">
                <Icon name={s.icon} size={20} />
              </span>
              <span className="prefs-tile-text">
                <span className="prefs-tile-title">{t(s.label)}</span>
                <span className="prefs-tile-sub">{t(s.summary)}</span>
              </span>
              <Icon name="right" size={18} />
            </Link>
          </li>
        ))}
      </ul>
      <Group title={t('pref.grpIntro')}>
        <StartActions device={device} />
      </Group>
    </div>
  )
}

/** Tour, setup and help: on the overview and under "General". */
function StartActions({ device }: { device: boolean }) {
  const { t } = useI18n()
  const navigate = useNavigate()
  return (
    <div className="pref-actions">
      <button
        type="button"
        className="btn btn-glass btn-s"
        onClick={() => {
          navigate('/')
          window.setTimeout(startTour, 300)
        }}
      >
        <Icon name="play" size={15} />
        {t('pref.tour')}
      </button>
      {!device && (
        <Link to="/einrichtung" className="btn btn-glass btn-s">
          <Icon name="refresh" size={15} />
          {t('pref.setup')}
        </Link>
      )}
      <Link to="/hilfe" className="btn btn-glass btn-s">
        <Icon name="info" size={15} />
        {t('help.title')}
      </Link>
    </div>
  )
}

/** `phone`: the phone list has its own language row, so the group leaves it out. */
function General({ device, phone = false }: { device: boolean; phone?: boolean }) {
  const { t, lang, setLang } = useI18n()
  const prefs = usePrefs()
  const fine = useFinePointer()
  return (
    <Section id="allgemein">
      <Group title={t('pref.grpStart')}>
        {!phone && (
          <PrefRow label={t('settings.language')} hint={t('settings.languageHint')} htmlFor="pref-lang">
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
        )}
        <PrefRow label={t('pref.start')} hint={t('pref.startHint')}>
          <Segmented
            label={t('pref.start')}
            value={prefs.start}
            options={START_PAGES.map((p) => ({ id: p.id, label: t(`pref.start_${p.id}` as Key) }))}
            onChange={(start) => setPrefs({ start })}
          />
        </PrefRow>
      </Group>
      <Group title={t('pref.grpLook')}>
        <PrefRow label={t('pref.accent')}>
          <Segmented
            label={t('pref.accent')}
            value={prefs.accent}
            options={ACCENTS.map((a) => ({ id: a, label: t(`pref.accent_${a}` as Key), swatch: ACCENT_SWATCH[a] }))}
            onChange={(accent) => setPrefs({ accent })}
          />
        </PrefRow>
        <Toggle label={t('pref.motion')} hint={t('pref.motionHint')} checked={prefs.reduceMotion} onChange={(reduceMotion) => setPrefs({ reduceMotion })} />
        {fine && <Toggle label={t('pref.tilt')} hint={t('pref.tiltHint')} checked={prefs.tilt} onChange={(tilt) => setPrefs({ tilt })} />}
        <Toggle label={t('pref.ambient')} hint={t('pref.ambientHint')} checked={prefs.ambient} onChange={(ambient) => setPrefs({ ambient })} />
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
        {fine && (
          <PrefRow label={t('pref.preview')}>
            <Segmented
              label={t('pref.preview')}
              value={prefs.preview}
              options={PREVIEW_MODES.map((m) => ({ id: m, label: t(`pref.preview_${m}` as Key) }))}
              onChange={(preview) => setPrefs({ preview })}
            />
          </PrefRow>
        )}
      </Group>
      <HomeRows />
      <Group title={t('pref.grpEpisodes')}>
        <Toggle label={t('pref.spoiler')} hint={t('pref.spoilerHint')} checked={prefs.spoiler} onChange={(spoiler) => setPrefs({ spoiler })} />
      </Group>
      <Group title={t('pref.grpIntro')}>
        <StartActions device={device} />
      </Group>
    </Section>
  )
}

const GENRE_ROWS: Partial<Record<HomeRow, [MediaType, number]>> = { sciFi: ['movie', 878], animation: ['movie', 16], crime: ['tv', 80], comedy: ['movie', 35] }
const ROW_KEYS: Partial<Record<HomeRow, Key>> = {
  continue: 'home.continue', newEpisodes: 'home.newEpisodes', forYou: 'home.forYou', likedUnwatched: 'home.likedUnwatched', topMoviesToday: 'home.topMoviesToday',
  topTvToday: 'home.topTvToday', popularMovies: 'home.popularMovies', inCinemas: 'home.inCinemas', popularTv: 'home.popularTv',
  genres: 'pref.rowGenres', because: 'pref.rowBecause', topMovies: 'home.topMovies', onAir: 'home.onAir', topTv: 'home.topTv',
}

/** Home rows: each on or off, moved one place at a time with the arrows (mouse, keyboard and touch alike). */
function HomeRows() {
  const { t } = useI18n()
  const prefs = usePrefs()
  const movieGenres = useQuery({ queryKey: ['genres', 'movie'], queryFn: () => api.genres('movie'), staleTime: Infinity })
  const tvGenres = useQuery({ queryKey: ['genres', 'tv'], queryFn: () => api.genres('tv'), staleTime: Infinity })
  const order = prefs.homeRows
  const hidden = new Set(prefs.homeHidden)
  const isDefault = hidden.size === 0 && order.every((r, n) => r === HOME_ROWS[n])
  const name = (r: HomeRow) => {
    if (r === 'spotA' || r === 'spotB') return t('pref.rowSpot', { n: r === 'spotA' ? 1 : 2 })
    const g = GENRE_ROWS[r]
    if (g) {
      const list = (g[0] === 'movie' ? movieGenres : tvGenres).data
      const kind = t(g[0] === 'movie' ? 'nav.movies' : 'nav.tv')
      const gname = list?.find((x) => x.id === g[1])?.name
      return gname ? `${kind}: ${gname}` : kind
    }
    return t(ROW_KEYS[r] ?? 'pref.homeRows')
  }
  const move = (n: number, by: -1 | 1) => {
    const to = n + by
    if (to < 0 || to >= order.length) return
    const next = [...order]
    next.splice(to, 0, ...next.splice(n, 1))
    setPrefs({ homeRows: next })
  }
  const flip = (r: HomeRow) =>
    setPrefs({ homeHidden: hidden.has(r) ? prefs.homeHidden.filter((x) => x !== r) : [...prefs.homeHidden, r] })
  return (
    <Group title={t('pref.grpHome')}>
      <div className="pref-row">
        <div className="pref-text">
          <span className="pref-label">{t('taste.adjust')}</span>
          <span className="field-hint">{t('taste.note')}</span>
        </div>
        <Link to="/geschmack" className="btn btn-glass btn-s">
          {t('taste.open')}
        </Link>
      </div>
      <div className="pref-row">
        <div className="pref-text">
          <span className="pref-label">{t('pref.homeRows')}</span>
          <span className="field-hint">{t('pref.homeRowsHint')}</span>
        </div>
        <button type="button" className="btn" disabled={isDefault} onClick={() => setPrefs({ homeRows: [...HOME_ROWS], homeHidden: [] })}>
          <Icon name="refresh" size={16} />
          {t('pref.rowsReset')}
        </button>
      </div>
      <ol className="home-rows" aria-label={t('pref.homeRows')}>
        {order.map((r, n) => {
          const label = name(r)
          const off = hidden.has(r)
          return (
            <li key={r} className={`home-rows-item${off ? ' is-off' : ''}`}>
              <button type="button" role="switch" className="switch" aria-checked={!off} aria-label={label} onClick={() => flip(r)}>
                <span className="switch-knob" aria-hidden="true" />
              </button>
              <span className="home-rows-name" onClick={() => flip(r)} aria-hidden="true">
                {label}
              </span>
              <span className="home-rows-move">
                <button type="button" className="home-rows-btn is-up" aria-label={t('pref.rowUp', { name: label })} aria-disabled={n === 0} onClick={() => move(n, -1)}>
                  <Icon name="down" size={16} />
                </button>
                <button type="button" className="home-rows-btn" aria-label={t('pref.rowDown', { name: label })} aria-disabled={n === order.length - 1} onClick={() => move(n, 1)}>
                  <Icon name="down" size={16} />
                </button>
              </span>
            </li>
          )
        })}
      </ol>
    </Group>
  )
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
    <PrefRow label={p.label} hint={p.hint} htmlFor={p.id}>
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
      <PrefRow label={t('pref.subEngine')} hint={t('pref.subEngineHint')} htmlFor="pref-sub-engine">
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
        <PrefRow label={t('pref.lmUrl')} hint={t('pref.lmUrlHint')} htmlFor="pref-lm-url">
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
      <KeyRow id="pref-deepl-key" label={t('pref.deeplKey')} hint={t('pref.deeplKeyHint')} set={s.deepl_key_set} busy={save.isPending} onSave={(v) => save.mutate({ deepl_key: v })} />
      <KeyRow id="pref-os-key" label={t('pref.osKey')} hint={t('pref.osKeyHint')} set={s.opensubtitles_key_set} busy={save.isPending} onSave={(v) => save.mutate({ opensubtitles_key: v })} />
      {save.isError && <p className="pref-note">{save.error.message}</p>}
    </>
  )
}

function Player({ device }: { device: boolean }) {
  const { t } = useI18n()
  const prefs = usePrefs()
  const fine = useFinePointer()
  const scan = useScanSettings()
  const minutes = [5, 10, 15, 20, 30, 60]
  return (
    <Section id="wiedergabe">
      {/* the group keeps its place while the scan settings load, so nothing below it jumps */}
      <Group title={t('pref.grpAuto')}>
        {scan.data ? (
          <SourceRows scan={scan} />
        ) : (
          (
            [
              ['scan.minQuality', 'pref.minQualityHint'],
              ['pref.sourceLang', 'pref.sourceLangHint'],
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
      </Group>
      <Group title={t('pref.grpNext')}>
      <Toggle label={t('pref.autoNext')} hint={t('pref.autoNextHint')} checked={prefs.autoNext} onChange={(autoNext) => setPrefs({ autoNext })} />
      <PrefRow label={t('pref.countdown')} htmlFor="pref-countdown">
        <span className="select">
          <select
            id="pref-countdown"
            value={prefs.autoNextSeconds}
            disabled={!prefs.autoNext}
            onChange={(e) => setPrefs({ autoNextSeconds: Number(e.target.value) })}
          >
            {COUNTDOWNS.map((n) => (
              <option key={n} value={n}>
                {t('pref.seconds', { n })}
              </option>
            ))}
          </select>
          <Icon name="down" size={14} />
        </span>
      </PrefRow>
      </Group>
      <Group title={t('pref.grpTracks')}>
      <PrefRow label={t('pref.subLang')} hint={t('pref.subLangHint')} htmlFor="pref-sub">
        <span className="select">
          <select id="pref-sub" value={prefs.subLang} onChange={(e) => setPrefs({ subLang: e.target.value })}>
            {trackOptions(t, 'off').map((o) => (
              <option key={o.id} value={o.id}>
                {o.label}
              </option>
            ))}
          </select>
          <Icon name="down" size={14} />
        </span>
      </PrefRow>
      <PrefRow label={t('pref.subFallback')} hint={t('pref.subFallbackHint')} htmlFor="pref-sub-fallback">
        <span className="select">
          <select id="pref-sub-fallback" value={prefs.subFallback} onChange={(e) => setPrefs({ subFallback: e.target.value })}>
            {trackOptions(t, 'off').map((o) => (
              <option key={o.id} value={o.id}>
                {o.label}
              </option>
            ))}
          </select>
          <Icon name="down" size={14} />
        </span>
      </PrefRow>
      <PrefRow label={t('pref.audioLang')} hint={t('pref.audioLangHint')} htmlFor="pref-audio">
        <span className="select">
          <select id="pref-audio" value={prefs.audioLang} onChange={(e) => setPrefs({ audioLang: e.target.value })}>
            {trackOptions(t, 'auto').map((o) => (
              <option key={o.id} value={o.id}>
                {o.label}
              </option>
            ))}
          </select>
          <Icon name="down" size={14} />
        </span>
      </PrefRow>
      {!device && <SubtitleTranslation />}
      </Group>
      <Group title={t('pref.grpSound')}>
      <Toggle
        label={t('pref.rememberVolume')}
        hint={t('pref.rememberVolumeHint')}
        checked={prefs.rememberVolume}
        onChange={(rememberVolume) => setPrefs({ rememberVolume })}
      />
      <PrefRow label={t('pref.volume')} htmlFor="pref-volume">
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
      <Toggle
        label={t('pref.fullscreen')}
        hint={fine ? t('pref.fullscreenHint') : undefined}
        checked={prefs.autoFullscreen}
        onChange={(autoFullscreen) => setPrefs({ autoFullscreen })}
      />
      </Group>
      <PlayerPrefGroups />
      {!IS_ANDROID_APP && <IntroLearnGroup />}
      <Group>
        <Advanced scan={scan} minutes={minutes} />
      </Group>
    </Section>
  )
}

type ScanPrefs = ReturnType<typeof useScanSettings>

/** Which sources the automatic choice prefers: minimum quality and audio language. */
function SourceRows({ scan }: { scan: ScanPrefs }) {
  const { t } = useI18n()
  const f = scan.data?.filter
  if (!f) return null
  return (
    <>
      <PrefRow label={t('scan.minQuality')} hint={t('pref.minQualityHint')}>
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
      <PrefRow label={t('pref.sourceLang')} hint={t('pref.sourceLangHint')}>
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
    </>
  )
}

/** Whether "Erweitert" is open. Outside the component: the page mounts anew when the window crosses the phone width. */
let advancedOpen = false

/** "Erweitert", closed by default: preloading and the order among equal sources. */
function Advanced({ scan, minutes }: { scan: ScanPrefs; minutes: readonly number[] }) {
  const { t } = useI18n()
  const f = scan.data?.filter
  const [open, setOpen] = useState(advancedOpen)
  return (
    <details
      className="pref-adv"
      open={open}
      onToggle={(e) => {
        advancedOpen = e.currentTarget.open
        setOpen(advancedOpen)
      }}
    >
      <summary>
        {t('pref.advanced')}
        <Icon name="down" size={14} />
      </summary>
      <p className="field-hint">{t('pref.advancedHint')}</p>
      <PrefRow label={t('scan.prefetch')} hint={t(scan.failed ? 'pref.prefetchLocked' : 'pref.prefetchHint')} htmlFor="pref-prefetch">
        <span className="select">
          <select
            id="pref-prefetch"
            value={scan.data?.prefetch_minutes ?? 10}
            disabled={!scan.data}
            onChange={(e) => scan.set({ prefetch_minutes: Number(e.target.value) })}
          >
            {[...new Set([...minutes, scan.data?.prefetch_minutes ?? 10])]
              .sort((a, z) => a - z)
              .map((n) => (
                <option key={n} value={n}>
                  {t('pref.minutes', { n })}
                </option>
              ))}
          </select>
          <Icon name="down" size={14} />
        </span>
      </PrefRow>
      {f && (
        <PrefRow label={t('scan.tie')}>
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
      )}
      <NoAdsToggle />
    </details>
  )
}

function Sources() {
  const { t } = useI18n()
  const prefs = usePrefs()
  const scan = useScanSettings()
  const caps = useQuery({ queryKey: ['caps'], queryFn: api.caps, staleTime: 60_000, retry: false })
  const parallelMax = caps.data?.parallel_max ?? 12
  const parallelMin = caps.data?.parallel_min ?? 2
  const f = scan.data?.filter
  return (
    <Section id="quellen">
      <Group>
      <p className="field-hint">{t('pref.sourcesIntro')}</p>
      {f && scan.data && (
        <>
          {parallelMax > parallelMin && <PrefRow label={t('pref.parallel')} hint={t('pref.parallelHint')} htmlFor="pref-parallel">
            <span className="pref-range">
              <input
                id="pref-parallel"
                type="range"
                min={parallelMin}
                max={parallelMax}
                step={1}
                value={scan.data.parallel}
                style={{ '--p': `${((scan.data.parallel - parallelMin) / (parallelMax - parallelMin)) * 100}%` } as CSSProperties}
                onChange={(e) => scan.set({ parallel: Number(e.target.value) })}
              />
              <output htmlFor="pref-parallel">{scan.data.parallel}</output>
            </span>
          </PrefRow>}
        </>
      )}
      <Toggle label={t('pref.hideFailed')} hint={t('pref.hideFailedHint')} checked={prefs.hideFailed} onChange={(hideFailed) => setPrefs({ hideFailed })} />
      <PrefRow label={t('pref.sourceTime')} hint={t('pref.sourceTimeHint')} htmlFor="pref-source-time">
        <span className="select">
          <select
            id="pref-source-time"
            value={scan.data?.source_seconds ?? 16}
            disabled={!scan.data}
            onChange={(e) => scan.set({ source_seconds: Number(e.target.value) })}
          >
            {[4, 6, 12, 16].map((n) => (
              <option key={n} value={n}>
                {t('pref.seconds', { n })}
              </option>
            ))}
          </select>
          <Icon name="down" size={14} />
        </span>
      </PrefRow>
      {scan.error && <p className="field-error">{t('set.saveFailed')}</p>}
      </Group>
      <Group title={t('web.title')}>
        <ProviderList />
      </Group>
    </Section>
  )
}

function Torrents() {
  const { t } = useI18n()
  const qc = useQueryClient()
  const vpn = useTorrents().data?.vpn
  const saved = useQuery({ queryKey: ['torrent-settings'], queryFn: torrentApi.settings, retry: false })
  const [draft, setDraft] = useState<TorrentSettings | null>(null)
  const [confirm, setConfirm] = useState(false)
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
      setConfirm(false)
      void qc.invalidateQueries({ queryKey: ['setup'] })
      refreshTorrents(qc)
    },
  })
  const set = (patch: Partial<TorrentSettings>) => form && (save.reset(), setDraft({ ...form, ...patch }))

  return (
    <Section id="torrents">
      <Group title={t('pref.grpVpn')}>
      {!vpn?.direct_allowed && (
      <p className="pref-note">
        <Icon name="shield" size={16} />
        {t('pref.vpnOnly')}
      </p>
      )}
      <div className="pref-row">
        <div className="pref-text">
          <span className="pref-label">{t('set.vpnFile')}</span>
          <span className="field-hint">{t('set.vpnFileHint')}</span>
        </div>
        <VpnBadge vpn={vpn} always />
      </div>
      {!vpn?.config_found && <ProtonSteps />}
      <VpnImport has={!!vpn?.config_found} onChange={() => refreshTorrents(qc)} />
      <DirectSwitch />
      {vpn?.config_found && (
        <div className="pref-actions">
          {!confirm ? (
            <button type="button" className="btn btn-glass btn-s" onClick={() => setConfirm(true)}>
              <Icon name="trash" size={15} />
              {t('pref.vpnRemove')}
            </button>
          ) : (
            <>
              <span className="pref-confirm">{t('pref.vpnRemoveAsk')}</span>
              <button type="button" className="btn btn-danger btn-s" onClick={() => remove.mutate()} disabled={remove.isPending}>
                {t('pref.vpnRemoveYes')}
              </button>
              <button type="button" className="btn btn-glass btn-s" onClick={() => setConfirm(false)}>
                {t('common.cancel')}
              </button>
            </>
          )}
        </div>
      )}
      </Group>
      {form && (
        <Group title={t('pref.grpFolders')}>
        <form
          className="pref-form"
          onSubmit={(e) => {
            e.preventDefault()
            if (draft) save.mutate(draft)
          }}
        >
          <label className="field">
            <span className="field-label">{t('set.moviesDir')}</span>
            <input className="input" value={form.movies_dir} onChange={(e) => set({ movies_dir: e.target.value })} spellCheck={false} />
          </label>
          <label className="field">
            <span className="field-label">{t('set.seriesDir')}</span>
            <input className="input" value={form.series_dir} onChange={(e) => set({ series_dir: e.target.value })} spellCheck={false} />
          </label>
          <label className="field set-upload">
            <span className="field-label">{t('set.upload')}</span>
            <span className="set-unit">
              <input
                className="input"
                type="number"
                min={1}
                max={1000}
                value={form.upload_kbps}
                onChange={(e) => set({ upload_kbps: Math.max(1, Math.min(1000, Math.round(Number(e.target.value) || 1))) })}
              />
              <span>KB/s</span>
            </span>
            <span className="field-hint">{t('set.uploadHint')}</span>
          </label>
          <label className="field set-upload">
            <span className="field-label">{t('set.download')}</span>
            <span className="set-unit">
              <input
                className="input"
                type="number"
                min={0}
                max={1000000}
                value={form.download_kbps ?? 0}
                onChange={(e) => set({ download_kbps: Math.max(0, Math.min(1000000, Math.round(Number(e.target.value) || 0))) })}
              />
              <span>KB/s</span>
            </span>
            <span className="field-hint">{t('set.downloadHint')}</span>
          </label>
          <QueueFields form={form} set={set} />
          <div className="set-actions">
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
            <button type="button" className="btn btn-glass" disabled={!draft} onClick={() => (setDraft(null), save.reset())}>
              {t('set.reset')}
            </button>
            <button type="submit" className="btn btn-primary" disabled={!draft || save.isPending}>
              {t('set.save')}
            </button>
          </div>
        </form>
        </Group>
      )}
      <Group>
        <SourceList />
      </Group>
    </Section>
  )
}

function Tmdb() {
  const { t } = useI18n()
  const setup = useSetup()
  const [replace, setReplace] = useState(false)
  const has = setup.data?.tmdb === 'set'
  return (
    <Section id="tmdb">
      <Group>
      <p className="field-hint">{t('pref.tmdbIntro')}</p>
      {has && !replace ? (
        <div className="ob-saved">
          <span className="token-status is-ok">
            <Icon name="check" size={16} stroke={2.4} />
            {t('ob.tokenStored')}
          </span>
          <button type="button" className="link-btn" onClick={() => setReplace(true)}>
            {t('ob.tokenReplace')}
          </button>
        </div>
      ) : (
        <>
          <TokenField onSaved={() => setReplace(false)} />
          <OpenPage page="tmdb_api" label={t('ob.tmdbApiPage')} quiet />
        </>
      )}
      </Group>
    </Section>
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

function Data() {
  const { t } = useI18n()
  const qc = useQueryClient()
  const navigate = useNavigate()
  const sizes = useQuery({ queryKey: ['maintenance'], queryFn: setupApi.maintenance })
  // kept as a key, not as text: an import that changes the app language shows its note in the new language
  const [note, setNote] = useState<{ ok: boolean; k: Key; v?: Vars } | null>(null)
  const file = useRef<HTMLInputElement>(null)

  const say = (ok: boolean, k: Key, v?: Vars) => setNote({ ok, k, v })
  const clearHistory = useMutation({
    mutationFn: api.historyClear,
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['history'] })
      say(true, 'pref.historyCleared')
    },
    onError: () => say(false, 'pref.failed'),
  })
  const clearCache = useMutation({
    mutationFn: setupApi.clearCache,
    onSuccess: () => {
      void sizes.refetch()
      say(true, 'pref.cacheCleared')
    },
    onError: () => say(false, 'pref.failed'),
  })
  const exportIt = useMutation({
    mutationFn: setupApi.exportFile,
    onSuccess: (r) => say(true, 'pref.exported', { path: r.path }),
    onError: () => say(false, 'pref.failed'),
  })
  const importIt = useMutation({
    mutationFn: async (f: File) => setupApi.importFile(await readTextFile(f, 2 * 1024 * 1024)),
    onSuccess: async (r) => {
      await loadPrefs()
      await qc.invalidateQueries()
      say(true, 'pref.imported', { n: r.watchlist })
    },
    onError: () => say(false, 'pref.importBad'),
  })
  const reset = useMutation({
    mutationFn: setupApi.reset,
    onSuccess: async () => {
      resetLocalPrefs()
      try {
        localStorage.removeItem('flimmer.volume')
      } catch {
        /* storage blocked */
      }
      qc.clear()
      navigate('/', { replace: true })
      await qc.invalidateQueries()
    },
    onError: () => say(false, 'pref.failed'),
  })

  const histSet = useQuery({ queryKey: ['history-settings'], queryFn: api.historySettings, retry: false })
  const saveHist = useMutation({
    mutationFn: api.historySettingsSave,
    onMutate: (next) => qc.setQueryData(['history-settings'], next),
    onSettled: () => {
      void qc.invalidateQueries({ queryKey: ['history-settings'] })
      void qc.invalidateQueries({ queryKey: ['continue'] })
    },
    onError: () => say(false, 'pref.failed'),
  })
  const hist = histSet.data
  const cacheBytes = (sizes.data?.stream_cache_bytes ?? 0) + (sizes.data?.webview_bytes ?? 0)
  return (
    <Section id="daten">
      {hist && (
        <Group title={t('pref.history')}>
          <Toggle
            label={t('pref.historyPause')}
            hint={t('pref.historyPauseHint')}
            checked={hist.paused}
            onChange={(paused) => saveHist.mutate({ ...hist, paused })}
          />
          <PrefRow label={t('pref.continueAge')} hint={t('pref.continueAgeHint')} htmlFor="pref-continue-age">
            <span className="select">
              <select
                id="pref-continue-age"
                value={hist.continue_days}
                onChange={(e) => saveHist.mutate({ ...hist, continue_days: Number(e.target.value) })}
              >
                {[0, 30, 90].map((n) => (
                  <option key={n} value={n}>
                    {n === 0 ? t('pref.never') : t('pref.afterDays', { n })}
                  </option>
                ))}
              </select>
              <Icon name="down" size={14} />
            </span>
          </PrefRow>
        </Group>
      )}
      <Group title={t('pref.grpClean')}>
      <PrefRow label={t('pref.history')} hint={t('pref.historyHint')}>
        <Confirmed
          label={t('pref.historyClear')}
          ask={t('pref.historyAsk')}
          yes={t('pref.historyYes')}
          icon="trash"
          busy={clearHistory.isPending}
          run={() => clearHistory.mutate()}
        />
      </PrefRow>
      <PrefRow
        label={t('pref.cache')}
        hint={
          sizes.data
            ? t('pref.cacheSizesWeb', { stream: formatBytes(sizes.data.stream_cache_bytes), web: formatBytes(sizes.data.webview_bytes) })
            : t('common.loading')
        }
      >
        <button type="button" className="btn btn-glass btn-s" disabled={clearCache.isPending || cacheBytes === 0} onClick={() => clearCache.mutate()}>
          <Icon name="refresh" size={15} />
          {t('pref.cacheClear', { size: formatBytes(cacheBytes) })}
        </button>
      </PrefRow>
      </Group>
      <Group title={t('pref.grpBackup')}>
      <PrefRow label={t('pref.backup')} hint={t('pref.backupHint')}>
        <span className="pref-actions">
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
        </span>
      </PrefRow>
      <PrefRow label={t('pref.reset')} hint={t('pref.resetHint')}>
        <Confirmed label={t('pref.resetBtn')} ask={t('pref.resetAsk')} yes={t('pref.resetYes')} icon="warn" busy={reset.isPending} run={() => reset.mutate()} />
      </PrefRow>
      {note && (
        <p className={`${note.ok ? 'set-saved' : 'field-error'} pref-done`} role={note.ok ? 'status' : 'alert'}>
          {note.ok && <Icon name="check" size={15} stroke={2.2} />}
          <span className="pref-done-text">{t(note.k, note.v)}</span>
        </p>
      )}
      {sizes.data && <p className="field-hint pref-path">{t('pref.dataDir', { path: sizes.data.data_dir })}</p>}
      </Group>
    </Section>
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

function About({ device }: { device: boolean }) {
  const { t } = useI18n()
  const setup = useSetup()
  return (
    <Section id="info">
      <Group>
      <p className="pref-version">
        Flimmer <strong>{setup.data?.version ?? '…'}</strong>
      </p>
      <p className="field-hint">{t('pref.tmdbNotice')}</p>
      {!device && <OpenPage page="tmdb" label="themoviedb.org" quiet />}
      <h3 className="field-label">{t('pref.licenses')}</h3>
      <ul className="pref-licenses">
        {LICENSES.map((l) => (
          <li key={l.name}>
            <span>
              {l.name} <span className="pref-license">{l.license}</span>
            </span>
            {!device && <OpenPage page={l.page} label={t('pref.source')} quiet />}
          </li>
        ))}
      </ul>
      <p className="field-hint">{t('pref.noticesFile')}</p>
      </Group>
    </Section>
  )
}

/** "Intros selbst erkennen": fingerprints the first minutes of an episode's sound on this PC. */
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
      <Toggle
        label={t('pref.introLearn')}
        hint={t('pref.introLearnHint')}
        checked={set.isPending ? set.variables : q.data.enabled}
        onChange={(v) => set.mutate(v)}
      />
    </Group>
  )
}
