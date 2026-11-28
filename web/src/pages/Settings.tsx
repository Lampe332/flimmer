import { createContext, useContext, useEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Link, useNavigate, useSearchParams } from 'react-router'
import { PrefRow, Segmented, Toggle } from '../components/Controls'
import Icon, { type IconName } from '../components/Icon'
import { LanSettings, ThisDevice } from '../components/LanSettings'
import { PageStage } from '../components/States'
import { OpenPage, ProtonSteps, TokenField, VpnImport } from '../components/SetupParts'
import { startTour } from '../components/Tour'
import { VpnBadge } from '../components/Torrents'
import { DirectSwitch, QueueFields, SourceList } from '../components/TorrentSettingsParts'
import { LANGUAGES, useI18n, type Key } from '../i18n'
import { ApiError, api, type AudioLang, type MinHeight, type Settings as ScanSettings, type SortKey } from '../lib/api'
import { ACCENTS, COUNTDOWNS, START_PAGES, loadPrefs, resetLocalPrefs, setPrefs, usePrefs, type Accent } from '../lib/prefs'
import { useIsPhone, useIsTablet } from '../lib/platform'
import { useSession } from '../lib/session'
import { fileAccept, readTextFile, setupApi, useSetup, type Page } from '../lib/setup'
import { formatBytes, refreshTorrents, torrentApi, useTorrents, type TorrentSettings } from '../lib/torrents'
import MobileSettings, { type MobileSection } from './MobileSettings'

/** `pc`: only in the desktop window. A paired phone sees the rest plus "Dieses Gerät". */
const SECTIONS: { id: string; label: Key; icon: IconName; pc?: boolean; device?: boolean }[] = [
  { id: 'allgemein', label: 'pref.general', icon: 'sliders' },
  { id: 'player', label: 'pref.playback', icon: 'play' },
  { id: 'quellen', label: 'pref.sources', icon: 'layers' },
  { id: 'torrents', label: 'pref.torrents', icon: 'download', pc: true },
  { id: 'geraete', label: 'lan.title', icon: 'app', pc: true },
  { id: 'geraet', label: 'lan.thisDevice', icon: 'app', device: true },
  { id: 'tmdb', label: 'pref.tmdb', icon: 'film', pc: true },
  { id: 'daten', label: 'pref.data', icon: 'folder', pc: true },
  { id: 'info', label: 'pref.about', icon: 'info' },
]

const ACCENT_SWATCH: Record<Accent, string> = { amber: '#ffb443', rose: '#ff7f9c', mint: '#5fd8b0', sky: '#7db4ff' }

/** Tablet: the one section shown beside the list (`?s=`, as on a phone). Null on a PC, where all sections stand in one column. */
const PickContext = createContext<string | null>(null)

function Section({ id, title, icon, children }: { id: string; title: string; icon: IconName; children: ReactNode }) {
  const pick = useContext(PickContext)
  return (
    <section className="set-card pref-card" id={id} aria-labelledby={`${id}-h`} hidden={pick !== null && pick !== id}>
      <h2 className="set-title" id={`${id}-h`}>
        <Icon name={icon} size={18} />
        {title}
      </h2>
      {children}
    </section>
  )
}

/** The same sections as a list of pages on a phone (summary = the line under each entry); same pc/device split. */
function phoneSections(device: boolean, name: string | null): MobileSection[] {
  const all: (MobileSection & { pc?: boolean; device?: boolean })[] = [
    { id: 'allgemein', label: 'pref.general', icon: 'sliders', summary: 'm.sumGeneral', Body: () => <General device={device} phone /> },
    { id: 'player', label: 'pref.playback', icon: 'play', summary: 'm.sumPlayer', Body: () => <Player /> },
    { id: 'quellen', label: 'pref.sources', icon: 'layers', summary: 'm.sumSources', Body: () => <Sources /> },
    { id: 'torrents', label: 'pref.torrents', icon: 'download', summary: 'm.sumTorrents', Body: () => <Torrents />, pc: true },
    { id: 'geraet', label: 'lan.thisDevice', icon: 'app', summary: 'lan.thisDeviceText', Body: () => <ThisDevice name={name} />, device: true },
    { id: 'tmdb', label: 'pref.tmdb', icon: 'film', summary: 'm.sumTmdb', Body: () => <Tmdb />, pc: true },
    { id: 'daten', label: 'pref.data', icon: 'folder', summary: 'm.sumData', Body: () => <Data />, pc: true },
    { id: 'info', label: 'pref.about', icon: 'info', summary: 'm.sumAbout', Body: () => <About device={device} /> },
  ]
  return all.filter((s) => (device ? !s.pc : !s.device))
}

