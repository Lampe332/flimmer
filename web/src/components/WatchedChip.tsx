import { useEffect, useRef, useState } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { useI18n } from '../i18n'
import { api, type Item, type Recommendations } from '../lib/api'
import { resumeTarget, useMarkTitle, useProgress } from '../lib/progress'
import Icon from './Icon'

/** Only with a mouse: on touch a card has no hover, the title page keeps its own "watched" button. */
const FINE = typeof matchMedia === 'function' && matchMedia('(hover: hover) and (pointer: fine)').matches
const REDUCED = typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches

/** Drops a title from the cached "For you" and "liked, not watched yet" rows at once; the server leaves it out of its next answer too. */
function dropFromForYou(qc: ReturnType<typeof useQueryClient>, item: Item) {
  qc.setQueriesData<Recommendations>({ queryKey: ['recommendations'] }, (old) =>
    old && {
      ...old,
      rows: old.rows.map((r) =>
        r.kind === 'for_you' || r.kind === 'liked_unwatched' ? { ...r, items: r.items.filter((i) => !(i.id === item.id && i.type === item.type)) } : r,
      ),
    },
  )
}

/**
 * Small round "watched" toggle in the top left of a card, shown on hover. A movie is marked as finished, a show as a
 * whole (every aired episode, like the title page's button). In the "For you" row the card fades out right away.
 */
export default function WatchedChip({ item }: { item: Item }) {
  if (!FINE) return null
  return <Chip item={item} />
}

function Chip({ item }: { item: Item }) {
  const ref = useRef<HTMLButtonElement>(null)
  // the state is read only once the pointer (or focus) reaches the card: a shelf of cards asks for nothing
  const [armed, setArmed] = useState(false)
  useEffect(() => {
    const card = ref.current?.parentElement
    if (!card || armed) return
    const arm = () => setArmed(true)
    card.addEventListener('pointerenter', arm)
    card.addEventListener('focusin', arm)
    return () => {
      card.removeEventListener('pointerenter', arm)
      card.removeEventListener('focusin', arm)
    }
  }, [armed])
  const qc = useQueryClient()
  const { t } = useI18n()
  const progress = useProgress(item.type, item.id, armed)
  const detail = useQuery({
    queryKey: ['title', item.type, item.id],
    queryFn: () => api.title(item.type, item.id),
    enabled: armed && item.type === 'tv',
  })
  const mark = useMarkTitle(item.type, item.id)
  const rows = progress.data ?? []
  const anySeen = rows.some((r) => r.finished)
  const stored = item.type === 'movie' ? anySeen : anySeen && !!detail.data && !resumeTarget(rows, detail.data.seasons)
  // while the mark is on its way the chip already shows where it is going
  const moving = mark.isPending || (mark.isSuccess && progress.isFetching)
  const seen = moving && mark.variables ? mark.variables.watched : stored

  const toggle = () => {
    const watched = !seen
    mark.mutate(
      { watched, meta: { item } },
      { onSettled: () => void qc.invalidateQueries({ queryKey: ['recommendations'] }) },
    )
    if (!watched) return
    const card = ref.current?.closest<HTMLElement>('.card')
    if (!card?.closest('[data-reco]') || REDUCED) return dropFromForYou(qc, item)
    card.style.pointerEvents = 'none'
    card
      .animate(
        [
          { opacity: 1, transform: 'scale(1)' },
          { opacity: 0, transform: 'scale(0.94)' },
        ],
        { duration: 240, easing: 'cubic-bezier(0.25, 1, 0.5, 1)', fill: 'forwards' },
      )
      .finished.then(() => dropFromForYou(qc, item), () => dropFromForYou(qc, item))
  }

  return (
    <button
      ref={ref}
      type="button"
      className={`seen-chip${seen ? ' is-seen' : ''}`}
      aria-pressed={seen}
      aria-label={t(seen ? 'mark.removeLabel' : 'mark.addLabel', { title: item.title })}
      title={t(seen ? 'mark.unwatched' : 'mark.watched')}
      data-preview-hold=""
      onClick={(e) => {
        e.preventDefault()
        e.stopPropagation()
        // the second click of a double click would undo the first one: one press, one change
        if (e.detail < 2) toggle()
      }}
    >
      <Icon name="check" size={16} stroke={2.4} />
    </button>
  )
}
