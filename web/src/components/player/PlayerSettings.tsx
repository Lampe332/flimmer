/**
 * The player's settings menu: speed, sound delay, subtitle delay and style, picture fit, sleep timer, quality.
 * Every row shows its value and opens a sub page with a back arrow. Upright a bottom sheet, sideways a panel under
 * the top bar, with a mouse a popover over the gear button (`variant`). On touch it also holds the audio
 * track and the source, can open straight on a page (`start`), and pages that belong together share one row of tabs;
 * the mouse has its own popovers for the tracks (VideoPlayer).
 *
 * Menu layout and rules taken from Seanime Mobile (github.com/Lampe332/seanime-mobile, GPL-3.0), files
 * native/src/main/_features/player/player-menu.tsx (main list, sub pages) and player-menu-logic.ts (speed range,
 * steps and presets, delay steps). Adapted to the web: HTML video, TextTrack cues, Flimmer's Sheet and prefs.
 */
import { Fragment, useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type ReactNode } from 'react'
import type { T } from '../../i18n'
import { formatMs } from '../../lib/format'
import { pushBack } from '../../lib/platform'
import { SUB_BGS, SUB_SIZES, VIDEO_FITS, setPrefs, usePrefs, type SubBg, type SubSize, type VideoFit } from '../../lib/prefs'
import Icon from '../Icon'
import Sheet, { SheetOption } from '../Sheet'
import type { Deck } from './phone/deck'
import TouchIcon from './phone/icons'
import { SLEEP_OPTIONS, useSleep, useSleepTimer } from './sleepTimer'
import { setSubPreview } from './SubtitleLayer'
import { AUDIO_DELAY_MAX, AUDIO_DELAY_MIN, AUDIO_DELAY_STEP, getTuning, setTuning, useTuning } from './tuning'

export const SPEED_MIN = 0.25
export const SPEED_MAX = 2
export const SPEED_STEP = 0.05
export const SPEED_PRESETS = [0.5, 1, 1.2, 1.5, 2]
export const DELAY_STEP = 0.1
export { SLEEP_OPTIONS }

const roundTo = (v: number, step: number) => Math.round(v / step) * step
export const clampSpeed = (v: number) => Math.min(SPEED_MAX, Math.max(SPEED_MIN, Math.round(roundTo(v, SPEED_STEP) * 100) / 100))
export const speedLabel = (v: number) => `${v.toFixed(2)}x`
/** "+150 ms", "0 ms", "−50 ms" */
export const audioDelayLabel = (ms: number) => `${ms > 0 ? '+' : ms < 0 ? '−' : ''}${Math.abs(ms)} ms`

export type SettingsChoice = { title: string; value: number; options: { id: number; label: string; hint?: string }[]; onPick: (id: number) => void }
export type SettingsVariant = 'sheet' | 'panel' | 'popover'
/** The subtitle page: tracks by language, plus what to do when none of them fits. */
export type SubMenu = {
  value: number
  label: string
  groups: { key: string; name: string; items: { id: number; label: string; hint?: string }[] }[]
  onPick: (id: number) => void
  /** undefined: subtitles off (no row); null: no other file in this language */
  onNext?: (() => void) | null
  translate: { lang: string; go: () => void } | null
  onFile: (file: File) => void
  busy: boolean
  /** what is loading, when it is more than the plain track (a translation) */
  busyText?: string | null
  error: string | null
}
export type SettingsPage = 'tracks' | 'subs' | 'speed' | 'audio' | 'delay' | 'style' | 'fit' | 'sleep' | 'quality' | 'source'
type Page = SettingsPage
/** Touch: pages that share one sheet and a row of tabs. */
const TABS: Page[][] = [
  ['audio', 'subs', 'style'],
  ['quality', 'source'],
]
/** Pages set by eye and ear against the running picture: no shade over it. */
const CLEAR_PAGES: Page[] = ['audio', 'delay', 'style']

