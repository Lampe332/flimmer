import { keepPreviousData, useQuery } from '@tanstack/react-query'
import { useMemo, useState } from 'react'
import { Link } from 'react-router'
import Icon from '../components/Icon'
import { Dialog, LibraryPage, ListEmpty, Seg } from '../components/ListKit'
import { useTrending } from '../components/ResultGrid'
import { ErrorState } from '../components/States'
import { useI18n } from '../i18n'
import { titlePath } from '../lib/api'
import { extra, type CalendarDay, type CalendarEntry } from '../lib/extra'
import { locale } from '../lib/format'
import { useIsTablet, useTabletWide } from '../lib/platform'
import { epCode } from '../lib/progress'
import { useTitle } from '../lib/title'

type View = 'month' | 'list'
const CELLS = 42

const two = (n: number) => String(n).padStart(2, '0')
const iso = (d: Date) => `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())}`
const plus = (d: Date, days: number) => new Date(d.getFullYear(), d.getMonth(), d.getDate() + days)
const parse = (s: string) => new Date(`${s}T12:00:00`)

/** New episodes and films of the titles the viewer follows, day by day. The week starts on Monday. */
export default function Calendar() {
  const { t } = useI18n()
  useTitle(t('liste.tabCalendar'))
  const trending = useTrending()
  const now = new Date()
  const today = iso(now)
  // months away from the current one
  const [offset, setOffset] = useState(0)
  const [picked, setView] = useState<View | null>(null)
  // held upright a tablet has no room for seven columns: the list comes first there, until the viewer chooses
  const tablet = useIsTablet()
  const wide = useTabletWide()
  const upright = tablet && !wide
  const view = picked ?? (upright ? 'list' : 'month')
  const [dayOpen, setDayOpen] = useState<CalendarDay | null>(null)

  const first = new Date(now.getFullYear(), now.getMonth() + offset, 1)
  const start = plus(first, -((first.getDay() + 6) % 7))
  const from = iso(start)
  const { data, isPending, error, refetch, isPlaceholderData } = useQuery({
    queryKey: ['calendar', from, CELLS],
    queryFn: () => extra.calendar(from, CELLS),
    staleTime: 600_000,
    retry: false,
    placeholderData: keepPreviousData,
  })
  const byDate = useMemo(() => new Map((data?.days ?? []).map((d) => [d.date, d.entries])), [data])
  const cells = Array.from({ length: CELLS }, (_, i) => plus(start, i))
  // a sixth week that belongs wholly to the next month says nothing
  const weeks = cells[35]?.getMonth() === first.getMonth() ? 6 : 5
  const month = `${first.getFullYear()}-${two(first.getMonth() + 1)}`
  const inMonth = (data?.days ?? []).filter((d) => d.date.startsWith(month) && d.entries.length > 0)
  const nothing = !!data && !isPlaceholderData && inMonth.length === 0

  const monthName = first.toLocaleDateString(locale(), { month: 'long', year: 'numeric' })
  const dayName = (d: string) => parse(d).toLocaleDateString(locale(), { weekday: 'long', day: 'numeric', month: 'long' })

  if (error) {
    return (
      <LibraryPage title={t('liste.tabCalendar')}>
        <ErrorState error={error} onRetry={() => void refetch()} />
      </LibraryPage>
    )
  }

  // nothing in the current month: explain what belongs here; other months only say that they are empty
  const explain = nothing && offset === 0

  const bar = (
    <div className="ml-bar">
      <div className="ml-head">
        <button type="button" className="ml-icon" aria-label={t('liste.monthBack')} title={t('liste.monthBack')} onClick={() => setOffset(offset - 1)}>
          <Icon name="left" size={20} />
        </button>
        <button type="button" className="ml-icon" aria-label={t('liste.monthNext')} title={t('liste.monthNext')} onClick={() => setOffset(offset + 1)}>
          <Icon name="right" size={20} />
        </button>
        <h2 className="ml-h1" aria-live="polite">
          {monthName}
        </h2>
        {offset !== 0 && (
          <button type="button" className="ml-chip" onClick={() => setOffset(0)}>
            {t('hist.today')}
          </button>
        )}
      </div>
      {/* nothing to show two ways: no switch */}
      {!explain && (
        <div className="ml-bar-end">
          <Seg
            value={view}
            label={t('liste.view')}
            onChange={setView}
            options={[
              { id: 'month', label: t('liste.viewMonth') },
              { id: 'list', label: t('liste.viewList') },
            ]}
          />
        </div>
      )}
    </div>
  )

  if (explain) {
    return (
      <LibraryPage title={t('liste.tabCalendar')}>
        {bar}
        <ListEmpty title={t('liste.calEmptyTitle')} text={t('liste.calEmptyText')} art={trending.flatMap((i) => i.poster ?? [])}>
          <Link to="/serien" className="btn btn-primary">
            {t('wl.discoverTv')}
          </Link>
        </ListEmpty>
      </LibraryPage>
    )
  }

  return (
    <LibraryPage title={t('liste.tabCalendar')}>
      {bar}
      {view === 'month' ? (
        <div className={`ml-cal${isPending ? ' is-loading' : ''}`} aria-busy={isPending || isPlaceholderData}>
          <div className="ml-cal-week" aria-hidden="true">
            {cells.slice(0, 7).map((d) => (
              <span key={d.getDay()}>{d.toLocaleDateString(locale(), { weekday: 'short' })}</span>
            ))}
          </div>
          <ol className="ml-cal-grid">
            {cells.slice(0, weeks * 7).map((d) => {
              const date = iso(d)
              const entries = byDate.get(date) ?? []
              const cls = [
                'ml-day',
                date === today && 'is-today',
                date < today && 'is-past',
                d.getMonth() !== first.getMonth() && 'is-other',
                entries.length === 0 && 'is-empty',
              ]
              return (
                <li key={date} className={cls.filter(Boolean).join(' ')} aria-current={date === today ? 'date' : undefined}>
                  <span className="ml-day-n">
                    <span className="sr-only">{dayName(date)}</span>
                    <span aria-hidden="true">{d.getDate()}</span>
                  </span>
                  <DayEntries entries={entries} onMore={() => setDayOpen({ date, entries })} />
                </li>
              )
            })}
          </ol>
          {nothing && <p className="ml-cal-none">{t('liste.monthEmpty')}</p>}
        </div>
      ) : (
        <div className="ml-agenda" aria-busy={isPending || isPlaceholderData}>
          {inMonth.map((d) => (
            <section key={d.date} className={d.date === today ? 'is-today' : d.date < today ? 'is-past' : undefined}>
              <h3 className="ml-agenda-day">
                {dayName(d.date)}
                {d.date === today && <span>{t('hist.today')}</span>}
              </h3>
              <EntryRows entries={d.entries} />
            </section>
          ))}
          {nothing && <p className="ml-cal-none">{t('liste.monthEmpty')}</p>}
        </div>
      )}
      {dayOpen && (
        <Dialog label={dayName(dayOpen.date)} onClose={() => setDayOpen(null)}>
          <h2 className="ml-dialog-title">{dayName(dayOpen.date)}</h2>
          <EntryRows entries={dayOpen.entries} />
          <div className="ml-dialog-acts">
            <button type="button" className="btn btn-glass" onClick={() => setDayOpen(null)}>
              {t('liste.close')}
            </button>
          </div>
        </Dialog>
      )}
    </LibraryPage>
  )
}

