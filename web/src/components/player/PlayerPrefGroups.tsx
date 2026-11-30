/** Settings › Playback: how the player is operated (seek step, wheel, controls), speed and resume, skip buttons. */
import type { ReactNode } from 'react'
import { useI18n } from '../../i18n'
import {
  HIDE_CONTROLS,
  RESUME_BACKS,
  SEEK_STEPS,
  SPEEDS,
  STILL_WATCHING,
  SUB_BGS,
  SUB_COLORS,
  SUB_SIZES,
  WHEEL_MODES,
  setPrefs,
  usePrefs,
  type SubBg,
  type SubColor,
  type SubSize,
  type WheelMode,
} from '../../lib/prefs'
import { useFinePointer } from '../../lib/platform'
import { PrefRow, Segmented, Toggle } from '../Controls'
import Icon from '../Icon'
import { speedLabel } from './PlayerSettings'

function Group({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="set-card pref-card pref-group" aria-label={title}>
      <h3 className="pref-group-title">{title}</h3>
      {children}
    </section>
  )
}

const WHEEL_LABEL = { off: 'pref.wheelOff', volume: 'pref.wheelVolume', seek: 'pref.wheelSeek' } as const
const SIZE_LABEL = { s: 'm.sizeS', m: 'm.sizeM', l: 'm.sizeL', xl: 'm.sizeXl' } as const
const BG_LABEL = { none: 'm.bgNone', dim: 'm.bgDim', solid: 'm.bgSolid' } as const
const COLOR_LABEL = { white: 'pref.colorWhite', yellow: 'pref.colorYellow' } as const

/** Sources: ad-free sites first on a tie (sits under the scan settings' tie order). */
export function NoAdsToggle() {
  const { t } = useI18n()
  const { preferNoAds } = usePrefs()
  return <Toggle label={t('pref.noAds')} hint={t('pref.noAdsHint')} checked={preferNoAds} onChange={(v) => setPrefs({ preferNoAds: v })} />
}

