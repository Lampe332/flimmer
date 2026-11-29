import { useI18n } from '../../i18n'
import Icon from '../Icon'
import { qualityKey, type SourceItem } from './SourceList'

/** Desktop player deck: the running source in one line; a click opens the source card's list next to it. */
export default function SourceChip({ playing }: { playing: SourceItem | null }) {
  const { t } = useI18n()
  const h = playing ? (playing.kind === 'stream' ? playing.r.max_height : playing.r.release.height) : null
  const q = qualityKey(h ?? null)
  const name = playing ? (playing.kind === 'stream' ? playing.r.name : playing.r.name.replace(/[._]+/g, ' ')) : null

  const open = () => {
    const card = document.querySelector<HTMLElement>('.player-page .srcc')
    if (!card) return
    const toggle = card.querySelector<HTMLButtonElement>('.srcc-toggle')
    if (toggle && toggle.getAttribute('aria-expanded') !== 'true') toggle.click()
    const calm = window.matchMedia('(prefers-reduced-motion: reduce)').matches
    card.scrollIntoView({ behavior: calm ? 'auto' : 'smooth', block: 'nearest' })
    requestAnimationFrame(() => (card.querySelector<HTMLElement>('.srow-main') ?? toggle)?.focus({ preventScroll: true }))
  }

  return (
    <button type="button" className="player-chip" onClick={open} title={name ?? undefined}>
      {playing && <span className="qb">{q ? t(q) : t('scan.unknownQuality')}</span>}
      <span className="player-chip-text">
        {name && <span className="player-chip-name">{name}</span>}
        <span className="player-chip-act">{t('player.switchSource')}</span>
      </span>
      <Icon name="layers" size={16} />
    </button>
  )
}