type Props = {
  t: T
  open: boolean
  onClose: () => void
  variant: SettingsVariant
  /** Inside the player's own box (fullscreen) instead of fixed to the window. */
  inline: boolean
  /** The file has text subtitles / one of them is on. */
  hasSubs: boolean
  subOn: boolean
  subMenu?: SubMenu
  /** Only with a real choice (more than one level). */
  quality: SettingsChoice | null
  /** The source can also pull the sound forward (values below 0). */
  canEarlier?: boolean
  /** Touch: the page to open on (none = the list), the audio tracks, the plain subtitle tracks, the sources. */
  start?: SettingsPage
  tracks?: SettingsChoice | null
  subs?: SettingsChoice | null
  deck?: Deck | null
  /** Popover: a last row that opens the keyboard shortcuts. */
  onShortcuts?: () => void
}

const FIT_KEY = { contain: 'm.fitContain', cover: 'm.fitCover', fill: 'm.fitFill' } as const
const SIZE_KEY = { s: 'm.sizeS', m: 'm.sizeM', l: 'm.sizeL', xl: 'm.sizeXl' } as const
const BG_KEY = { none: 'm.bgNone', dim: 'm.bgDim', solid: 'm.bgSolid' } as const

export default function PlayerSettings(p: Props) {
  const { t } = p
  const prefs = usePrefs()
  const [page, setPage] = useState<Page | null>(null)
  const popover = p.variant === 'popover'
  const pop = useRef<HTMLDivElement>(null)
  const timer = useSleep()
  // touch: where this opening began; kept while the sheet slides out
  const [from, setFrom] = useState<Page | null>(null)
  useLayoutEffect(() => {
    if (popover || !p.open) return
    setFrom(p.start ?? null)
    setPage(p.start ?? null)
  }, [popover, p.open, p.start])
  // the look of the subtitles shows on the picture while it is being set, also when nobody speaks
  const preview = !popover && p.open && page === 'style'
  useEffect(() => {
    if (!preview) return
    setSubPreview(t('hplayer.sample'))
    return () => setSubPreview(null)
  }, [preview, t])
  // the values live in the tuning store; usePlayerTuning (VideoPlayer) applies them to the video
  const { speed, subDelay: delay, sleep, audioDelay, audioFailed, audioUnsupported } = useTuning()
  const setSpeed = (v: number | ((s: number) => number)) => setTuning({ speed: typeof v === 'function' ? v(getTuning().speed) : v })
  const setDelay = (v: number | ((d: number) => number)) => setTuning({ subDelay: typeof v === 'function' ? v(getTuning().subDelay) : v })
  const stepAudio = (by: number) => setTuning({ audioDelay: getTuning().audioDelay + by })

  // a sub page is a step Back closes before the menu itself
  useEffect(() => {
    if (!p.open || !page || popover || from) return
    return pushBack(() => setPage(null))
  }, [p.open, page, from])

  // a page whose row went away (subtitles off, one quality left) falls back to the list
  const gone =
    popover &&
    ((page === 'tracks' && !p.tracks) ||
      (page === 'subs' && !p.subMenu) ||
      (page === 'delay' && !p.subOn) ||
      (page === 'style' && !p.hasSubs) ||
      (page === 'quality' && !p.quality))
  useEffect(() => {
    if (gone) setPage(null)
  }, [gone])

  // the popover closes from outside (click elsewhere, Escape): the next opening starts at the list.
  // Opening and every page change move the focus to the first row.
  useEffect(() => {
    if (!popover) return
    if (!p.open) setPage(null)
    else pop.current?.querySelector<HTMLElement>('button')?.focus({ preventScroll: true })
  }, [popover, p.open, page])
  const onPopKey = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    if (e.target instanceof HTMLInputElement) return
    if (e.key === 'ArrowLeft' && page) {
      e.preventDefault()
      e.stopPropagation()
      return setPage(null)
    }
    if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return
    e.preventDefault()
    const items = [...(pop.current?.querySelectorAll<HTMLElement>('button:not(:disabled)') ?? [])]
    const at = items.indexOf(document.activeElement as HTMLElement)
    items[(at + (e.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length]?.focus()
  }

  const sleepLabel = (m: number) => (m === 0 ? t('vp.off') : m < 0 ? t('m.sleepEnd') : t('m.sleepMin', { n: m }))
  const delayLabel = (d: number) => `${d > 0 ? '+' : ''}${formatMs(Math.round(d * 10) * 100)}`
  const audioMin = p.canEarlier ? AUDIO_DELAY_MIN : 0
  const quality = p.quality
  const sm = p.subMenu
  const subFile = useRef<HTMLInputElement>(null)
  const { set: setTimer } = useSleepTimer()
  const sleepLeft = timer.left || null
  const pageTitle: Record<Page, string> = {
    tracks: t('scan.audio'),
    subs: t('scan.subs'),
    speed: t('m.speed'),
    audio: t('m.audioDelay'),
    delay: t('m.subDelay'),
    style: t('m.subStyle'),
    fit: t('m.fit'),
    sleep: t('m.sleep'),
    quality: quality?.title ?? t('vp.quality'),
    source: t('hplayer.source'),
  }

  const row = (id: Page, value: string) => rowOf(id, pageTitle[id], value)
  const rowOf = (id: Page, label: string, value: string) => (
    <button type="button" className="vt-menu-row" onClick={() => setPage(id)} aria-haspopup="true">
      <span className="vt-menu-row-label">{label}</span>
      <span className="vt-menu-row-value">{value}</span>
      <Icon name="right" size={18} />
    </button>
  )
  const options = <V extends string | number>(values: readonly V[], current: V, label: (v: V) => string, pick: (v: V) => void) =>
    values.map((v) => <SheetOption key={String(v)} checked={v === current} label={label(v)} onPick={() => pick(v)} />)

  let body: ReactNode
  if (!page || gone) {
    body = (
      <div className="vt-menu-main">
        {p.tracks && row('tracks', choiceSummary(p.tracks))}
        {sm && row('subs', sm.label)}
        {quality && row('quality', choiceSummary(quality))}
        {row('speed', speedLabel(speed))}
        {row('sleep', sleepLeft === null ? sleepLabel(sleep) : t('player.sleepLeft', { n: sleepLeft }))}
        <hr className="vt-menu-rule" />
        {row('audio', audioDelayLabel(audioDelay))}
        {p.subOn && row('delay', delayLabel(delay))}
        {p.hasSubs && row('style', `${t(SIZE_KEY[prefs.subSize])}, ${t(BG_KEY[prefs.subBg])}`)}
        {row('fit', t(FIT_KEY[prefs.videoFit]))}
        <button
          type="button"
          className="vt-menu-row is-switch"
          role="switch"
          aria-checked={prefs.vivid}
          aria-keyshortcuts={popover ? 'V' : undefined}
          onClick={() => setPrefs({ vivid: !prefs.vivid })}
        >
          <span className="vt-menu-row-label">{t('vp.vivid')}</span>
          <span className="switch" aria-hidden="true">
            <span className="switch-knob" />
          </span>
        </button>
        {p.onShortcuts && (
          <button type="button" className="vt-menu-row" onClick={p.onShortcuts} aria-keyshortcuts="?">
            <span className="vt-menu-row-label">{t('vp.shortcuts')}</span>
            <kbd className="vt-menu-row-key">?</kbd>
          </button>
        )}
      </div>
    )
  } else {
    const audioNote = audioUnsupported
      ? { text: t('m.audioDelayUnsupported'), warn: true }
      : audioFailed
        ? { text: t('m.audioDelayFailed'), warn: true }
        : !p.canEarlier
          ? { text: t('m.audioDelayOnlyLater'), warn: false }
          : null
    body = (
      <div className={`vt-menu-page is-${page}`}>
        {popover && (
          <button type="button" className="vt-menu-back" onClick={() => setPage(null)} aria-label={`${t('m.back')}: ${pageTitle[page]}`}>
            <Icon name="left" size={20} />
            <span>{pageTitle[page]}</span>
          </button>
        )}
        {page === 'speed' && (
          <div className="vt-menu-tune">
            <div className="vt-stepper">
              <button type="button" className="vt-step" onClick={() => setSpeed((s) => clampSpeed(s - SPEED_STEP))} aria-label={t('m.slower')}>
                −
              </button>
              <output className="vt-step-value" aria-live="polite">
                {speedLabel(speed)}
              </output>
              <button type="button" className="vt-step" onClick={() => setSpeed((s) => clampSpeed(s + SPEED_STEP))} aria-label={t('m.faster')}>
                +
              </button>
            </div>
            <input
              className="vt-range"
              type="range"
              min={SPEED_MIN}
              max={SPEED_MAX}
              step={SPEED_STEP}
              value={speed}
              onChange={(e) => setSpeed(clampSpeed(Number(e.target.value)))}
              aria-label={t('m.speed')}
            />
            <div className="vt-chips">
              {SPEED_PRESETS.map((v) => (
                <button key={v} type="button" className="vt-chip" aria-pressed={speed === v} onClick={() => setSpeed(v)}>
                  {`${v}x`}
                </button>
              ))}
            </div>
          </div>
        )}
        {page === 'audio' && (
          <div className="vt-menu-tune">
            <div className="vt-stepper is-even">
              <button
                type="button"
                className="vt-step is-wide"
                onClick={() => stepAudio(-AUDIO_DELAY_STEP)}
                disabled={audioDelay <= audioMin}
                aria-describedby={audioNote && !audioNote.warn ? 'vt-audio-note' : undefined}
              >
                {t('m.audioEarlier')}
              </button>
              <output className="vt-step-value" aria-live="polite">
                {audioDelayLabel(audioDelay)}
              </output>
              <button
                type="button"
                className="vt-step is-wide"
                onClick={() => stepAudio(AUDIO_DELAY_STEP)}
                disabled={audioDelay >= AUDIO_DELAY_MAX || audioUnsupported}
              >
                {t('m.audioLater')}
              </button>
            </div>
            <div className="vt-tune-foot">
              <button type="button" className="vt-chip" onClick={() => setTuning({ audioDelay: 0 })} disabled={audioDelay === 0}>
                {t('m.reset')}
              </button>
              {audioNote && (
                <p id="vt-audio-note" className={`vt-tune-note${audioNote.warn ? ' is-warn' : ''}`} role={audioNote.warn ? 'status' : undefined}>
                  {audioNote.text}
                </p>
              )}
            </div>
            <p className="vt-tune-help">{t('m.audioDelayHint')}</p>
          </div>
        )}
        {page === 'delay' && (
          <div className="vt-menu-tune">
            <div className="vt-stepper is-even">
              <button type="button" className="vt-step is-wide" onClick={() => setDelay((d) => Math.round((d - DELAY_STEP) * 10) / 10)}>
                {t('m.earlier')}
              </button>
              <output className="vt-step-value" aria-live="polite">
                {delayLabel(delay)}
              </output>
              <button type="button" className="vt-step is-wide" onClick={() => setDelay((d) => Math.round((d + DELAY_STEP) * 10) / 10)}>
                {t('m.later')}
              </button>
            </div>
            <div className="vt-tune-foot">
              <button type="button" className="vt-chip" onClick={() => setDelay(0)} disabled={delay === 0}>
                {t('m.reset')}
              </button>
            </div>
          </div>
        )}
        {page === 'subs' && sm && (
          <>
            <div className="vt-menu-list" role="menu" aria-label={pageTitle.subs}>
              <SheetOption checked={sm.value < 0} label={t('vp.off')} onPick={() => sm.onPick(-1)} />
              {sm.groups.map((g) => (
                <Fragment key={g.key}>
                  <p className="vt-sheet-head">{g.name}</p>
                  {g.items.map((x) => (
                    <SheetOption key={x.id} checked={x.id === sm.value} label={x.label} hint={x.hint} onPick={() => sm.onPick(x.id)} />
                  ))}
                </Fragment>
              ))}
            </div>
            <div className="vt-menu-actions">
              {sm.translate && (
                <button type="button" className="vt-menu-row" onClick={sm.translate.go}>
                  <Icon name="globe" size={18} />
                  <span className="vt-menu-row-label">{t('m.subTranslate', { lang: sm.translate.lang })}</span>
                </button>
              )}
              {sm.onNext !== undefined && (
                <button type="button" className="vt-menu-row" disabled={!sm.onNext} onClick={sm.onNext ?? undefined}>
                  <Icon name="refresh" size={18} />
                  <span className="vt-menu-row-label">{t('m.subNext')}</span>
                </button>
              )}
              <button type="button" className="vt-menu-row" onClick={() => subFile.current?.click()}>
                <Icon name="folder" size={18} />
                <span className="vt-menu-row-label">{t('m.subFile')}</span>
                <span className="vt-menu-row-value">{t('m.subFileHint')}</span>
              </button>
              <input
                ref={subFile}
                type="file"
                accept=".srt,.vtt,.ass,.ssa"
                hidden
                onChange={(e) => {
                  const file = e.target.files?.[0]
                  e.target.value = ''
                  if (file) sm.onFile(file)
                }}
              />
              {(sm.busy || sm.error) && (
                <p className={`vt-tune-note vt-menu-status${sm.error ? ' is-warn' : ''}`} role="status">
                  {sm.error ?? sm.busyText ?? t('m.subLoading')}
                </p>
              )}
            </div>
          </>
        )}
        {page === 'tracks' && p.tracks && (
          <div className="vt-menu-list" role="menu" aria-label={p.tracks.title}>
            {p.tracks.options.map((o) => (
              <SheetOption key={o.id} checked={o.id === p.tracks!.value} label={o.label} hint={o.hint} onPick={() => p.tracks!.onPick(o.id)} />
            ))}
          </div>
        )}
        {page === 'style' && (
          <>
          {/* the same look as the subtitles in the picture (SubtitleLayer) */}
          <div className="vt-sub-preview vp-subs" data-size={prefs.subSize} data-bg={prefs.subBg} data-color={prefs.subColor} data-edge={prefs.subEdge ? 'on' : 'off'} aria-hidden="true">
            <span className="vp-subs-text">{t('player.subSample')}</span>
          </div>
          <div className="vt-menu-cols">
            <div role="menu" aria-label={t('m.subSize')}>
              <p className="vt-sheet-head">{t('m.subSize')}</p>
              {options<SubSize>(SUB_SIZES, prefs.subSize, (v) => t(SIZE_KEY[v]), (v) => setPrefs({ subSize: v }))}
            </div>
            <div role="menu" aria-label={t('m.subBg')}>
              <p className="vt-sheet-head">{t('m.subBg')}</p>
              {options<SubBg>(SUB_BGS, prefs.subBg, (v) => t(BG_KEY[v]), (v) => setPrefs({ subBg: v }))}
            </div>
          </div>
          </>
        )}
        {page === 'fit' && (
          <div className="vt-menu-list" role="menu" aria-label={pageTitle.fit}>
            {options<VideoFit>(VIDEO_FITS, prefs.videoFit, (v) => t(FIT_KEY[v]), (v) => setPrefs({ videoFit: v }))}
          </div>
        )}
        {page === 'sleep' && (
          <div className="vt-menu-list" role="menu" aria-label={pageTitle.sleep}>
            {options(SLEEP_OPTIONS, sleep, sleepLabel, (m) => setTimer(m < 0 ? 'episode' : m || null))}
          </div>
        )}
        {page === 'quality' && quality && (
          <div className="vt-menu-list" role="menu" aria-label={quality.title}>
            {quality.options.map((o) => (
              <SheetOption key={o.id} checked={o.id === quality.value} label={o.label} hint={o.hint} onPick={() => quality.onPick(o.id)} />
            ))}
          </div>
        )}
      </div>
    )
  }

  // ---- touch: the same values, its own order and larger parts ----
  const deck = p.deck
  const tabs = page ? (TABS.find((g) => g.includes(page)) ?? []).filter((id) => (id === 'style' ? p.hasSubs || !!sm : id !== 'source' || !!deck?.sources.length)) : []
  const tabName = (id: Page) => (id === 'audio' ? t('hplayer.sound') : id === 'style' ? t('hplayer.look') : pageTitle[id])
  const [trackPages, picturePages] = TABS
  const touchTitle = !page ? t('settings.title') : trackPages?.includes(page) ? t('hplayer.tracks') : picturePages?.includes(page) && tabs.length > 1 ? t('hplayer.picture') : pageTitle[page]
  const list = (c: SettingsChoice, label: string) => (
    <div className="vt-menu-list" role="menu" aria-label={label}>
      {c.options.map((o) => (
        <SheetOption key={o.id} checked={o.id === c.value} label={o.label} hint={o.hint} onPick={() => c.onPick(o.id)} />
      ))}
    </div>
  )
  const segment = <V extends string>(label: string, values: readonly V[], current: V, name: (v: V) => string, pick: (v: V) => void) => (
    <div className="tp-field">
      <p className="tp-label">{label}</p>
      <div className="tp-seg" role="group" aria-label={label}>
        {values.map((v) => (
          <button key={v} type="button" aria-pressed={v === current} onClick={() => pick(v)}>
            {name(v)}
          </button>
        ))}
      </div>
    </div>
  )
  const stepper = (o: { label: string; value: string; less: string; more: string; onLess: () => void; onMore: () => void; noLess?: boolean; noMore?: boolean; onReset?: () => void }) => (
    <div className="tp-field">
      <div className="tp-label-row">
        <p className="tp-label">{o.label}</p>
        {o.onReset && (
          <button type="button" className="tp-reset" onClick={o.onReset}>
            {t('m.reset')}
          </button>
        )}
      </div>
      <div className="tp-stepper">
        <button type="button" onClick={o.onLess} disabled={o.noLess} aria-label={o.less}>
          <TouchIcon name="minus" />
        </button>
        <output aria-live="polite">{o.value}</output>
        <button type="button" onClick={o.onMore} disabled={o.noMore} aria-label={o.more}>
          <Icon name="plus" size={24} />
        </button>
      </div>
    </div>
  )
  const track = p.tracks?.options.find((o) => o.id === p.tracks?.value)
  const source = deck?.sources.find((x) => x.key === deck.source)
  if (!popover) {
    const back = page && !from && (
      <button type="button" className="vt-menu-back" onClick={() => setPage(null)} aria-label={`${t('m.back')}: ${t('settings.title')}`}>
        <Icon name="left" size={20} />
        <span>{t('settings.title')}</span>
      </button>
    )
    const old = body
    body = !page ? (
      <div className="vt-menu-main">
        {rowOf('audio', t('hplayer.sound'), track?.label ?? audioDelayLabel(audioDelay))}
        {rowOf('subs', t('scan.subs'), sm?.label ?? t('vp.off'))}
        {rowOf('quality', t('vp.quality'), quality ? choiceSummary(quality) : '')}
        {!!deck?.sources.length && rowOf('source', t('hplayer.source'), deck.manual && source ? source.label : t('hplayer.auto'))}
        {rowOf('speed', t('m.speed'), speedLabel(speed))}
        {rowOf('fit', t('m.fit'), t(FIT_KEY[prefs.videoFit]))}
        {rowOf('sleep', t('m.sleep'), timer.left > 0 ? t('hplayer.timerLeft', { n: timer.left }) : sleepLabel(sleep))}
        <button type="button" className="vt-menu-row is-switch" role="switch" aria-checked={prefs.vivid} onClick={() => setPrefs({ vivid: !prefs.vivid })}>
          <span className="vt-menu-row-label">{t('vp.vivid')}</span>
          <span className="switch" aria-hidden="true">
            <span className="switch-knob" />
          </span>
        </button>
      </div>
    ) : (
      <div className="tp-page">
        {back}
        {tabs.length > 1 && (
          <div className="tp-seg is-tabs" role="tablist" aria-label={touchTitle}>
            {tabs.map((id) => (
              <button key={id} type="button" role="tab" aria-selected={id === page} onClick={() => setPage(id)}>
                {tabName(id)}
              </button>
            ))}
          </div>
        )}
        {page === 'audio' ? (
          <>
            {p.tracks ? list(p.tracks, t('hplayer.sound')) : <p className="tp-note">{t('hplayer.oneTrack')}</p>}
            {stepper({
              label: t('m.audioDelay'),
              value: audioDelayLabel(audioDelay),
              less: t('m.audioEarlier'),
              more: t('m.audioLater'),
              onLess: () => stepAudio(-AUDIO_DELAY_STEP),
              onMore: () => stepAudio(AUDIO_DELAY_STEP),
              noLess: audioDelay <= audioMin,
              noMore: audioDelay >= AUDIO_DELAY_MAX || audioUnsupported,
              onReset: audioDelay === 0 ? undefined : () => setTuning({ audioDelay: 0 }),
            })}
            {(audioUnsupported || audioFailed) && (
              <p className="vt-tune-note is-warn" role="status">
                {t(audioUnsupported ? 'm.audioDelayUnsupported' : 'm.audioDelayFailed')}
              </p>
            )}
          </>
        ) : page === 'style' ? (
          <>
            {segment<SubSize>(t('m.subSize'), SUB_SIZES, prefs.subSize, (v) => t(SIZE_KEY[v]), (v) => setPrefs({ subSize: v }))}
            {segment<SubBg>(t('m.subBg'), SUB_BGS, prefs.subBg, (v) => t(BG_KEY[v]), (v) => setPrefs({ subBg: v }))}
            {p.subOn &&
              stepper({
                label: t('m.subDelay'),
                value: delayLabel(delay),
                less: t('m.earlier'),
                more: t('m.later'),
                onLess: () => setDelay((d) => Math.round((d - DELAY_STEP) * 10) / 10),
                onMore: () => setDelay((d) => Math.round((d + DELAY_STEP) * 10) / 10),
                onReset: delay === 0 ? undefined : () => setDelay(0),
              })}
          </>
        ) : page === 'subs' && !sm ? (
          p.subs ? list(p.subs, t('scan.subs')) : <p className="tp-note">{t('hplayer.noSubs')}</p>
        ) : page === 'speed' ? (
          <>
            {stepper({
              label: t('m.speed'),
              value: speedLabel(speed),
              less: t('m.slower'),
              more: t('m.faster'),
              onLess: () => setSpeed((v) => clampSpeed(v - SPEED_STEP)),
              onMore: () => setSpeed((v) => clampSpeed(v + SPEED_STEP)),
              noLess: speed <= SPEED_MIN,
              noMore: speed >= SPEED_MAX,
            })}
            <div className="tp-seg" role="group" aria-label={t('m.speed')}>
              {SPEED_PRESETS.map((v) => (
                <button key={v} type="button" aria-pressed={speed === v} onClick={() => setSpeed(v)}>
                  {`${v}x`}
                </button>
              ))}
            </div>
          </>
        ) : page === 'quality' && !quality ? (
          <p className="tp-note">{t('hplayer.oneQuality')}</p>
        ) : page === 'source' && deck ? (
          <div className="vt-menu-list" role="menu" aria-label={t('hplayer.source')}>
            <SheetOption checked={!deck.manual} label={t('hplayer.auto')} hint={t('hplayer.autoHint')} onPick={() => (deck.autoSource(), p.onClose())} />
            {deck.sources.map((x) => (
              <SheetOption key={x.key} checked={deck.manual && x.key === deck.source} label={x.label} hint={x.hint} onPick={() => (deck.pickSource(x.key), p.onClose())} />
            ))}
          </div>
        ) : (
          <>
            {page === 'sleep' && timer.left > 0 && <p className="tp-note">{t('hplayer.timerLeft', { n: timer.left })}</p>}
            {old}
          </>
        )}
      </div>
    )
  }

  const shown = gone ? null : page
  if (popover) {
    if (!p.open) return null
    return (
      <div ref={pop} className={`vp-pop vp-set${shown ? ' is-sub' : ''}`} role="group" aria-label={t('vp.settings')} onKeyDown={onPopKey}>
        {body}
      </div>
    )
  }
  const frame = `vt-sheet vt-menu tp-sheet is-${p.variant === 'panel' ? 'side' : 'bottom'}${shown && CLEAR_PAGES.includes(shown) ? ' is-clear' : ''}`
  return (
    <Sheet open={p.open} onClose={p.onClose} title={touchTitle} inline={p.inline} className={frame}>
      {body}
    </Sheet>
  )
}

/** The row value: the picked option; Auto also says what plays right now ("Auto · 1080p"). */
function choiceSummary(c: SettingsChoice): string {
  const o = c.options.find((x) => x.id === c.value)
  if (!o) return ''
  return o.id === -1 && o.hint ? `${o.label} · ${o.hint}` : o.label
}
