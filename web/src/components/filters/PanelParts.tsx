import { useI18n } from '../../i18n'
import type { MediaType } from '../../lib/api'
import { locale } from '../../lib/format'
import { useHits, type FilterState } from './useFilters'

type SegmentsProps<T> = { label: string; value: T; options: { value: T; label: string }[]; onPick: (value: T) => void }

/** Two or three choices side by side. */
export function Segments<T extends string | number | boolean | null>({ label, value, options, onPick }: SegmentsProps<T>) {
  return (
    <div className="sb-seg" role="group" aria-label={label}>
      {options.map((o) => (
        <button key={String(o.value)} type="button" data-opt aria-pressed={o.value === value} onClick={() => o.value !== value && onPick(o.value)}>
          {o.label}
        </button>
      ))}
    </div>
  )
}

/** TMDB stops counting just above this number. */
const COUNTED = 20_000

/** How many titles the selection finds; nothing while no filter is set. */
export function Hits({ type, f }: { type: MediaType; f: FilterState }) {
  const { t } = useI18n()
  const { n, busy } = useHits(type, f)
  return (
    <span className={`sb-hits${busy ? ' is-busy' : ''}`} role="status">
      {n !== null && t(n === 1 ? 'stoebern.hit' : n > COUNTED ? 'stoebern.hitsOver' : 'stoebern.hits', { n: Math.min(n, COUNTED).toLocaleString(locale()) })}
    </span>
  )
}

/** Last line of a panel that stays open: the count, and a way to clear just this filter. */
export function PanelFoot({ type, f, set, onReset }: { type: MediaType; f: FilterState; set: boolean; onReset: () => void }) {
  const { t } = useI18n()
  // not `disabled`: the focus would be lost after the press, and Escape with it
  return (
    <div className="sb-foot">
      <Hits type={type} f={f} />
      <button type="button" className="sb-reset" aria-disabled={!set} onClick={() => set && onReset()}>
        {t('stoebern.clear')}
      </button>
    </div>
  )
}
