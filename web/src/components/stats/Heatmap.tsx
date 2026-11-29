import { useState, type PointerEvent } from 'react'
import { useI18n } from '../../i18n'
import { locale } from '../../lib/format'
import { addDays, dayStart, level, weekdayNames, weekdayOf } from './calc'

type Props = { from: number; now: number; days: Map<number, number>; fmt: (s: number) => string }

/** Watch time per day as a calendar: a month-style grid for short periods, GitHub-style week columns for a year and more. */
export default function Heatmap({ from, now, days, fmt }: Props) {
  const { t } = useI18n()
  const [hover, setHover] = useState<number | null>(null)
  const loc = locale()
  const start = dayStart(from)
  const today = dayStart(now)
  const cells: (number | null)[] = Array.from({ length: weekdayOf(start) }, () => null)
  for (let d = start; d <= today; d = addDays(d, 1)) cells.push(d)
  const weeks = Math.ceil(cells.length / 7)
  const calendar = weeks <= 6

  let max = 0
  let peak: number | null = null
  for (const d of cells) {
    const s = d === null ? 0 : (days.get(d) ?? 0)
    if (d !== null && s > max) {
      max = s
      peak = d
    }
  }
  const names = weekdayNames(loc, 'short')
  const long = new Intl.DateTimeFormat(loc, { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' })
  const monthF = new Intl.DateTimeFormat(loc, { month: 'short' })
  const shown = hover ?? peak

  const track = (e: PointerEvent<HTMLDivElement>) => {
    const d = (e.target as HTMLElement).dataset.day
    setHover(d ? Number(d) : null)
  }

  const cell = (d: number | null, n: number) => {
    if (d === null) return <span key={`p${n}`} className="hm-pad" />
    const s = days.get(d) ?? 0
    return (
      <span key={d} className="hm-cell" data-l={level(s, max)} data-day={d} data-s={Math.round(s)} data-on={d === shown || undefined}>
        {calendar && <i>{new Date(d).getDate()}</i>}
      </span>
    )
  }

  // month names over the week columns, where a month's first day falls
  const months: { col: number; label: string }[] = []
  if (!calendar) {
    for (let c = 0; c < weeks; c++) {
      const first = cells.slice(c * 7, c * 7 + 7).find((d) => d !== null && new Date(d).getDate() === 1)
      if (first) months.push({ col: c, label: monthF.format(first) })
    }
  }

  return (
    <div className="hs-card hs-heat">
      <div className="hs-card-head">
        <p className="hs-label">{t('hstat.calendar')}</p>
        <span className="hm-legend" aria-hidden="true">
          {t('hstat.less')}
          {[0, 1, 2, 3, 4].map((l) => (
            <span key={l} className="hm-cell" data-l={l} />
          ))}
          {t('hstat.more')}
        </span>
      </div>
      <div
        className={calendar ? 'hm hm-cal' : 'hm hm-year'}
        style={{ ['--weeks' as string]: weeks }}
        role="img"
        aria-label={peak !== null ? `${t('hstat.peakDay')}: ${long.format(peak)}, ${fmt(max)}` : t('hstat.nothing')}
        onPointerOver={track}
        onPointerLeave={() => setHover(null)}
      >
        {calendar ? (
          <>
            {names.map((w) => (
              <span key={w} className="hm-wd">
                {w}
              </span>
            ))}
            {cells.map(cell)}
          </>
        ) : (
          <>
            <div className="hm-months" aria-hidden="true">
              {months.map((m) => (
                <span key={m.col} style={{ gridColumn: `${m.col + 1} / span 3` }}>
                  {m.label}
                </span>
              ))}
            </div>
            <div className="hm-days" aria-hidden="true">
              {names.map((w, i) => (
                <span key={w}>{i % 2 === 0 ? w : ''}</span>
              ))}
            </div>
            <div className="hm-grid">{cells.map(cell)}</div>
          </>
        )}
      </div>
      <p className="hm-read" data-testid="hm-read">
        {shown === null ? (
          t('hstat.nothing')
        ) : (
          <>
            <span>{hover === null ? t('hstat.peakDay') : long.format(shown)}</span>
            <b>{hover === null ? long.format(shown) : (days.get(shown) ?? 0) > 0 ? fmt(days.get(shown) ?? 0) : t('hstat.nothing')}</b>
            {hover === null && <span>{fmt(max)}</span>}
          </>
        )}
      </p>
    </div>
  )
}
