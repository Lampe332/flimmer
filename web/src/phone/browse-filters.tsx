import { useEffect, useRef, useState, type ReactNode } from 'react'
import Icon from '../components/Icon'
import GenrePanel from '../components/filters/GenrePanel'
import RatingPanel from '../components/filters/RatingPanel'
import Sheet, { SheetOption } from '../components/Sheet'
import { DECADES, LANGUAGES, languageName, NONE, ratingLabel, RUNTIMES, SORTS, useGenreList, useServiceList, votesLabel, YEAR_MAX, yearLabel, type Filters, type FilterState } from '../components/filters/useFilters'
import { useI18n } from '../i18n'
import type { MediaType } from '../lib/api'
import { usePrefs } from '../lib/prefs'
import { afterSheet } from './home-press'

type Kind = 'sort' | 'genre' | 'year' | 'runtime' | 'rating' | 'services' | 'original'
const THIS_YEAR = YEAR_MAX - 1

/** The one filter row: a chip opens its sheet; a chosen filter fills its chip and carries an X. */
export function FilterChips({ type, state }: { type: MediaType; state: FilterState }) {
  const { t } = useI18n()
  const { filters: f, set, can, bar } = state
  const genres = useGenreList(type).data
  const services = useServiceList(can).data
  const [kind, setKind] = useState<Kind>('sort')
  const [open, setOpen] = useState(false)
  const show = (k: Kind) => {
    setKind(k)
    setOpen(true)
  }
  const pick = (patch: Partial<Filters>) => {
    afterSheet(() => set(patch))
    setOpen(false)
  }
  const sort = SORTS.find((s) => s.id === f.sort)
  const years = f.yearFrom || f.yearTo ? yearLabel(f, t) : null
  const genreMarks = state.marks.filter((m) => /^(genre|without):/.test(m.id))
  const chips: { id: Kind; name: string; value: string | null; off: Partial<Filters> }[] = [
    { id: 'sort', name: t('stoebern.sort'), value: sort ? t(sort.label) : null, off: { sort: null } },
    {
      id: 'genre',
      name: t('stoebern.genre'),
      value: genreMarks[0] ? `${genreMarks[0].label}${genreMarks.length > 1 ? ` +${genreMarks.length - 1}` : ''}` : null,
      off: { genres: [], without: [], anyGenre: false },
    },
    { id: 'year', name: t('stoebern.year'), value: years, off: { yearFrom: null, yearTo: null } },
  ]
  if (can) {
    if (type === 'movie')
      chips.push({ id: 'runtime', name: t('stoebern.runtime'), value: f.runtimeMax ? t('stoebern.runtimeTo', { n: f.runtimeMax }) : null, off: { runtimeMax: null } })
    chips.push({
      id: 'rating',
      name: t('stoebern.rating'),
      value: f.ratingMin || f.ratingMax ? ratingLabel(f, t) : f.votesMin ? votesLabel(f.votesMin, t) : null,
      off: { ratingMin: null, ratingMax: null, votesMin: null },
    })
    if (services?.length || f.services.length)
      chips.push({ id: 'services', name: t('stoebern.services'), value: f.services.length ? t('hstart.serviceCount', { n: f.services.length }) : null, off: { services: [] } })
    chips.push({ id: 'original', name: t('hstart.language'), value: f.original ? languageName(f.original) : null, off: { original: null } })
  }
  const current = chips.find((c) => c.id === kind)

  return (
    <>
      <div className="p-sticky pst-bar" ref={bar}>
        <div className="pst-chips" role="group" aria-label={t('stoebern.filters')}>
          {chips.map((c) => (
            <span key={c.id} className={`pst-chip${c.value ? ' is-on' : ''}`}>
              <button type="button" onClick={() => show(c.id)} aria-haspopup="dialog" aria-label={c.value ? `${c.name}: ${c.value}` : c.name}>
                <span>
                  {c.value ?? c.name}
                  {!c.value && <Icon name="down" size={16} />}
                </span>
              </button>
              {c.value && (
                <button type="button" className="pst-chip-x" onClick={() => set(c.off)} aria-label={t('stoebern.remove', { name: c.name })}>
                  <Icon name="close" size={16} />
                </button>
              )}
            </span>
          ))}
          <button type="button" className={`pst-chip pst-chip-toggle${f.hideSeen ? ' is-on' : ''}`} aria-pressed={f.hideSeen} onClick={() => set({ hideSeen: !f.hideSeen })}>
            <span>
              {f.hideSeen && <Icon name="check" size={16} />}
              {t(type === 'movie' ? 'stoebern.hideSeen' : 'stoebern.hideStarted')}
            </span>
          </button>
        </div>
      </div>
      <Sheet open={open} onClose={() => setOpen(false)} title={current?.name ?? t('stoebern.filters')} className="pst-sheet">
        {kind === 'sort' &&
          SORTS.map((s) => <SheetOption key={s.id} checked={(f.sort ?? (chips.some((c) => c.value) ? 'popular' : null)) === s.id} label={t(s.label)} onPick={() => pick({ sort: s.id })} />)}
        {kind === 'genre' && (
          <Draft key={String(open)} start={{ genres: f.genres, without: f.without, anyGenre: f.anyGenre }} none={{ genres: [], without: [], anyGenre: false }} onDone={pick}>
            {(value, change) => <GenrePanel genres={genres ?? []} value={value} full={can} onChange={change} />}
          </Draft>
        )}
        {kind === 'year' && (
          <Tiles
            options={[
              { label: t('hstart.any'), on: !years, patch: { yearFrom: null, yearTo: null } },
              ...[THIS_YEAR, THIS_YEAR - 1].map((y) => ({ label: String(y), on: f.yearFrom === y && f.yearTo === y, patch: { yearFrom: y, yearTo: y } })),
              ...DECADES.map((y) => ({ label: t('stoebern.decade', { n: y }), on: f.yearFrom === y && f.yearTo === y + 9, patch: { yearFrom: y, yearTo: y + 9 } })),
              { label: t('stoebern.older', { n: 1960 }), on: !f.yearFrom && f.yearTo === 1959, patch: { yearFrom: null, yearTo: 1959 } },
            ]}
            onPick={pick}
          />
        )}
        {kind === 'runtime' && (
          <Tiles
            options={[
              { label: t('hstart.any'), on: !f.runtimeMax, patch: { runtimeMax: null } },
              ...RUNTIMES.map((n) => ({ label: t('stoebern.runtimeTo', { n }), on: f.runtimeMax === n, patch: { runtimeMax: n } })),
            ]}
            onPick={pick}
          />
        )}
        {kind === 'rating' && (
          <Draft key={String(open)} start={{ ratingMin: f.ratingMin, ratingMax: f.ratingMax, votesMin: f.votesMin }} none={{ ratingMin: null, ratingMax: null, votesMin: null }} onDone={pick}>
            {(value, change) => <RatingPanel value={value} onChange={change} />}
          </Draft>
        )}
        {kind === 'services' && <ServicePick key={String(open)} chosen={f.services} list={services ?? []} onDone={(ids) => pick({ services: ids })} />}
        {kind === 'original' && (
          <Tiles
            options={[
              { label: t('hstart.any'), on: !f.original, patch: { original: null } },
              ...LANGUAGES.map((c) => ({ label: languageName(c), on: f.original === c, patch: { original: c } })),
            ]}
            onPick={pick}
          />
        )}
      </Sheet>
    </>
  )
}

