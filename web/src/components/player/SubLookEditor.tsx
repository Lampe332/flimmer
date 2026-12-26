/** Every part of the subtitle look, for the settings and the player's own menu alike. */
import { useId, type CSSProperties, type ReactNode } from 'react'
import { useI18n } from '../../i18n'
import { getPrefs, setPrefs, usePrefs } from '../../lib/prefs'
import { SUB_DEFAULT, SUB_FONTS, SUB_PALETTE, SUB_PRESETS, SUB_RANGE, type SubFont, type SubLook, type SubPreset } from '../../lib/subLook'
import Icon from '../Icon'
import '../../sub-look.css'

const set = (patch: Partial<SubLook>) => setPrefs({ subLook: { ...getPrefs().subLook, ...patch } })
const COLOR_NAMES = ['white', 'black', 'gray', 'yellow', 'cyan', 'pink', 'purple', 'lime'] as const
const PRESETS = Object.keys(SUB_PRESETS) as SubPreset[]

function Field({ label, htmlFor, value, children }: { label: string; htmlFor?: string; value?: string; children: ReactNode }) {
  return (
    <div className="sl-field">
      {htmlFor ? <label className="sl-label" htmlFor={htmlFor}>{label}</label> : <span className="sl-label">{label}</span>}
      <div className="sl-control">{children}</div>
      {value !== undefined && <output className="sl-value">{value}</output>}
    </div>
  )
}

function Slider({ of, label, unit = '' }: { of: keyof typeof SUB_RANGE; label: string; unit?: string }) {
  const id = useId()
  const value = usePrefs().subLook[of]
  const [min, max, step] = SUB_RANGE[of]
  return (
    <Field label={label} htmlFor={id} value={`${value}${unit}`}>
      <input id={id} type="range" min={min} max={max} step={step} value={value} aria-valuetext={`${value}${unit}`}
        style={{ '--p': `${((value - min) / (max - min)) * 100}%` } as CSSProperties}
        onChange={(e) => set({ [of]: Number(e.target.value) })} />
    </Field>
  )
}

function Color({ of, label }: { of: 'color' | 'bgColor' | 'outlineColor' | 'shadowColor'; label: string }) {
  const { t } = useI18n()
  const value = usePrefs().subLook[of]
  const own = !(SUB_PALETTE as readonly string[]).includes(value)
  return (
    <Field label={label}>
      <div className="sl-colors" role="group" aria-label={label}>
        {SUB_PALETTE.map((c, i) => {
          const name = t(`sub.${COLOR_NAMES[i]!}`)
          return <button key={c} type="button" className="sl-dot" style={{ background: c }} aria-pressed={c === value} aria-label={name} title={name} onClick={() => set({ [of]: c })} />
        })}
        <label className={`sl-dot sl-own${own ? ' is-on' : ''}`} title={t('sub.ownColor')} style={own ? { background: value } : undefined}>
          <input type="color" value={value} aria-label={`${label}: ${t('sub.ownColor')}`} onChange={(e) => set({ [of]: e.target.value })} />
        </label>
      </div>
    </Field>
  )
}

export default function SubLookEditor() {
  const { t } = useI18n()
  const look = usePrefs().subLook
  const font = useId()
  const same = (patch: Partial<SubLook>) => Object.entries(patch).every(([k, v]) => look[k as keyof SubLook] === v)
  return (
    <div className="sl">
      <div className="sl-presets" role="group" aria-label={t('sub.presets')}>
        {PRESETS.map((p) => (
          <button key={p} type="button" className="sl-preset" aria-pressed={same(SUB_PRESETS[p])} onClick={() => set(SUB_PRESETS[p])}>
            {t(`sub.preset.${p}`)}
          </button>
        ))}
      </div>
      <section className="sl-group" aria-label={t('sub.text')}>
        <h4>{t('sub.text')}</h4>
        <Slider of="size" label={t('m.subSize')} unit=" %" />
        <Slider of="bottom" label={t('sub.bottom')} unit=" %" />
        <Field label={t('sub.font')} htmlFor={font}>
          <span className="select">
            <select id={font} value={look.font} onChange={(e) => set({ font: e.target.value as SubFont })}>
              {SUB_FONTS.map((f) => <option key={f} value={f}>{t(`sub.font.${f}`)}</option>)}
            </select>
            <Icon name="down" size={14} />
          </span>
          <button type="button" className="sl-preset sl-bold" aria-pressed={look.bold} onClick={() => set({ bold: !look.bold })}>{t('sub.bold')}</button>
        </Field>
        <Color of="color" label={t('sub.color')} />
      </section>
      <section className="sl-group" aria-label={t('m.subBg')}>
        <h4>{t('m.subBg')}</h4>
        <Slider of="bgOpacity" label={t('sub.opacity')} unit=" %" />
        {look.bgOpacity > 0 && <Color of="bgColor" label={t('sub.color')} />}
      </section>
      <section className="sl-group" aria-label={t('sub.outline')}>
        <h4>{t('sub.outline')}</h4>
        <Slider of="outline" label={t('sub.width')} />
        {look.outline > 0 && <Color of="outlineColor" label={t('sub.color')} />}
      </section>
      <section className="sl-group" aria-label={t('sub.shadow')}>
        <h4>{t('sub.shadow')}</h4>
        <Slider of="shadow" label={t('sub.width')} />
        {look.shadow > 0 && <Slider of="shadowOpacity" label={t('sub.opacity')} unit=" %" />}
        {look.shadow > 0 && <Color of="shadowColor" label={t('sub.color')} />}
      </section>
      <button type="button" className="sl-reset" disabled={same(SUB_DEFAULT)} onClick={() => set(SUB_DEFAULT)}>
        <Icon name="refresh" size={15} />{t('sub.reset')}
      </button>
    </div>
  )
}
