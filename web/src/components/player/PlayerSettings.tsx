/**
 * The player's settings menu: speed, sound delay, subtitle delay and style, picture fit, sleep timer, quality.
 * Every row shows its value and opens a sub page with a back arrow. Upright a bottom sheet, sideways a panel under
 * the top bar, with a mouse a popover over the gear button (`variant`; the frame is the only thing a variant
 * changes). The audio and subtitle tracks have their own sheet (TouchControls) or popover (VideoPlayer).
 *
 * Menu layout and rules taken from Seanime Mobile (github.com/Lampe332/seanime-mobile, GPL-3.0), files
 * native/src/main/_features/player/player-menu.tsx (main list, sub pages) and player-menu-logic.ts (speed range,
 * steps and presets, delay steps). Adapted to the web: HTML video, TextTrack cues, Flimmer's Sheet and prefs.
 */
import { Fragment, useEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type ReactNode } from 'react'
import type { T } from '../../i18n'
import { formatMs } from '../../lib/format'
import { pushBack } from '../../lib/platform'
import { SUB_BGS, SUB_SIZES, VIDEO_FITS, setPrefs, usePrefs, type SubBg, type SubSize, type VideoFit } from '../../lib/prefs'
import Icon from '../Icon'
import Sheet, { SheetOption } from '../Sheet'
import { useSleepTimer } from './sleepTimer'
import { AUDIO_DELAY_MAX, AUDIO_DELAY_MIN, AUDIO_DELAY_STEP, getTuning, setTuning, useTuning } from './tuning'

export const SPEED_MIN = 0.25
export const SPEED_MAX = 2
export const SPEED_STEP = 0.05
export const SPEED_PRESETS = [0.5, 1, 1.2, 1.5, 2]
export const DELAY_STEP = 0.1
/** Sleep timer in minutes; -1 = at the end of the episode. */
export const SLEEP_OPTIONS = [0, 15, 30, 45, 60, -1]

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
type Page = 'tracks' | 'subs' | 'speed' | 'audio' | 'delay' | 'style' | 'fit' | 'sleep' | 'quality'
/** Pages set by eye and ear against the running picture: no shade over it. */
const CLEAR_PAGES: Page[] = ['audio', 'delay']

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
  /** Audio tracks, only with a real choice. */
  tracks?: SettingsChoice | null
  /** The source can also pull the sound forward (values below 0). */
  canEarlier?: boolean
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
  // the values live in the tuning store; usePlayerTuning (VideoPlayer) applies them to the video
  const { speed, subDelay: delay, sleep, audioDelay, audioFailed, audioUnsupported } = useTuning()
  const setSpeed = (v: number | ((s: number) => number)) => setTuning({ speed: typeof v === 'function' ? v(getTuning().speed) : v })
  const setDelay = (v: number | ((d: number) => number)) => setTuning({ subDelay: typeof v === 'function' ? v(getTuning().subDelay) : v })
  const stepAudio = (by: number) => setTuning({ audioDelay: getTuning().audioDelay + by })

  // a sub page is a step Back closes before the menu itself
  useEffect(() => {
    if (!p.open || !page || popover) return
    return pushBack(() => setPage(null))
  }, [p.open, page])

  // a page whose row went away (subtitles off, one quality left) falls back to the list
  const gone = (page === 'tracks' && !p.tracks) || (page === 'subs' && !p.subMenu) || (page === 'delay' && !p.subOn) || (page === 'style' && !p.hasSubs) || (page === 'quality' && !p.quality)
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

  const close = () => {
    setPage(null)
    p.onClose()
  }

  const sleepLabel = (m: number) => (m === 0 ? t('vp.off') : m < 0 ? t('m.sleepEnd') : t('m.sleepMin', { n: m }))
  const delayLabel = (d: number) => `${d > 0 ? '+' : ''}${formatMs(Math.round(d * 10) * 100)}`
  const audioMin = p.canEarlier ? AUDIO_DELAY_MIN : 0
  const quality = p.quality
  const sm = p.subMenu
  const subFile = useRef<HTMLInputElement>(null)
  const timer = useSleepTimer()
  const sleepLeft = timer.until === null ? null : Math.max(1, Math.round((timer.until - Date.now()) / 60_000))
  const pageTitle: Record<Page, string> = {
    tracks: t('scan.audio'),
    subs: t('scan.subs'),
    speed: t('m.speed'),
    audio: t('m.audioDelay'),
    delay: t('m.subDelay'),
    style: t('m.subStyle'),
    fit: t('m.fit'),
    sleep: t('m.sleep'),
    quality: quality?.title ?? '',
  }

  const row = (id: Page, value: string) => (
    <button type="button" className="vt-menu-row" onClick={() => setPage(id)} aria-haspopup="true">
      <span className="vt-menu-row-label">{pageTitle[id]}</span>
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
        {/* in the popover the back row names the page; in a sheet the title does, and the row names where it goes */}
        <button type="button" className="vt-menu-back" onClick={() => setPage(null)} aria-label={`${t('m.back')}: ${popover ? pageTitle[page] : t('settings.title')}`}>
          <Icon name="left" size={20} />
          <span>{popover ? pageTitle[page] : t('settings.title')}</span>
        </button>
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
            {options(SLEEP_OPTIONS, sleep, sleepLabel, (m) => timer.set(m < 0 ? 'episode' : m || null))}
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

  const shown = gone ? null : page
  if (popover) {
    if (!p.open) return null
    return (
      <div ref={pop} className={`vp-pop vp-set${shown ? ' is-sub' : ''}`} role="group" aria-label={t('vp.settings')} onKeyDown={onPopKey}>
        {body}
      </div>
    )
  }
  const frame = `vt-sheet vt-menu is-${p.variant}${shown ? ' is-sub' : ''}${shown && CLEAR_PAGES.includes(shown) ? ' is-clear' : ''}`
  return (
    <Sheet open={p.open} onClose={close} title={shown ? pageTitle[shown] : t('settings.title')} inline={p.inline || p.variant === 'panel'} className={frame}>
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