export default function PlayerPrefGroups() {
  const { t } = useI18n()
  const p = usePrefs()
  // wheel and media keys need a mouse and a PC keyboard; on touch they would be switches without effect
  const fine = useFinePointer()
  const sec = (n: number) => t('pref.secShort', { n })
  return (
    <>
      <Group title={t('pref.grpControls')}>
        <PrefRow label={t('pref.seekStep')} hint={t('pref.seekStepHint')}>
          <Segmented<number>
            label={t('pref.seekStep')}
            value={p.seekStep}
            options={SEEK_STEPS.map((n) => ({ id: n, label: sec(n) }))}
            onChange={(seekStep) => setPrefs({ seekStep })}
          />
        </PrefRow>
        {fine && (
          <PrefRow label={t('pref.wheel')} hint={t('pref.wheelHint')}>
            <Segmented<WheelMode>
              label={t('pref.wheel')}
              value={p.wheel}
              options={WHEEL_MODES.map((m) => ({ id: m, label: t(WHEEL_LABEL[m]) }))}
              onChange={(wheel) => setPrefs({ wheel })}
            />
          </PrefRow>
        )}
        <PrefRow label={t('pref.hideControls')} hint={t('pref.hideControlsHint')}>
          <Segmented<number>
            label={t('pref.hideControls')}
            value={p.hideControls}
            options={HIDE_CONTROLS.map((n) => ({ id: n, label: n === 0 ? t('pref.hideStandard') : sec(n) }))}
            onChange={(hideControls) => setPrefs({ hideControls })}
          />
        </PrefRow>
        {fine && <Toggle label={t('pref.mediaKeys')} hint={t('pref.mediaKeysHint')} checked={p.mediaKeys} onChange={(mediaKeys) => setPrefs({ mediaKeys })} />}
        {!fine && <Toggle label={t('pref.swipe')} hint={t('pref.swipeHint')} checked={p.swipeGestures} onChange={(swipeGestures) => setPrefs({ swipeGestures })} />}
      </Group>
      <Group title={t('pref.grpSubStyle')}>
        <p className="pref-sub-preview" aria-hidden="true" data-size={p.subSize} data-bg={p.subBg} data-color={p.subColor} data-edge={p.subEdge ? 'on' : 'off'}>
          <span>{t('pref.subPreview')}</span>
        </p>
        <PrefRow label={t('pref.subSize')}>
          <Segmented<SubSize> label={t('pref.subSize')} value={p.subSize} options={SUB_SIZES.map((v) => ({ id: v, label: t(SIZE_LABEL[v]) }))} onChange={(subSize) => setPrefs({ subSize })} />
        </PrefRow>
        <PrefRow label={t('pref.subBg')}>
          <Segmented<SubBg> label={t('pref.subBg')} value={p.subBg} options={SUB_BGS.map((v) => ({ id: v, label: t(BG_LABEL[v]) }))} onChange={(subBg) => setPrefs({ subBg })} />
        </PrefRow>
        <PrefRow label={t('pref.subColor')}>
          <Segmented<SubColor> label={t('pref.subColor')} value={p.subColor} options={SUB_COLORS.map((v) => ({ id: v, label: t(COLOR_LABEL[v]) }))} onChange={(subColor) => setPrefs({ subColor })} />
        </PrefRow>
        <Toggle label={t('pref.subEdge')} hint={t('pref.subEdgeHint')} checked={p.subEdge} onChange={(subEdge) => setPrefs({ subEdge })} />
      </Group>
      <Group title={t('pref.grpFlow')}>
        <PrefRow label={t('pref.speed')} hint={t('pref.speedHint')} htmlFor="pref-speed">
          <span className="select">
            <select id="pref-speed" value={p.speed} onChange={(e) => setPrefs({ speed: Number(e.target.value) })}>
              {SPEEDS.map((v) => (
                <option key={v} value={v}>
                  {speedLabel(v)}
                </option>
              ))}
            </select>
            <Icon name="down" size={14} />
          </span>
        </PrefRow>
        <Toggle label={t('pref.vivid')} hint={t('pref.vividHint')} checked={p.vivid} onChange={(vivid) => setPrefs({ vivid })} />
        <PrefRow label={t('pref.resumeBack')} hint={t('pref.resumeBackHint')}>
          <Segmented<number>
            label={t('pref.resumeBack')}
            value={p.resumeBack}
            options={RESUME_BACKS.map((n) => ({ id: n, label: n === 0 ? t('pref.optOff') : sec(n) }))}
            onChange={(resumeBack) => setPrefs({ resumeBack })}
          />
        </PrefRow>
        <PrefRow label={t('pref.stillWatching')} hint={t('pref.stillWatchingHint')} htmlFor="pref-still">
          <span className="select">
            <select id="pref-still" value={p.stillWatching} onChange={(e) => setPrefs({ stillWatching: Number(e.target.value) })}>
              {STILL_WATCHING.map((n) => (
                <option key={n} value={n}>
                  {n === 0 ? t('pref.optOff') : t('pref.stillAfter', { n })}
                </option>
              ))}
            </select>
            <Icon name="down" size={14} />
          </span>
        </PrefRow>
      </Group>
      <Group title={t('pref.grpSkip')}>
        <p className="field-hint pref-group-note">{t('pref.skipHint')}</p>
        <Toggle label={t('pref.skipIntro')} checked={p.skipIntro} onChange={(skipIntro) => setPrefs({ skipIntro })} />
        <Toggle label={t('pref.skipRecap')} checked={p.skipRecap} onChange={(skipRecap) => setPrefs({ skipRecap })} />
        <Toggle label={t('pref.skipCredits')} checked={p.skipCredits} onChange={(skipCredits) => setPrefs({ skipCredits })} />
      </Group>
    </>
  )
}
