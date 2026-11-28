import { useEffect, useRef } from 'react'
import { useI18n } from '../i18n'
import type { Season } from '../lib/api'

type Props = { seasons: Season[]; value: number; onChange: (n: number) => void }

export default function SeasonTabs({ seasons, value, onChange }: Props) {
  const { t } = useI18n()
  const ref = useRef<HTMLDivElement>(null)
  // Numbered seasons first, specials (season 0) as the last tab.
  const ordered = [...seasons.filter((s) => s.season_number >= 1), ...seasons.filter((s) => s.season_number < 1)]

  // Keep the chosen tab in view when the row scrolls sideways (only this row moves, never the page).
  useEffect(() => {
    const box = ref.current
    if (!box) return
    // Measured on screen, so it holds whatever the row is positioned against; again once the row has its size.
    const show = () => {
      const tab = box.querySelector<HTMLElement>('[aria-selected="true"]')
      if (!tab || !box.clientWidth) return
      const b = box.getBoundingClientRect()
      const r = tab.getBoundingClientRect()
      if (r.left < b.left || r.right > b.right) {
        box.scrollLeft = Math.max(0, box.scrollLeft + r.left - b.left - (box.clientWidth - r.width) / 2)
      }
    }
    show()
    const ro = new ResizeObserver(show)
    ro.observe(box)
    return () => ro.disconnect()
  }, [value, seasons.length])

  return (
    <div ref={ref} className="tabs season-tabs" role="tablist" aria-label={t('season.pick')}>
      {ordered.map((s) => (
        <button
          key={s.season_number}
          type="button"
          role="tab"
          className="tab"
          aria-selected={s.season_number === value}
          onClick={() => onChange(s.season_number)}
        >
          {s.name}
          <span className="tab-count">{s.episode_count}</span>
        </button>
      ))}
    </div>
  )
}
