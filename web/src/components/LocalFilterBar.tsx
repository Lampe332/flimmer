import { useMemo, useState, type MouseEvent, type ReactNode } from 'react'
import { useI18n } from '../i18n'
import { SORTS, STATUSES, type applyFilter, type Filter, type Row, type Sort, type Status } from '../lib/localFilter'
import { Segmented } from './Controls'
import Icon, { type IconName } from './Icon'
import LocalTagDialog from './LocalTagDialog'

const TEXT = {
  de: {
    status: { all: 'Alle', new: 'Neu', started: 'Angefangen', done: 'Gesehen', fav: 'Favoriten' },
    sort: { recent: 'Zuletzt gesehen', name: 'Name', newest: 'Neueste', rating: 'Bewertung' },
    search: 'Titel, Studio, Genre, Jahr', searchIn: 'Suchen in', clear: 'Suche leeren', studio: 'Studio', studios: 'Alle Studios',
    order: 'Sortieren', random: 'Zufällig', randomHint: 'Öffnet einen zufälligen Treffer', tagsHint: 'Tags einschließen oder blockieren', without: 'Ohne',
    active: 'Aktive Filter', remove: 'Filter entfernen', reset: 'Alle Filter löschen', quote: '„“',
  },
  en: {
    status: { all: 'All', new: 'New', started: 'Started', done: 'Watched', fav: 'Favourites' },
    sort: { recent: 'Recently watched', name: 'Name', newest: 'Newest', rating: 'Rating' },
    search: 'Title, studio, genre, year', searchIn: 'Search in', clear: 'Clear search', studio: 'Studio', studios: 'All studios',
    order: 'Sort', random: 'Random', randomHint: 'Opens a random result', tagsHint: 'Include or block tags', without: 'No',
    active: 'Active filters', remove: 'Remove filter', reset: 'Clear all filters', quote: '“”',
  },
}
export function useFilterText() {
  const { lang } = useI18n()
  return TEXT[lang === 'de' ? 'de' : 'en']
}

type Result = ReturnType<typeof applyFilter>
type Change = (patch: Partial<Filter>) => void

function Pick(p: { icon: IconName; label: string; value: string; onChange: (value: string) => void; children: ReactNode }) {
  return (
    <div className="lf-pick">
      <Icon name={p.icon} size={17} />
      <select aria-label={p.label} value={p.value} onChange={(e) => p.onChange(e.target.value)}>{p.children}</select>
      <Icon name="down" size={15} />
    </div>
  )
}

