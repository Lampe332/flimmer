import { useEffect, useMemo, useRef, useState } from 'react'
import { Link } from 'react-router'
import { useQuery } from '@tanstack/react-query'
import { useI18n } from '../i18n'
import { titlePath } from '../lib/api'
import { extra, type CalendarEntry } from '../lib/extra'
import { locale } from '../lib/format'
import { useTitle } from '../lib/title'
import { reducedMotion } from '../lib/tilt'
import { Cover, Failed, ListFrame, RowSkeletons } from './liste-kopf'
import { EmptyState } from './ui'

const KEYS = [['calendar']] as const
const DAYS = 42

const iso = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
const plus = (d: Date, n: number) => new Date(d.getFullYear(), d.getMonth(), d.getDate() + n)

type Line = CalendarEntry & { last?: number }

/** Several episodes of one season on one day are one line. */
function bundle(entries: CalendarEntry[]): Line[] {
  const out: Line[] = []
  for (const e of [...entries].sort((a, z) => (a.episode ?? 0) - (z.episode ?? 0))) {
    const same = e.kind === 'episode' ? out.find((x) => x.kind === 'episode' && x.item.id === e.item.id && x.season === e.season) : undefined
    if (same) same.last = e.episode ?? same.last
    else out.push({ ...e })
  }
  return out
}

export default function PhoneCalendar() {
  const { t } = useI18n()
  useTitle(t('liste.tabCalendar'))
  const [today] = useState(() => plus(new Date(), 0))
  const start = iso(today)
  const cal = useQuery({ queryKey: ['calendar', start, DAYS], queryFn: () => extra.calendar(start, DAYS), staleTime: 10 * 60_000, retry: 1 })
  const days = useMemo(
    () => (cal.data?.days ?? []).filter((d) => d.date >= start && d.entries.length > 0).sort((a, z) => a.date.localeCompare(z.date)).map((d) => ({ date: d.date, lines: bundle(d.entries) })),
    [cal.data, start],
  )
  const counts = useMemo(() => new Map(days.map((d) => [d.date, d.lines.length])), [days])
  const [at, setAt] = useState(start)
  const strip = useRef<HTMLDivElement>(null)

  const fmt = useMemo(() => {
    const l = locale()
    return {
      long: new Intl.DateTimeFormat(l, { weekday: 'long', day: 'numeric', month: 'long' }),
      short: new Intl.DateTimeFormat(l, { weekday: 'short' }),
      date: new Intl.DateTimeFormat(l, { day: 'numeric', month: 'long' }),
    }
  }, [])
  const heading = (date: string): [string, string | null] => {
    const d = new Date(`${date}T12:00:00`)
    if (date === start) return [t('hliste.today'), fmt.date.format(d)]
    if (date === iso(plus(today, 1))) return [t('hliste.tomorrow'), fmt.date.format(d)]
    return [fmt.long.format(d), null]
  }

  // the strip follows the list: the day under the sticky bar is marked
  useEffect(() => {
    if (days.length === 0) return
    let raf = 0
    const read = () => {
      raf = 0
      const line = (strip.current?.getBoundingClientRect().bottom ?? 180) + 24
      let cur = days[0]?.date ?? start
      for (const d of days) {
        const el = document.getElementById(`tag-${d.date}`)
        if (el && el.getBoundingClientRect().top <= line) cur = d.date
      }
      setAt(cur)
    }
    const on = () => (raf ||= requestAnimationFrame(read))
    read()
    window.addEventListener('scroll', on, { passive: true })
    return () => {
      window.removeEventListener('scroll', on)
      cancelAnimationFrame(raf)
    }
  }, [days, start])
  useEffect(() => {
    const box = strip.current
    const el = box?.querySelector<HTMLElement>(`[data-day="${at}"]`)
    if (!box || !el) return
    const left = Math.floor(el.offsetLeft / box.clientWidth) * box.clientWidth
    if (Math.abs(box.scrollLeft - left) > 4) box.scrollTo({ left, behavior: reducedMotion() ? 'auto' : 'smooth' })
  }, [at])

  const go = (date: string) => {
    const el = document.getElementById(`tag-${date}`)
    if (!el || !strip.current) return
    const y = window.scrollY + el.getBoundingClientRect().top - strip.current.getBoundingClientRect().bottom - 8
    window.scrollTo({ top: Math.max(0, y), behavior: reducedMotion() ? 'auto' : 'smooth' })
  }

  return (
    <ListFrame
      view="calendar"
      keys={KEYS}
      sticky={
        days.length > 0 && (
          <div className="hl-week" ref={strip} role="group" aria-label={t('hliste.week')}>
            {Array.from({ length: DAYS }, (_, i) => {
              const d = plus(today, i)
              const date = iso(d)
              const n = counts.get(date) ?? 0
              const day = fmt.long.format(d)
              return (
                <button key={date} type="button" className="hl-day" data-day={date} disabled={n === 0} aria-current={date === at ? 'date' : undefined} aria-label={n ? t('hliste.dayN', { day, n }) : t('hliste.dayNone', { day })} onClick={() => go(date)}>
                  <span className="hl-day-w">{fmt.short.format(d)}</span>
                  <span className="hl-day-n">{d.getDate()}</span>
                  <i data-on={n ? '' : undefined} />
                </button>
              )
            })}
          </div>
        )
      }
    >
      {cal.isPending ? (
        <RowSkeletons />
      ) : cal.isError && !cal.data ? (
        <Failed onRetry={() => void cal.refetch()} />
      ) : days.length === 0 ? (
        <EmptyState icon="tv" title={t('hliste.calEmpty')} text={t('hliste.calEmptyText')}>
          <Link className="p-btn" to="/serien">
            {t('hliste.discoverTv')}
          </Link>
        </EmptyState>
      ) : (
        days.map((d) => {
          const [name, date] = heading(d.date)
          return (
            <section key={d.date} className="hl-dayblock" id={`tag-${d.date}`} aria-labelledby={`tag-${d.date}-h`}>
              <h2 id={`tag-${d.date}-h`} className="hl-h">
                {name}
                {date && <small>{date}</small>}
              </h2>
              {d.lines.map((e) => (
                <Link key={`${e.kind}${e.item.id}-${e.season}-${e.episode}`} to={titlePath(e.item)} className="hl-row-main hl-line">
                  <Cover item={e.item} className="is-small" />
                  <span className="p-row-text">
                    <span className="hl-row-title">{e.item.title}</span>
                    <span className="p-row-hint">
                      {e.kind === 'movie'
                        ? t('hliste.release')
                        : e.last !== undefined
                          ? t('hliste.eps', { s: e.season ?? 1, a: e.episode ?? 1, b: e.last })
                          : [t('hliste.ep', { s: e.season ?? 1, e: e.episode ?? 1 }), e.episode_name].filter(Boolean).join(' · ')}
                    </span>
                  </span>
                </Link>
              ))}
            </section>
          )
        })
      )}
    </ListFrame>
  )
}