function Tiles({ options, onPick }: { options: { label: string; on: boolean; patch: Partial<Filters> }[]; onPick: (p: Partial<Filters>) => void }) {
  return (
    <div className="pst-tiles" role="radiogroup">
      {options.map((o) => (
        <button key={o.label} type="button" role="radio" aria-checked={o.on} className="pst-tile" onClick={() => onPick(o.patch)}>
          {o.label}
        </button>
      ))}
    </div>
  )
}

/** A panel of the PC in a sheet: changes collect here and go to the page together. */
function Draft<T extends Partial<Filters>>({ start, none, onDone, children }: { start: T; none: T; onDone: (value: T) => void; children: (value: T, change: (patch: Partial<T>) => void) => ReactNode }) {
  const { t } = useI18n()
  const [value, setValue] = useState(start)
  return (
    <>
      <div className="pst-draft">{children(value, (patch) => setValue((v) => ({ ...v, ...patch })))}</div>
      <div className="pst-apply">
        <button type="button" className="p-btn is-quiet" disabled={JSON.stringify(value) === JSON.stringify(none)} onClick={() => setValue(none)}>
          {t('hstart.reset')}
        </button>
        <button type="button" className="p-btn" onClick={() => onDone(value)}>
          {t('hstart.apply')}
        </button>
      </div>
    </>
  )
}

