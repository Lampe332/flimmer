import { useEffect, useRef, useState, type CSSProperties } from 'react'
import { useI18n } from '../../i18n'
import { locale } from '../../lib/format'
import Icon from '../Icon'
import { Segments } from './PanelParts'
import { RATINGS, VOTES, type Filters } from './useFilters'

type Value = Pick<Filters, 'ratingMin' | 'ratingMax' | 'votesMin'>
type Props = {
  value: Value
  /** `replace`: another step of the same drag, not a new step for Back. */
  onChange: (patch: Partial<Value>, replace: boolean) => void
}
const STEP = 0.5
const TOP = 10

/** Ratings: named steps to tap, a span from 0 to 10 with two handles, and how many votes stand behind it. */
export default function RatingPanel({ value, onChange }: Props) {
  const { t } = useI18n()
  const { ratingMin, ratingMax, votesMin } = value
  const [low, setLow] = useState(ratingMin ?? 0)
  const [high, setHigh] = useState(ratingMax ?? TOP)
  const timer = useRef(0)
  const moved = useRef(false)
  useEffect(() => {
    setLow(ratingMin ?? 0)
    setHigh(ratingMax ?? TOP)
  }, [ratingMin, ratingMax])
  const send = useRef(onChange)
  send.current = onChange
  useEffect(() => () => window.clearTimeout(timer.current), [])

  const num = (n: number) => n.toLocaleString(locale())
  const drag = (a: number, b: number) => {
    setLow(a)
    setHigh(b)
    window.clearTimeout(timer.current)
    timer.current = window.setTimeout(() => {
      send.current({ ratingMin: a || null, ratingMax: b >= TOP ? null : b }, moved.current)
      moved.current = true
    }, 220)
  }
  const pick = (patch: Partial<Value>) => {
    window.clearTimeout(timer.current)
    moved.current = false
    onChange(patch, false)
  }
  const fresh = () => {
    moved.current = false
  }

  return (
    <div className="sb-ui">
      <div className="sb-quick">
        {RATINGS.map((r) => {
          const on = ratingMin === r.from && ratingMax === null
          return (
            <button key={r.from} type="button" data-opt className="sb-opt" aria-pressed={on} onClick={() => pick({ ratingMin: on ? null : r.from, ratingMax: null })}>
              <span>{t(r.label)}</span>
              <small>
                <Icon name="star" size={14} />
                {t('stoebern.ratingFrom', { n: num(r.from) })}
              </small>
            </button>
          )
        })}
      </div>
      <div className="sb-span">
        <output>{num(low)}</output>
        <output>{num(high)}</output>
      </div>
      <div className="sb-range" style={{ '--a': `${low * 10}%`, '--b': `${high * 10}%` } as CSSProperties} onPointerDown={fresh}>
        <input
          type="range"
          min={0}
          max={TOP}
          step={STEP}
          value={low}
          aria-label={t('stoebern.ratingLow')}
          // both handles at the right end: the lower one has to stay reachable
          style={low > TOP - 1 ? { zIndex: 2 } : undefined}
          onChange={(e) => drag(Math.min(Number(e.target.value), high), high)}
        />
        <input
          type="range"
          min={0}
          max={TOP}
          step={STEP}
          value={high}
          aria-label={t('stoebern.ratingHigh')}
          onChange={(e) => drag(low, Math.max(Number(e.target.value), low, STEP))}
        />
      </div>
      <p className="sb-label">{t('stoebern.votes')}</p>
      <Segments
        label={t('stoebern.votes')}
        value={votesMin}
        options={[{ value: null, label: t('stoebern.votesAny') }, ...VOTES.map((n) => ({ value: n, label: t('stoebern.votesFrom', { n: num(n) }) }))]}
        onPick={(v) => pick({ votesMin: v })}
      />
    </div>
  )
}