/** PC: the group in the upper third of the window lights its entry in the list (no polling, an observer). */
function useSeenSection(on: boolean, ids: string): [string | null, (id: string) => void] {
  const [seen, setSeen] = useState<string | null>(null)
  // a click on the rail names its section, even when a short last card can never reach the reading line
  const held = useRef(0)
  useEffect(() => {
    if (!on) return
    const els = ids.split(' ').map((id) => document.getElementById(id)).filter((e): e is HTMLElement => e !== null)
    const io = new IntersectionObserver(
      (entries) => {
        const hit = entries.filter((e) => e.isIntersecting).sort((a, b) => a.boundingClientRect.top - b.boundingClientRect.top)[0]
        if (hit && Date.now() > held.current) setSeen(hit.target.id)
      },
      { rootMargin: '-25% 0px -65% 0px' },
    )
    els.forEach((e) => io.observe(e))
    setSeen(els[0]?.id ?? null)
    return () => io.disconnect()
  }, [on, ids])
  return [seen, (id: string) => { held.current = Date.now() + 1200; setSeen(id) }]
}

export default function Settings() {
  const { t } = useI18n()
  const phone = useIsPhone()
  const tablet = useIsTablet()
  const [params, setParams] = useSearchParams()
  const session = useSession().data
  const device = session?.role === 'device'
  const deviceName = session?.device ?? null
  const phoneList = useMemo(() => phoneSections(device, deviceName), [device, deviceName])
  const sections = SECTIONS.filter((s) => (device ? !s.pc : !s.device))
  const [seen, holdSeen] = useSeenSection(!phone && !tablet, sections.map((s) => s.id).join(' '))
  if (phone) return <MobileSettings sections={phoneList} />
  const pick = tablet ? ((sections.find((s) => s.id === params.get('s')) ?? sections[0])?.id ?? null) : null
  return (
    <PickContext.Provider value={pick}>
    <div className="home browse pg prefs">
      <PageStage
        icon="sliders"
        kicker="Flimmer"
        title={t('settings.title')}
        sub={t('pref.subNote')}
        className="prefs-stage"
        side={
          <Link to="/hilfe" className="btn btn-glass">
            <Icon name="help" size={16} />
            {t('help.title')}
          </Link>
        }
      />
      <div className="pg-body prefs-layout">
        <nav className="prefs-nav" aria-label={t('pref.sections')}>
          {sections.map((s) => (
            <button
              key={s.id}
              type="button"
              className="prefs-nav-link"
              aria-current={(pick ?? seen) === s.id ? 'true' : undefined}
              onClick={(e) => {
                if (pick === null) {
                  holdSeen(s.id)
                  return document.getElementById(s.id)?.scrollIntoView({ block: 'start' })
                }
                setParams({ s: s.id }, { replace: true })
                // the new section starts at its top; the list stays where it sticks
                const nav = e.currentTarget.parentElement
                const past = nav?.parentElement ? nav.parentElement.getBoundingClientRect().top - parseFloat(getComputedStyle(nav).top) : 0
                if (past < 0) window.scrollBy(0, past)
              }}
            >
              <Icon name={s.icon} size={16} />
              {t(s.label)}
            </button>
          ))}
          <Link to="/hilfe" className="prefs-nav-link">
            <Icon name="help" size={16} />
            {t('help.title')}
          </Link>
        </nav>
        <div className="prefs-main">
          <General device={device} />
          <Player />
          <Sources />
          {device ? (
            <Section id="geraet" title={t('lan.thisDevice')} icon="app">
              <ThisDevice name={session?.device ?? null} />
            </Section>
          ) : (
            <>
              <Torrents />
              <Section id="geraete" title={t('lan.title')} icon="app">
                <LanSettings />
              </Section>
              <Tmdb />
              <Data />
            </>
          )}
          <About device={device} />
        </div>
      </div>
    </div>
    </PickContext.Provider>
  )
}

/** `phone`: the phone list has its own language row, so the group leaves it out. */
function General({ device, phone = false }: { device: boolean; phone?: boolean }) {
  const { t, lang, setLang } = useI18n()
  const prefs = usePrefs()
  const navigate = useNavigate()
  return (
    <Section id="allgemein" title={t('pref.general')} icon="sliders">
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
      <PrefRow label={t('pref.accent')}>
        <Segmented
          label={t('pref.accent')}
          value={prefs.accent}
          options={ACCENTS.map((a) => ({ id: a, label: t(`pref.accent_${a}` as Key), swatch: ACCENT_SWATCH[a] }))}
          onChange={(accent) => setPrefs({ accent })}
        />
      </PrefRow>
      <Toggle label={t('pref.motion')} hint={t('pref.motionHint')} checked={prefs.reduceMotion} onChange={(reduceMotion) => setPrefs({ reduceMotion })} />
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
    </Section>
  )
}