/** Several choices at once, applied together with the button that stays at the sheet's end. */
function Many({
  options,
  chosen,
  max,
  onDone,
}: {
  options: { id: number; label: string; media?: ReactNode }[]
  chosen: number[]
  max: number
  onDone: (ids: number[]) => void
}) {
  const { t } = useI18n()
  const [ids, setIds] = useState(chosen)
  const toggle = (id: number) => setIds((now) => (now.includes(id) ? now.filter((x) => x !== id) : [...now, id].slice(-max)))
  return (
    <>
      <div className="pst-tiles">
        {options.map((o) => (
          <button key={o.id} type="button" role="checkbox" aria-checked={ids.includes(o.id)} className="pst-tile" onClick={() => toggle(o.id)}>
            {o.media}
            <span>{o.label}</span>
          </button>
        ))}
      </div>
      <div className="pst-apply">
        <button type="button" className="p-btn is-quiet" disabled={ids.length === 0} onClick={() => setIds([])}>
          {t('hstart.reset')}
        </button>
        <button type="button" className="p-btn" onClick={() => onDone(ids)}>
          {t('hstart.apply')}
        </button>
      </div>
    </>
  )
}

/** Services: the ones from the settings are chosen already when none is active yet; they also stand first. */
function ServicePick({ chosen, list, onDone }: { chosen: number[]; list: { id: number; name: string; logo: string | null }[]; onDone: (ids: number[]) => void }) {
  const mine = usePrefs().services
  const known = mine.filter((id) => list.some((s) => s.id === id))
  const first = (id: number) => (known.includes(id) || chosen.includes(id) ? 0 : 1)
  const options = [...list]
    .sort((a, b) => first(a.id) - first(b.id))
    .slice(0, Math.max(24, known.length + chosen.length))
    .map((s) => ({ id: s.id, label: s.name, media: s.logo ? <img src={s.logo} alt="" width={28} height={28} loading="lazy" decoding="async" /> : undefined }))
  return <Many options={options} chosen={chosen.length ? chosen : known} max={60} onDone={onDone} />
}

/** Calls `onNear` each time the end of the grid comes close. */
export function GridEnd({ onNear, active }: { onNear: () => void; active: boolean }) {
  const ref = useRef<HTMLDivElement>(null)
  const run = useRef(onNear)
  run.current = onNear
  useEffect(() => {
    const el = ref.current
    if (!el || !active) return
    const io = new IntersectionObserver((e) => e.some((x) => x.isIntersecting) && run.current(), { rootMargin: '2200px 0px' })
    io.observe(el)
    return () => io.disconnect()
  }, [active])
  return <div ref={ref} className="pst-end" aria-hidden="true" />
}

/** Films and series name some genres differently: the switch takes along what the other side knows. */
const SHARED = new Set([16, 18, 35, 37, 80, 99, 9648, 10751])
const TO_TV: Record<number, number> = { 28: 10759, 12: 10759, 878: 10765, 14: 10765, 10752: 10768 }
const TO_MOVIE: Record<number, number> = { 10759: 28, 10765: 878, 10768: 10752 }
export function filtersFor(type: MediaType, f: Filters): Filters {
  const map = type === 'tv' ? TO_TV : TO_MOVIE
  const other = (ids: number[]) => ids.map((g) => (SHARED.has(g) ? g : (map[g] ?? 0))).filter((g, i, a) => g > 0 && a.indexOf(g) === i)
  const genres = other(f.genres)
  // two film genres can share one for series: wanted wins over left out
  const without = other(f.without).filter((g) => !genres.includes(g))
  return { ...NONE, ...f, genres, without, runtimeMax: type === 'movie' ? f.runtimeMax : null }
}
