import { useEffect, useRef } from 'react'
import { useI18n } from '../i18n'
import type { Season } from '../lib/api'
import { MenuButton } from './EpisodeList'
import Icon from './Icon'

type Props = { seasons: Season[]; value: number; onChange: (n: number) => void; menuFrom?: number }

/** A bar of seasons; from `menuFrom` seasons on a menu instead, a bar of twenty is no choice at a glance. */
export default function SeasonTabs({ seasons, value, onChange, menuFrom = Infinity }: Props) {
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
    // Fade the edge that has more tabs behind it, so a cut-off row reads as scrollable.
    const edges = () => {
      const max = box.scrollWidth - box.clientWidth
      box.toggleAttribute('data-more-start', box.scrollLeft > 2)
      box.toggleAttribute('data-more-end', box.scrollLeft < max - 2)
    }
    const both = () => {
      show()
      edges()
    }
    both()
    const ro = new ResizeObserver(both)
    ro.observe(box)
    box.addEventListener('scroll', edges, { passive: true })
    return () => {
      ro.disconnect()
      box.removeEventListener('scroll', edges)
    }
  }, [value, seasons.length])

  if (ordered.length >= menuFrom) {
    const cur = ordered.find((s) => s.season_number === value)
    return (
      <MenuButton
        className="tt-season"
        label={t('season.pick')}
        items={ordered.map((s) => ({
          key: String(s.season_number),
          label: s.name,
          note: t('titel.episodes', { n: s.episode_count }),
          checked: s.season_number === value,
          run: () => onChange(s.season_number),
        }))}
      >
        <span className="sr-only">{t('season.pick')}: </span>
        {cur?.name}
        <Icon name="down" size={18} />
      </MenuButton>
    )
  }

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
          <span className="sr-only">, </span>
          <span className="tab-count">{s.episode_count}</span>
        </button>
      ))}
    </div>
  )
}