/** Source and prefetch settings live on the server (shared with the player). */
function useScanSettings() {
  const qc = useQueryClient()
  const q = useQuery({ queryKey: ['settings'], queryFn: api.settings, staleTime: Infinity, retry: false })
  const m = useMutation({
    mutationFn: api.settingsPut,
    onMutate: (next) => qc.setQueryData(['settings'], next),
    onError: () => void qc.invalidateQueries({ queryKey: ['settings'] }),
  })
  const set = (patch: Partial<ScanSettings>) => q.data && m.mutate({ ...q.data, ...patch })
  return { data: q.data, set, error: m.error }
}

function trackOptions(t: (k: Key) => string, base: 'off' | 'auto') {
  return [
    { id: base, label: t(base === 'off' ? 'pref.subOff' : 'pref.audioAuto') },
    { id: 'ui', label: t('pref.sameAsApp') },
    ...LANGUAGES.map((l) => ({ id: l.id as string, label: l.name })),
  ]
}

function Player() {
  const { t } = useI18n()
  const prefs = usePrefs()
  const scan = useScanSettings()
  const minutes = [5, 10, 15, 20, 30, 60]
  return (
    <Section id="player" title={t('pref.playback')} icon="play">
      <SourceRows scan={scan} />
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
        hint={t('pref.fullscreenHint')}
        checked={prefs.autoFullscreen}
        onChange={(autoFullscreen) => setPrefs({ autoFullscreen })}
      />
      <Advanced scan={scan} minutes={minutes} />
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
      <PrefRow label={t('scan.prefetch')} hint={t('pref.prefetchHint')} htmlFor="pref-prefetch">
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
    <Section id="quellen" title={t('pref.sources')} icon="layers">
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
      {scan.error && <p className="field-error">{t('set.saveFailed')}</p>}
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
    <Section id="torrents" title={t('pref.torrents')} icon="download">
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
      {form && (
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
          <QueueFields form={form} set={set} />
          <div className="set-actions">
            {save.isError && (
              <p className="field-error" role="alert">
                {save.error instanceof ApiError && save.error.code === 'folder_local' ? t('ob.folderAbsolute') : t('set.saveFailed')}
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
      )}
      <SourceList />
    </Section>
  )
}

function Tmdb() {
  const { t } = useI18n()
  const setup = useSetup()
  const [replace, setReplace] = useState(false)
  const has = setup.data?.tmdb === 'set'
  return (
    <Section id="tmdb" title={t('pref.tmdb')} icon="film">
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
  const [note, setNote] = useState<{ ok: boolean; text: string } | null>(null)
  const file = useRef<HTMLInputElement>(null)

  const say = (ok: boolean, text: string) => setNote({ ok, text })
  const clearHistory = useMutation({
    mutationFn: api.historyClear,
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['history'] })
      say(true, t('pref.historyCleared'))
    },
    onError: () => say(false, t('pref.failed')),
  })
  const clearCache = useMutation({
    mutationFn: setupApi.clearCache,
    onSuccess: () => {
      void sizes.refetch()
      say(true, t('pref.cacheCleared'))
    },
    onError: () => say(false, t('pref.failed')),
  })
  const exportIt = useMutation({
    mutationFn: setupApi.exportFile,
    onSuccess: (r) => say(true, t('pref.exported', { path: r.path })),
    onError: () => say(false, t('pref.failed')),
  })
  const importIt = useMutation({
    mutationFn: async (f: File) => setupApi.importFile(await readTextFile(f, 2 * 1024 * 1024)),
    onSuccess: async (r) => {
      await loadPrefs()
      await qc.invalidateQueries()
      say(true, t('pref.imported', { n: r.watchlist }))
    },
    onError: () => say(false, t('pref.importBad')),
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
    onError: () => say(false, t('pref.failed')),
  })

  const cacheBytes = (sizes.data?.stream_cache_bytes ?? 0) + (sizes.data?.webview_bytes ?? 0)
  return (
    <Section id="daten" title={t('pref.data')} icon="folder">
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
        <p className={note.ok ? 'set-saved' : 'field-error'} role={note.ok ? 'status' : 'alert'}>
          {note.ok && <Icon name="check" size={15} stroke={2.2} />}
          {note.text}
        </p>
      )}
      {sizes.data && <p className="field-hint pref-path">{t('pref.dataDir', { path: sizes.data.data_dir })}</p>}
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
    <Section id="info" title={t('pref.about')} icon="info">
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
    </Section>
  )
}