const entryKey = (e: CalendarEntry) => `${e.item.type}-${e.item.id}-${e.season}-${e.episode}`

function useEntryText() {
  const { t } = useI18n()
  return (e: CalendarEntry) => (e.kind === 'movie' ? t('liste.calMovie') : (epCode(e.season, e.episode) ?? ''))
}

/** One title: cover with its name. More: covers side by side, the rest behind a "+3". How many fit is up to the css. */
function DayEntries({ entries, onMore }: { entries: CalendarEntry[]; onMore: () => void }) {
  const { t } = useI18n()
  const text = useEntryText()
  // a whole season on one day is one cover
  const titles = useMemo(() => {
    const m = new Map<string, CalendarEntry[]>()
    for (const e of entries) {
      const k = `${e.item.type}-${e.item.id}`
      m.set(k, [...(m.get(k) ?? []), e])
    }
    return [...m.values()]
  }, [entries])
  const only = titles.length === 1 ? titles[0] : undefined
  const line = (g: CalendarEntry[]) => (g.length > 1 ? t('liste.episodes', { n: g.length }) : g[0] ? text(g[0]) : '')
  if (titles.length === 0) return null
  return (
    <div className={`ml-day-in${only ? ' is-one' : ''}`} data-n={Math.min(titles.length, 4)}>
      {titles.slice(0, 3).map((g) => {
        const e = g[0]
        if (!e) return null
        return (
          <Link key={entryKey(e)} to={titlePath(e.item)} className="ml-day-title" title={`${e.item.title}, ${line(g)}`}>
            {e.item.poster ? (
              <img src={e.item.poster} alt="" loading="lazy" decoding="async" />
            ) : (
              <span className="ml-day-noimg">
                <Icon name="film" size={18} />
              </span>
            )}
            <span className={only ? 'ml-day-text' : 'sr-only'}>
              <b>{e.item.title}</b>
              <small>{line(g)}</small>
            </span>
          </Link>
        )
      })}
      {titles.length > 1 && (
        <button type="button" className="ml-day-more" onClick={onMore} aria-label={t('liste.dayAll', { n: titles.length })}>
          {[1, 2, 3].map((fit) => (
            <span key={fit} data-fit={fit}>
              {titles.length > fit ? `+${titles.length - fit}` : ''}
            </span>
          ))}
        </button>
      )}
    </div>
  )
}

function EntryRows({ entries }: { entries: CalendarEntry[] }) {
  const text = useEntryText()
  return (
    <ul className="ml-rows">
      {entries.map((e) => {
        const pic = e.still ?? e.item.backdrop ?? e.item.poster
        return (
          <li key={entryKey(e)}>
            <Link to={titlePath(e.item)} className="ml-row">
              <span className="ml-row-pic">{pic ? <img src={pic} alt="" loading="lazy" decoding="async" /> : <Icon name="film" size={20} />}</span>
              <span className="ml-row-text">
                <b>{e.item.title}</b>
                <small>{[text(e), e.episode_name].filter(Boolean).join(', ')}</small>
              </span>
            </Link>
          </li>
        )
      })}
    </ul>
  )
}
