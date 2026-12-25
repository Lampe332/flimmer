import { useState } from 'react'
import { useI18n } from '../../i18n'
import { locale } from '../../lib/format'
import { level, PARTS, weekdayNames } from './calc'

type Props = { grid: number[][]; fmt: (s: number) => string }

/** Weekday × part of the day, coloured by watch time. Approximate: the history only knows when a session ended. */
export default function WhenGrid({ grid, fmt }: Props) {
  const { t } = useI18n()
  const [hover, setHover] = useState<[number, number] | null>(null)
  const loc = locale()
  const short = weekdayNames(loc, 'short')
  const long = weekdayNames(loc, 'long')
  let max = 0
  let top: [number, number] | null = null
  for (let wd = 0; wd < grid.length; wd++) {
    for (let p = 0; p < 4; p++) {
      const s = grid[wd]![p]!
      if (s > max) {
        max = s
        top = [wd, p]
      }
    }
  }
  const name = (c: [number, number]) => `${long[c[0]]}, ${t(`hstat.${PARTS[c[1]]!}`)}`
  const shown: [number, number] | null = hover ?? top

  return (
    <section className="hs-when">
      <h2>{t('liste.when')}</h2>
      <div className="wg" role="img" aria-label={top ? t('hstat.whenTop', { slot: name(top) }) : t('hstat.nothing')} onPointerLeave={() => setHover(null)}>
        <span />
        {PARTS.map((p) => (
          <span key={p} className="wg-part">
            {t(`hstat.${p}`)}
          </span>
        ))}
        {grid.map((row, wd) => (
          <div key={wd} className="wg-row">
            <span className="wg-wd">{short[wd]}</span>
            {row.map((s, p) => (
              <span
                key={p}
                className="wg-cell"
                data-l={level(s, max)}
                data-wd={wd}
                data-part={p}
                data-s={Math.round(s)}
                data-on={(shown && shown[0] === wd && shown[1] === p) || undefined}
                onPointerEnter={() => setHover([wd, p])}
              />
            ))}
          </div>
        ))}
      </div>
      <p className="hm-read">
        {shown ? (
          <>
            <span>{hover ? name(shown) : t('hstat.whenTop', { slot: name(shown) })}</span>
            <b>{grid[shown[0]]![shown[1]]! > 0 ? fmt(grid[shown[0]]![shown[1]]!) : t('hstat.nothing')}</b>
          </>
        ) : (
          t('hstat.nothing')
        )}
      </p>
      <p className="hs-note">{t('hstat.whenNote')}</p>
    </section>
  )
}
