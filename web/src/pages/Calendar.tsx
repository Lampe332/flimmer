import { keepPreviousData, useQuery } from '@tanstack/react-query'
import { memo, useMemo, useState } from 'react'
import { Link } from 'react-router'
import Icon from '../components/Icon'
import { Dialog, LibraryPage, Seg, type Kind } from '../components/ListKit'
import { WideImg } from '../components/PosterCard'
import SaveButton from '../components/SaveButton'
import { ErrorState } from '../components/States'
import { useI18n } from '../i18n'
import { titlePath, type Item } from '../lib/api'
import { extra, type CalendarDay, type CalendarEntry } from '../lib/extra'
import { locale } from '../lib/format'
import { usePrefs } from '../lib/prefs'
import { epCode } from '../lib/progress'
import { cardTilt, reducedMotion } from '../lib/tilt'
import { useTitle } from '../lib/title'
import '../lists.css'

type View = 'week' | 'month'
type Scope = 'mine' | 'all'
const CELLS = 42
const WEEK = 7
/** Cards per day before "show more", and rows per cell of the month. */
const DAY_CARDS = 8
const CELL_ROWS = 3
const LATER_CARDS = 12

const two = (n: number) => String(n).padStart(2, '0')
const iso = (d: Date) => `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())}`
const plus = (d: Date, days: number) => new Date(d.getFullYear(), d.getMonth(), d.getDate() + days)
const parse = (s: string) => new Date(`${s}T12:00:00`)
const daysTo = (date: string, today: string) => Math.round((parse(date).getTime() - parse(today).getTime()) / 86_400_000)
const upper = (s: string) => s.charAt(0).toLocaleUpperCase(locale()) + s.slice(1)

const dayName = (d: string) => parse(d).toLocaleDateString(locale(), { weekday: 'long', day: 'numeric', month: 'long' })
const shortDay = (d: string) => parse(d).toLocaleDateString(locale(), { weekday: 'short', day: 'numeric', month: 'short' })
/** "Today", "Tomorrow", "In 3 days" in the language of the app. */
const away = (date: string, today: string) => upper(new Intl.RelativeTimeFormat(locale(), { numeric: 'auto' }).format(daysTo(date, today), 'day'))

/** One title on one day; a whole season on one day is one of these. */
type Group = { key: string; date: string; item: Item; first: CalendarEntry; n: number }

function groupsOf(day: CalendarDay, kind: Kind): Group[] {
  const m = new Map<string, Group>()
  for (const e of day.entries) {
    if (kind !== 'all' && e.item.type !== kind) continue
    const key = `${day.date}-${e.item.type}-${e.item.id}`
    const g = m.get(key)
    if (g) g.n++
    else m.set(key, { key, date: day.date, item: e.item, first: e, n: 1 })
  }
  return [...m.values()]
}

/** The next date of each title from today on. */
function nextOf(days: CalendarDay[] | undefined, today: string): Group[] {
  const seen = new Set<number>()
  return (days ?? [])
    .filter((d) => d.date >= today)
    .flatMap((d) => groupsOf(d, 'all'))
    .filter((g) => !seen.has(g.item.id) && seen.add(g.item.id))
}

function useGroupText() {
  const { t } = useI18n()
  return (g: Group): { code: string; name: string | null; by: string | null } => {
    const e = g.first
    if (e.kind === 'movie') {
      return { code: e.release === 'digital' ? t('liste.calDigital') : e.release === 'cinema' ? t('liste.calCinema') : t('liste.calMovie'), name: null, by: null }
    }
    return g.n > 1
      ? { code: `S${e.season}`, name: t('liste.episodes', { n: g.n }), by: e.network }
      : { code: epCode(e.season, e.episode) ?? '', name: ownName(e.episode_name, e.episode), by: e.network }
  }
}

/** "Folge 4" next to S2E4 says nothing new. */
const ownName = (name: string | null, episode: number | null) => (name && !new RegExp(`^\\S+ ?${episode}\\S?$`).test(name.trim()) ? name : null)

const linkOf = (g: Group) => (g.first.kind === 'episode' && g.first.season !== null ? `${titlePath(g.item)}?staffel=${g.first.season}` : titlePath(g.item))

/**
 * What comes out, day by day: a week in large cards or a month as a grid. "My titles" shows what the viewer follows,
 * "Everything" adds popular films and shows. All days are the viewer's own calendar days.
 */