export default function LocalFilterBar(p: { name: string; rows: Row[]; filter: Filter; result: Result; onChange: Change; onRandom: () => void }) {
  const text = useFilterText()
  const { filter, result, onChange } = p
  const [open, setOpen] = useState(false)
  const studios = useMemo(() => [...new Set(p.rows.flatMap((row) => row.studios))].sort((a, b) => a.localeCompare(b)), [p.rows])
  const answers = filter.tags.length + filter.block.length

  return (
    <>
      <div className="lf-bar" role="search" aria-label={`${text.searchIn} ${p.name}`}>
        <div className="lf-search">
          <Icon name="search" size={18} />
          <input
            type="search"
            value={filter.q}
            placeholder={text.search}
            aria-label={`${text.searchIn} ${p.name}`}
            autoComplete="off"
            spellCheck={false}
            onChange={(e) => onChange({ q: e.target.value })}
            onKeyDown={(e) => {
              if (e.key !== 'Escape' || !filter.q) return
              e.preventDefault()
              e.stopPropagation()
              onChange({ q: '' })
            }}
          />
          {filter.q && (
            <button
              type="button"
              aria-label={text.clear}
              title={text.clear}
              onClick={(e) => {
                e.currentTarget.parentElement?.querySelector('input')?.focus()
                onChange({ q: '' })
              }}
            >
              <Icon name="close" size={15} />
            </button>
          )}
        </div>
        <Segmented<Status>
          label="Status"
          value={filter.status}
          options={STATUSES.map((id) => ({ id, label: text.status[id], count: result.status[id] }))}
          onChange={(status) => onChange({ status })}
        />
        <button type="button" className={`lf-random lf-tagbtn${answers ? ' is-on' : ''}`} title={text.tagsHint} aria-haspopup="dialog" onClick={() => setOpen(true)}>
          <svg width={18} height={18} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.9} strokeLinejoin="round" aria-hidden="true">
            <path d="M3.5 5v6.2a2 2 0 0 0 .6 1.4l7.3 7.3a2 2 0 0 0 2.8 0l5.7-5.7a2 2 0 0 0 0-2.8l-7.3-7.3a2 2 0 0 0-1.4-.6H5A1.5 1.5 0 0 0 3.5 5Z" />
            <circle cx="8.2" cy="8.2" r="1.1" fill="currentColor" />
          </svg>
          Tags
          {answers > 0 && <span className="lf-badge">{answers}</span>}
        </button>
        <Pick icon="film" label={text.studio} value={filter.studio} onChange={(studio) => onChange({ studio })}>
          <option value="">{text.studios}</option>
          {studios.map((studio) => (
            <option key={studio} value={studio} disabled={!result.studios.get(studio) && studio !== filter.studio}>
              {studio} ({result.studios.get(studio) ?? 0})
            </option>
          ))}
        </Pick>
        <Pick icon="sliders" label={text.order} value={filter.sort} onChange={(sort) => onChange({ sort: sort as Sort })}>
          {SORTS.map((id) => <option key={id} value={id}>{text.sort[id]}</option>)}
        </Pick>
        <button type="button" className="lf-random" title={text.randomHint} disabled={!result.hits.length} onClick={p.onRandom}>
          <svg width={18} height={18} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.9} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <path d="M3 7h3.2a4 4 0 0 1 3.3 1.8l4.4 6.4a4 4 0 0 0 3.3 1.8H21M3 17h3.2a4 4 0 0 0 3.3-1.8l.6-.9M13.3 9.7l.6-.9A4 4 0 0 1 17.2 7H21M18.3 4.3 21 7l-2.7 2.7M18.3 14.3 21 17l-2.7 2.7" />
          </svg>
          {text.random}
        </button>
      </div>
      {open && (
        <LocalTagDialog
          rows={p.rows}
          filter={filter}
          onClose={() => setOpen(false)}
          onApply={onChange}
        />
      )}
    </>
  )
}

/** Every filter in use as its own chip, and one button for all of them. */
export function ActiveFilters({ filter, onChange, onReset }: { filter: Filter; onChange: Change; onReset: () => void }) {
  const text = useFilterText()
  const chips: [label: string, patch: Partial<Filter>, blocked?: true][] = []
  if (filter.q.trim()) chips.push([text.quote[0] + filter.q.trim() + text.quote[1], { q: '' }])
  if (filter.status !== 'all') chips.push([text.status[filter.status], { status: 'all' }])
  if (filter.studio) chips.push([filter.studio, { studio: '' }])
  for (const tag of filter.tags) chips.push([tag, { tags: filter.tags.filter((x) => x !== tag) }])
  for (const tag of filter.block) chips.push([`${text.without} ${tag}`, { block: filter.block.filter((x) => x !== tag) }, true])
  if (!chips.length) return null
  // the pressed chip is gone afterwards: with the keyboard you go on in the search field
  const then = (e: MouseEvent, run: () => void) => {
    run()
    if (e.detail === 0) document.querySelector<HTMLElement>('.lf-search input')?.focus({ preventScroll: true })
  }
  return (
    <>
      <ul className="lf-active" aria-label={text.active}>
        {chips.map(([label, patch, blocked]) => (
          <li key={Object.keys(patch)[0] + label}>
            <button type="button" className={blocked && 'is-block'} aria-label={`${text.remove}: ${label}`} onClick={(e) => then(e, () => onChange(patch))}>
              <span>{label}</span>
              <Icon name="close" size={13} />
            </button>
          </li>
        ))}
      </ul>
      <button type="button" className="lf-reset" onClick={(e) => then(e, onReset)}>{text.reset}</button>
    </>
  )
}
