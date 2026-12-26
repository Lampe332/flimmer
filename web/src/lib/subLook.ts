import type { CSSProperties } from 'react'

/** How subtitles look, every part on its own. Sizes are steps or percent, colours `#rrggbb`. */
export interface SubLook {
  /** Percent of the size that fits the player's box. */
  size: number
  font: SubFont
  bold: boolean
  color: string
  bgColor: string
  /** 0 = no box behind the text. */
  bgOpacity: number
  /** 0..5 */
  outline: number
  outlineColor: string
  /** 0..5 */
  shadow: number
  shadowColor: string
  shadowOpacity: number
  /** Distance from the lower edge, percent of the picture's height. */
  bottom: number
}

const FONTS = {
  app: 'var(--body)',
  sans: "Arial, 'Noto Sans', sans-serif",
  round: "'Trebuchet MS', Verdana, sans-serif",
  serif: "Georgia, 'Noto Serif', serif",
  mono: "Consolas, 'Roboto Mono', monospace",
} as const
export type SubFont = keyof typeof FONTS
export const SUB_FONTS = Object.keys(FONTS) as SubFont[]
export const SUB_PALETTE = ['#ffffff', '#000000', '#808080', '#ffd700', '#00ffff', '#ff69b4', '#9370db', '#00ff00'] as const

/** The ranges of the sliders; `clean` holds stored values to the same ones. */
export const SUB_RANGE = {
  size: [50, 250, 10],
  bgOpacity: [0, 100, 5],
  outline: [0, 5, 1],
  shadow: [0, 5, 1],
  shadowOpacity: [0, 100, 5],
  bottom: [0, 85, 1],
} as const

export const SUB_DEFAULT: SubLook = {
  size: 100, font: 'app', bold: false, color: '#ffffff',
  bgColor: '#000000', bgOpacity: 60,
  outline: 0, outlineColor: '#000000',
  shadow: 0, shadowColor: '#000000', shadowOpacity: 80,
  bottom: 5,
}
/** Whole looks for one click; size and place stay as they are. */
export const SUB_PRESETS = {
  box: { font: 'app', bold: false, color: '#ffffff', bgColor: '#000000', bgOpacity: 60, outline: 0, shadow: 0 },
  outline: { font: 'app', bold: true, color: '#ffffff', bgOpacity: 0, outline: 2, outlineColor: '#000000', shadow: 1, shadowColor: '#000000', shadowOpacity: 60 },
  yellow: { font: 'sans', bold: true, color: '#ffd700', bgOpacity: 0, outline: 2, outlineColor: '#000000', shadow: 0 },
  soft: { font: 'app', bold: false, color: '#ffffff', bgOpacity: 0, outline: 0, shadow: 2, shadowColor: '#000000', shadowOpacity: 95 },
} satisfies Record<string, Partial<SubLook>>
export type SubPreset = keyof typeof SUB_PRESETS

const HEX = /^#[0-9a-f]{6}$/i

/** Stored values field by field. Without a look of its own, the four settings from before 1.4 become one. */
export function cleanSubLook(raw: unknown, old: Record<string, unknown> = {}): SubLook {
  const base: SubLook = { ...SUB_DEFAULT }
  if (!raw || typeof raw !== 'object') {
    base.size = { s: 80, m: 100, l: 130, xl: 160 }[String(old.subSize)] ?? 100
    if (old.subBg === 'none') Object.assign(base, { bgOpacity: 0, shadow: 2, shadowOpacity: 95 })
    if (old.subBg === 'solid') base.bgOpacity = 100
    if (old.subColor === 'yellow') base.color = '#ffe14d'
    if (old.subEdge === true) base.outline = 1
    return base
  }
  const r = raw as Record<string, unknown>
  const num = (k: keyof typeof SUB_RANGE) => {
    const v = r[k]
    const [min, max] = SUB_RANGE[k]
    return typeof v === 'number' && Number.isFinite(v) ? Math.round(Math.min(max, Math.max(min, v))) : base[k]
  }
  const hex = (k: 'color' | 'bgColor' | 'outlineColor' | 'shadowColor') => (HEX.test(String(r[k])) ? String(r[k]).toLowerCase() : base[k])
  return {
    size: num('size'),
    font: SUB_FONTS.includes(r.font as SubFont) ? (r.font as SubFont) : base.font,
    bold: r.bold === true,
    color: hex('color'),
    bgColor: hex('bgColor'),
    bgOpacity: num('bgOpacity'),
    outline: num('outline'),
    outlineColor: hex('outlineColor'),
    shadow: num('shadow'),
    shadowColor: hex('shadowColor'),
    shadowOpacity: num('shadowOpacity'),
    bottom: num('bottom'),
  }
}

const rgba = (hex: string, percent: number) =>
  `rgb(${[1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16)).join(' ')} / ${percent / 100})`

/** The look as CSS variables; the stylesheet of the player and both previews read the same ones. */
export function subLookVars(l: SubLook): CSSProperties {
  const layers: string[] = []
  if (l.outline) {
    // a ring of hard copies: sixteen are enough that no step shows at the thickest one
    const w = l.outline * 0.028
    for (let i = 0; i < 16; i++) {
      const a = (i / 16) * 2 * Math.PI
      layers.push(`${(Math.cos(a) * w).toFixed(3)}em ${(Math.sin(a) * w).toFixed(3)}em 0 ${l.outlineColor}`)
    }
  }
  if (l.shadow) {
    const c = rgba(l.shadowColor, l.shadowOpacity)
    const d = l.shadow * 0.03 + l.outline * 0.028
    layers.push(`${d.toFixed(3)}em ${d.toFixed(3)}em ${(l.shadow * 0.04).toFixed(3)}em ${c}`, `0 0 ${(l.shadow * 0.07).toFixed(3)}em ${c}`)
  }
  return {
    '--sub-scale': l.size / 100,
    '--sub-font': FONTS[l.font],
    '--sub-weight': l.bold ? 700 : 500,
    '--sub-color': l.color,
    '--sub-bg': l.bgOpacity ? rgba(l.bgColor, l.bgOpacity) : 'transparent',
    '--sub-shadow': layers.join(', ') || 'none',
    '--sub-bottom': l.bottom,
  } as CSSProperties
}