export default function Calendar() {
  const { t } = useI18n()
  useTitle(t('liste.tabCalendar'))
  const now = new Date()
  const today = iso(now)
  const [view, setView] = useState<View>('week')
  const [pickedScope, setScope] = useState<Scope | null>(null)
  const [kind, setKind] = useState<Kind>('all')
  // first day of the week shown; it starts today, so the days ahead are never cut off by a Sunday
  const [weekFrom, setWeekFrom] = useState(today)
  // months away from the current one
  const [offset, setOffset] = useState(0)
  const [dayOpen, setDayOpen] = useState<string | null>(null)

  const first = new Date(now.getFullYear(), now.getMonth() + offset, 1)
  const start = view === 'week' ? parse(weekFrom) : plus(first, -((first.getDay() + 6) % 7))
  const from = iso(start)

  // what the viewer follows from today on: decides where the page starts and what its head shows
  const own = useQuery({
    queryKey: ['calendar', today, CELLS],
    queryFn: () => extra.calendar(today, CELLS),
    staleTime: 600_000,
    retry: false,
  })
  const ownNext = useMemo(() => nextOf(own.data?.days, today), [own.data, today])
  const noneOwn = !!own.data && ownNext.length === 0
  const scope: Scope = pickedScope ?? (noneOwn ? 'all' : 'mine')

  const mine = useQuery({
    queryKey: ['calendar', from, CELLS],
    queryFn: () => extra.calendar(from, CELLS),
    staleTime: 600_000,
    retry: false,
    placeholderData: keepPreviousData,
    enabled: scope === 'mine',
  })
  const span = view === 'week' ? WEEK : CELLS
  const all = useQuery({
    queryKey: ['calendar', 'all', from, span],
    queryFn: () => extra.calendar(from, span, true),
    staleTime: 600_000,
    retry: false,
    placeholderData: keepPreviousData,
    enabled: scope === 'all',
  })
  const popular = useQuery({
    queryKey: ['calendar', 'all', today, WEEK],
    queryFn: () => extra.calendar(today, WEEK, true),
    staleTime: 600_000,
    retry: false,
    enabled: noneOwn,
  })
  const next = useMemo(
    () => (noneOwn ? nextOf(popular.data?.days, today).filter((g) => g.item.backdrop) : ownNext),
    [noneOwn, popular.data, ownNext, today],
  )

  const shown = scope === 'all' ? all : mine
  const byDate = useMemo(() => {
    const m = new Map<string, Group[]>()
    for (const d of shown.data?.days ?? []) {
      const g = groupsOf(d, kind)
      if (g.length) m.set(d.date, g)
    }
    return m
  }, [shown.data, kind])
  const loading = shown.isPending || shown.isPlaceholderData

  if (shown.error) {
    return (
      <LibraryPage title={t('liste.tabCalendar')}>
        <ErrorState error={shown.error} onRetry={() => void shown.refetch()} />
      </LibraryPage>
    )
  }

  const week = Array.from({ length: WEEK }, (_, i) => iso(plus(parse(weekFrom), i)))
  const weekEnd = week[WEEK - 1] ?? weekFrom
  const label =
    view === 'week'
      ? new Intl.DateTimeFormat(locale(), { day: 'numeric', month: 'long' }).formatRange(parse(weekFrom), parse(weekEnd))
      : first.toLocaleDateString(locale(), { month: 'long', year: 'numeric' })
  const move = (by: number) => (view === 'week' ? setWeekFrom(iso(plus(parse(weekFrom), by * WEEK))) : setOffset(offset + by))
  const away0 = view === 'week' ? weekFrom !== today : offset !== 0
  const back = t(view === 'week' ? 'liste.weekBack' : 'liste.monthBack')
  const forth = t(view === 'week' ? 'liste.weekNext' : 'liste.monthNext')
  const openWeek = (date: string) => {
    setWeekFrom(date)
    setView('week')
    window.scrollTo({ top: 0 })
  }
  const openDay = dayOpen ? (byDate.get(dayOpen) ?? []) : []

  return (
    <LibraryPage title={t('liste.tabCalendar')}>
      {next[0] ? <NextUp next={next} today={today} /> : (own.isPending || popular.isLoading) && <div className="cal-next is-loading" aria-hidden="true" />}
      {noneOwn && (
        <p className="cal-hint">
          <b>{t('liste.calEmptyTitle')}</b>
          {t('liste.calEmptyText')}
        </p>
      )}

      <div className="ml-bar cal-bar">
        <div className="ml-head">
          <button type="button" className="ml-icon" aria-label={back} title={back} onClick={() => move(-1)}>
            <Icon name="left" size={20} />
          </button>
          <button type="button" className="ml-icon" aria-label={forth} title={forth} onClick={() => move(1)}>
            <Icon name="right" size={20} />
          </button>
          <h2 className="ml-h1" aria-live="polite">
            {label}
          </h2>
          {away0 && (
            <button
              type="button"
              className="ml-chip cal-today"
              onClick={() => {
                setOffset(0)
                setWeekFrom(today)
              }}
            >
              {t('hist.today')}
            </button>
          )}
        </div>
        <div className="ml-bar-end cal-segs">
          <Seg
            value={scope}
            label={t('liste.calScope')}
            onChange={setScope}
            options={[
              { id: 'mine', label: t('liste.calMine') },
              { id: 'all', label: t('liste.calAll') },
            ]}
          />
          <Seg
            value={kind}
            label={t('list.filter')}
            onChange={setKind}
            options={[
              { id: 'all', label: t('search.all') },
              { id: 'movie', label: t('nav.movies') },
              { id: 'tv', label: t('nav.tv') },
            ]}
          />
          <Seg
            value={view}
            label={t('liste.view')}
            onChange={setView}
            options={[
              { id: 'week', label: t('liste.viewWeek') },
              { id: 'month', label: t('liste.viewMonth') },
            ]}
          />
        </div>
      </div>

      {view === 'week' ? (
        <Week
          key={`${weekFrom}-${scope}-${kind}`}
          week={week}
          today={today}
          byDate={byDate}
          loading={loading}
          onAll={scope === 'mine' ? () => setScope('all') : undefined}
        />
      ) : (
        <Month first={first} start={start} today={today} byDate={byDate} loading={loading} onDay={openWeek} onMore={setDayOpen}>
          {scope === 'mine' && (
            <button type="button" className="btn btn-glass" onClick={() => setScope('all')}>
              {t('liste.calShowAll')}
            </button>
          )}
        </Month>
      )}

      {dayOpen && openDay.length > 0 && (
        <Dialog label={dayName(dayOpen)} onClose={() => setDayOpen(null)}>
          <h2 className="ml-dialog-title">{dayName(dayOpen)}</h2>
          <DayRows groups={openDay} />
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

/** The head of the page: the next date in large, the three after it beside. */
function NextUp({ next, today }: { next: Group[]; today: string }) {
  const { t } = useI18n()
  const text = useGroupText()
  const g = next[0]
  if (!g) return null
  const { code, name, by } = text(g)
  const pic = g.item.backdrop ?? g.first.still
  const rest = next.slice(1, 4)
  return (
    <section className="cal-next">
      {pic && (
        <div className="cal-next-bg" aria-hidden="true">
          <img src={pic} alt="" decoding="async" />
        </div>
      )}
      <div className="cal-next-text">
        <p className="cal-next-when">{away(g.date, today)}</p>
        <h2 className="cal-next-title">
          <Link to={linkOf(g)}>{g.item.title}</Link>
        </h2>
        <p className="cal-next-meta">
          <span className="cal-code">{code}</span>
          {name && <span>{name}</span>}
          <span>{upper(dayName(g.date))}</span>
          {by && <span>{by}</span>}
        </p>
        <div className="cal-next-acts">
          <Link to={linkOf(g)} className="btn btn-primary btn-lg">
            {t('common.details')}
          </Link>
          <SaveButton item={g.item} />
        </div>
      </div>
      {rest.length > 0 && (
        <ul className="cal-soon">
          {rest.map((r) => (
            <li key={r.key}>
              <Link to={linkOf(r)} className="cal-soon-link">
                <Thumb item={r.item} />
                <span className="cal-soon-text">
                  <b>{r.item.title}</b>
                  <small>
                    {away(r.date, today)}, {text(r).code}
                  </small>
                </span>
              </Link>
            </li>
          ))}
        </ul>
      )}
    </section>
  )
}

const small = (url: string) => url.replace(/\/t\/p\/w(?:500|342)\//, '/t/p/w185/')

function Thumb({ item }: { item: Item }) {
  return item.poster ? (
    <img className="cal-thumb" src={small(item.poster)} alt="" loading="lazy" decoding="async" />
  ) : (
    <span className="cal-thumb">
      <Icon name="film" size={16} />
    </span>
  )
}

type WeekProps = { week: string[]; today: string; byDate: Map<string, Group[]>; loading: boolean; onAll?: () => void }

function Week({ week, today, byDate, loading, onAll }: WeekProps) {
  const { t } = useI18n()
  const [open, setOpen] = useState<ReadonlySet<string>>(() => new Set())
  const days = week.flatMap((date) => {
    const groups = byDate.get(date)
    return groups ? [{ date, groups }] : []
  })
  const last = week[WEEK - 1] ?? ''
  const later = [...byDate.entries()].filter(([date]) => date > last).flatMap(([, g]) => g)
  const jump = (date: string) =>
    document.getElementById(`cal-${date}`)?.scrollIntoView({ behavior: reducedMotion() ? 'auto' : 'smooth', block: 'start' })

  return (
    <div className="cal-week" aria-busy={loading} ref={cardTilt}>
      <ol className="cal-strip">
        {week.map((date) => {
          const groups = byDate.get(date) ?? []
          return (
            <li key={date}>
              <button
                type="button"
                className={`cal-strip-day${date === today ? ' is-today' : ''}`}
                disabled={groups.length === 0}
                aria-current={date === today ? 'date' : undefined}
                aria-label={dayName(date)}
                onClick={() => jump(date)}
              >
                <span className="cal-strip-name">
                  {date === today ? t('hist.today') : parse(date).toLocaleDateString(locale(), { weekday: 'short' })}
                  <b>{parse(date).getDate()}</b>
                </span>
                <span className="cal-strip-pics" aria-hidden="true">
                  {groups.slice(0, 3).map((g) => (
                    <Thumb key={g.key} item={g.item} />
                  ))}
                  {groups.length > 3 && <small>+{groups.length - 3}</small>}
                </span>
              </button>
            </li>
          )
        })}
      </ol>

      {loading && days.length === 0 && (
        <div className="cal-skel" aria-hidden="true">
          {Array.from({ length: 8 }, (_, i) => (
            <div key={i} className="is-loading" />
          ))}
        </div>
      )}
      {days.map(({ date, groups }) => {
        const all = open.has(date) || groups.length <= DAY_CARDS + 1
        const near = Math.abs(daysTo(date, today)) <= 2
        return (
          <section key={date} id={`cal-${date}`} className="cal-day">
            <h3 className="cal-day-title">
              {near ? away(date, today) : upper(parse(date).toLocaleDateString(locale(), { weekday: 'long' }))}
              <span>
                {parse(date).toLocaleDateString(locale(), near ? { weekday: 'long', day: 'numeric', month: 'long' } : { day: 'numeric', month: 'long' })}
              </span>
            </h3>
            <div className="row-track lx-wgrid cal-grid">
              {(all ? groups : groups.slice(0, DAY_CARDS)).map((g) => (
                <CalCard key={g.key} g={g} />
              ))}
            </div>
            {!all && (
              <button type="button" className="ml-chip cal-more" onClick={() => setOpen(new Set([...open, date]))}>
                {t('liste.calMore', { n: groups.length - DAY_CARDS })}
              </button>
            )}
          </section>
        )
      })}
      {!loading && days.length === 0 && (
        <div className="cal-none">
          <p>{t('liste.weekEmpty')}</p>
          {onAll && (
            <button type="button" className="btn btn-glass" onClick={onAll}>
              {t('liste.calShowAll')}
            </button>
          )}
        </div>
      )}
      {later.length > 0 && (
        <section className="cal-day">
          <h3 className="cal-day-title">{t('liste.calLater')}</h3>
          <div className="row-track lx-wgrid cal-grid">
            {later.slice(0, LATER_CARDS).map((g) => (
              <CalCard key={g.key} g={g} dated />
            ))}
          </div>
        </section>
      )}
    </div>
  )
}

const CalCard = memo(function CalCard({ g, dated }: { g: Group; dated?: boolean }) {
  const { t } = useI18n()
  const { code, name, by } = useGroupText()(g)
  const spoiler = usePrefs().spoiler
  // the still of an episode nobody has seen yet only stands in for a missing backdrop
  const pic = g.item.backdrop ?? g.first.still
  return (
    <article className="card card-wide cal-card">
      <Link to={linkOf(g)} className="card-link" aria-label={[g.item.title, code, name, dayName(g.date)].filter(Boolean).join(', ')}>
        <div className={`card-poster${spoiler && !g.item.backdrop && pic ? ' is-spoiler' : ''}`}>
          {pic ? (
            <WideImg src={pic} alt="" />
          ) : (
            <div className="card-noposter" aria-hidden="true">
              <Icon name="film" size={28} />
            </div>
          )}
          {g.first.mine && (
            <span className="cal-yours">
              <Icon name="check" size={13} stroke={2.4} />
              {t('liste.calYours')}
            </span>
          )}
          <div className="card-wide-text">
            {dated && <p className="cal-date">{shortDay(g.date)}</p>}
            <h4 className="card-title">{g.item.title}</h4>
            <p className="cal-meta">
              <span className="cal-code">{code}</span>
              {name && <span className="cal-name">{name}</span>}
              {by && <span className="cal-by">{by}</span>}
            </p>
          </div>
        </div>
      </Link>
      <SaveButton item={g.item} variant="chip" />
    </article>
  )
})

type MonthProps = {
  first: Date
  start: Date
  today: string
  byDate: Map<string, Group[]>
  loading: boolean
  onDay: (date: string) => void
  onMore: (date: string) => void
  /** below the grid when the month is empty */
  children?: React.ReactNode
}

function Month({ first, start, today, byDate, loading, onDay, onMore, children }: MonthProps) {
  const { t } = useI18n()
  const text = useGroupText()
  const cells = Array.from({ length: CELLS }, (_, i) => plus(start, i))
  // a sixth week that belongs wholly to the next month says nothing
  const weeks = cells[35]?.getMonth() === first.getMonth() ? 6 : 5
  const month = iso(first).slice(0, 7)
  const nothing = !loading && ![...byDate.keys()].some((d) => d.startsWith(month))
  return (
    <div className={`cal-month${loading ? ' is-busy' : ''}`} aria-busy={loading}>
      <div className="cal-month-week" aria-hidden="true">
        {cells.slice(0, 7).map((d) => (
          <span key={d.getDay()}>{d.toLocaleDateString(locale(), { weekday: 'short' })}</span>
        ))}
      </div>
      <ol className="cal-month-grid">
        {cells.slice(0, weeks * 7).map((d) => {
          const date = iso(d)
          const groups = byDate.get(date) ?? []
          const cls = [
            'cal-cell',
            date === today && 'is-today',
            date < today && 'is-past',
            d.getMonth() !== first.getMonth() && 'is-other',
            groups.length === 0 && 'is-empty',
            groups.length === 1 && 'is-one',
          ]
          return (
            <li key={date} className={cls.filter(Boolean).join(' ')} aria-current={date === today ? 'date' : undefined}>
              <button type="button" className="cal-cell-n" aria-label={dayName(date)} onClick={() => onDay(date)}>
                {d.getDate()}
              </button>
              {groups.slice(0, CELL_ROWS).map((g) => (
                <Link
                  key={g.key}
                  to={linkOf(g)}
                  className={`cal-mini${g.first.mine ? ' is-mine' : ''}`}
                  title={[g.item.title, text(g).code, text(g).name].filter(Boolean).join(', ')}
                >
                  <Thumb item={g.item} />
                  <span className="cal-mini-text">
                    <b>{g.item.title}</b>
                    <small>{g.n > 1 ? text(g).name : text(g).code}</small>
                  </span>
                </Link>
              ))}
              {groups.length > 1 && (
                <button
                  type="button"
                  className={`cal-cell-more${groups.length <= CELL_ROWS ? ' is-fit' : ''}`}
                  onClick={() => onMore(date)}
                  aria-label={t('liste.dayAll', { n: groups.length })}
                >
                  <span className="cal-more-wide">+{groups.length - CELL_ROWS}</span>
                  <span className="cal-more-slim">+{groups.length - 1}</span>
                </button>
              )}
            </li>
          )
        })}
      </ol>
      {nothing && (
        <div className="cal-none">
          <p>{t('liste.calMonthNone')}</p>
          {children}
        </div>
      )}
    </div>
  )
}

function DayRows({ groups }: { groups: Group[] }) {
  const text = useGroupText()
  return (
    <ul className="ml-rows">
      {groups.map((g) => {
        const pic = g.item.backdrop ?? g.first.still ?? g.item.poster
        const { code, name, by } = text(g)
        return (
          <li key={g.key}>
            <Link to={linkOf(g)} className="ml-row">
              <span className="ml-row-pic">
                {pic ? <img src={pic.replace('/t/p/w1280/', '/t/p/w300/')} alt="" loading="lazy" decoding="async" /> : <Icon name="film" size={20} />}
              </span>
              <span className="ml-row-text">
                <b>{g.item.title}</b>
                <small>{[code, name, by].filter(Boolean).join(', ')}</small>
              </span>
            </Link>
          </li>
        )
      })}
    </ul>
  )
}
