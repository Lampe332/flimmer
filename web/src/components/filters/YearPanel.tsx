import { useEffect, useRef, useState, type CSSProperties } from 'react'
import { useI18n } from '../../i18n'
import { DECADES, YEAR_MAX, YEAR_MIN, type Filters } from './useFilters'

type Span = Pick<Filters, 'yearFrom' | 'yearTo'>
type Props = Span & {
  /** `replace`: another step of the same drag, not a new step for Back. */
  onChange: (span: Span, replace: boolean) => void
}

/** Decades to tap and a span with two handles. A drag takes effect while the handle rests. */
export default function YearPanel({ yearFrom, yearTo, onChange }: Props) {
  const { t } = useI18n()
  const [low, setLow] = useState(yearFrom ?? YEAR_MIN)
  const [high, setHigh] = useState(yearTo ?? YEAR_MAX)
  const timer = useRef(0)
  const moved = useRef(false)
  useEffect(() => {
    setLow(yearFrom ?? YEAR_MIN)
    setHigh(yearTo ?? YEAR_MAX)
  }, [yearFrom, yearTo])
  const send = useRef(onChange)
  send.current = onChange
  useEffect(() => () => window.clearTimeout(timer.current), [])

  const drag = (a: number, b: number) => {
    setLow(a)
    setHigh(b)
    window.clearTimeout(timer.current)
    timer.current = window.setTimeout(() => {
      send.current({ yearFrom: a <= YEAR_MIN ? null : a, yearTo: b >= YEAR_MAX ? null : b }, moved.current)
      moved.current = true
    }, 220)
  }
  const pick = (from: number | null, to: number | null) => {
    window.clearTimeout(timer.current)
    moved.current = false
    // the same decade again releases it
    if (from === yearFrom && to === yearTo) onChange({ yearFrom: null, yearTo: null }, false)
    else onChange({ yearFrom: from, yearTo: to }, false)
  }
  const at = (n: number) => `${((Math.max(YEAR_MIN, n) - YEAR_MIN) / (YEAR_MAX - YEAR_MIN)) * 100}%`
  const last = DECADES[DECADES.length - 1]!

  return (
    <>
      <div className="sb-choice is-tiles">
        {DECADES.map((d) => (
          <button key={d} type="button" data-opt className="sb-opt" aria-pressed={yearFrom === d && yearTo === d + 9} onClick={() => pick(d, d + 9)}>
            {t('stoebern.decade', { n: d })}
          </button>
        ))}
        <button type="button" data-opt className="sb-opt" aria-pressed={yearFrom === null && yearTo === last - 1} onClick={() => pick(null, last - 1)}>
          {t('stoebern.older', { n: last })}
        </button>
      </div>
      <div className="sb-span">
        <output>{low <= YEAR_MIN ? t('stoebern.older', { n: YEAR_MIN }) : low}</output>
        <output>{high}</output>
      </div>
      <div className="sb-range" style={{ '--a': at(low), '--b': at(high) } as CSSProperties}>
        <input
          type="range"
          min={YEAR_MIN}
          max={YEAR_MAX}
          value={low}
          aria-label={t('stoebern.yearLow')}
          // both handles at the right end: the lower one has to stay reachable
          style={low > YEAR_MAX - 5 ? { zIndex: 2 } : undefined}
          onChange={(e) => drag(Math.min(Number(e.target.value), high), high)}
        />
        <input
          type="range"
          min={YEAR_MIN}
          max={YEAR_MAX}
          value={high}
          aria-label={t('stoebern.yearHigh')}
          onChange={(e) => drag(low, Math.max(Number(e.target.value), low))}
        />
      </div>
    </>
  )
}
