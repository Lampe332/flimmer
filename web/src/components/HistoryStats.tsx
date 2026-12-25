import { useQueries } from '@tanstack/react-query'
import { useMemo, useState } from 'react'
import { Link } from 'react-router'
import { api, titlePath, type HistoryEntry, type Item, type TitleFacts } from '../lib/api'
import { useI18n } from '../i18n'
import { formatRuntime, locale } from '../lib/format'
import '../history-stats.css'
import {
  addDays,
  change,
  currentRun,
  DAY,
  dayStart,
  perDay,
  previousRange,
  seconds,
  titleCount,
  weekdayNames,
  weekdayOf,
  whenGrid,
  type Period,
} from './stats/calc'
import Heatmap from './stats/Heatmap'
import Highlights, { type Highlight } from './stats/Highlights'
import TitleCards from './stats/TitleCards'
import { tmdbSrcSet } from '../lib/platform'
import Icon from './Icon'
import { Seg } from './ListKit'
import WhenGrid from './stats/WhenGrid'

export { seconds }
const PERIODS: Period[] = ['week', 'month', 'year', 'all']
/** Titles whose genres are looked up (one cached title request each). */
const GENRE_TITLES = 30
/** Shows beyond the most watched titles whose episode count is looked up for the completion card. */
const EXTRA_SHOWS = 20

/** Entries needed before the stats page shows numbers. */
export const STATS_MIN = 3

/** Finished titles and episodes, each counted once however often it was watched (history and stats agree). */
export const finishedCount = (list: HistoryEntry[]) =>
  new Set(list.filter((h) => h.finished).map((h) => `${h.item.type}:${h.item.id}:${h.season ?? 0}:${h.episode ?? 0}`)).size

const monthStart = (y: number, m: number) => new Date(y, m, 1).getTime()
const minutes = (s: number) => formatRuntime(Math.round(s / 60)) ?? '0'

type Bucket = { from: number; to: number; label: string; tip: string; movie: number; tv: number }

/** Bars for the chosen period: days for week/month, months for the year and longer spans. */
function buckets(period: Period, first: number, now: number): { list: Bucket[]; monthly: boolean } {
  const today = dayStart(now)
  const loc = locale()
  const dayTip = new Intl.DateTimeFormat(loc, { weekday: 'short', day: 'numeric', month: 'short' })
  const span = period === 'all' ? Math.round((today - dayStart(first)) / DAY) + 1 : 0
  if (period === 'week' || period === 'month' || (period === 'all' && span <= 31)) {
    const n = period === 'week' ? 7 : period === 'month' ? 30 : Math.max(span, 7)
    const short = new Intl.DateTimeFormat(loc, period === 'week' ? { weekday: 'short' } : { day: 'numeric' })
    const list: Bucket[] = []
    for (let i = n - 1; i >= 0; i--) {
      const d = new Date(today)
      d.setDate(d.getDate() - i)
      const from = d.getTime()
      const to = new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1).getTime()
      list.push({ from, to, label: short.format(d), tip: dayTip.format(d), movie: 0, tv: 0 })
    }
    return { list, monthly: false }
  }
  const nowD = new Date(now)
  const f = new Date(first)
  const count =
    period === 'year' ? 12 : Math.max(2, (nowD.getFullYear() - f.getFullYear()) * 12 + nowD.getMonth() - f.getMonth() + 1)
  const short = new Intl.DateTimeFormat(loc, { month: 'short' })
  const long = new Intl.DateTimeFormat(loc, { month: 'long', year: 'numeric' })
  const list: Bucket[] = []
  for (let i = count - 1; i >= 0; i--) {
    const y = nowD.getFullYear()
    const m = nowD.getMonth() - i
    const from = monthStart(y, m)
    list.push({ from, to: monthStart(y, m + 1), label: short.format(from), tip: long.format(from), movie: 0, tv: 0 })
  }
  return { list, monthly: true }
}

/** Longest run of calendar days in a row with something watched. */
function longestRun(days: number[]): { n: number; from: number; to: number } {
  const sorted = [...new Set(days)].sort((a, b) => a - b)
  let best = { n: 0, from: 0, to: 0 }
  let start = 0
  for (let i = 0; i < sorted.length; i++) {
    const prev = sorted[i - 1]
    const cur = sorted[i]!
    // DST days are 23 or 25 hours long, so compare calendar dates rather than exact milliseconds.
    if (prev === undefined || Math.round((cur - prev) / DAY) !== 1) start = cur
    const n = Math.round((cur - start) / DAY) + 1
    if (n > best.n) best = { n, from: start, to: cur }
  }
  return best
}

type Top = { item: Item; secs: number; keys: Set<string> }

/** Round steps for the hour axis, so it carries two to four clean lines. */
const STEPS = [0.5, 1, 2, 3, 5, 10, 20, 25, 50, 100, 200]
function hourAxis(peak: number): number[] {
  const hours = Math.max(peak / 3600, 1)
  const step = STEPS.find((x) => hours / x <= 4) ?? Math.ceil(hours / 4)
  return Array.from({ length: Math.ceil(hours / step) + 1 }, (_, n) => n * step)
}

export default function HistoryStats({ all }: { all: HistoryEntry[] }) {
  const { t } = useI18n()
  const [period, setPeriod] = useState<Period>('month')
  const now = Date.now()

  // Genres for the most watched titles of the whole history, from the shared title cache.
  const top = useMemo(() => {
    const per = new Map<string, { item: Item; secs: number }>()
    for (const h of all) {
      const k = `${h.item.type}:${h.item.id}`
      const v = per.get(k) ?? { item: h.item, secs: 0 }
      v.secs += seconds(h)
      per.set(k, v)
    }
    const ranked = [...per.values()].sort((a, b) => b.secs - a.secs).map((v) => v.item)
    // S9 needs the episode count of the shows too, so a few more shows join the most watched titles
    const head = ranked.slice(0, GENRE_TITLES)
    return [...head, ...ranked.slice(GENRE_TITLES).filter((i) => i.type === 'tv').slice(0, EXTRA_SHOWS)]
  }, [all])
  const details = useQueries({
    queries: top.map((i) => ({
      queryKey: ['title', i.type, i.id],
      queryFn: () => api.title(i.type, i.id),
      staleTime: 60 * 60_000,
    })),
  })
  const genresOf = new Map<string, string[]>()
  const factsOf = new Map<string, TitleFacts>()
  details.forEach((q, n) => {
    const i = top[n]
    if (i && q.data) {
      genresOf.set(`${i.type}:${i.id}`, q.data.genres.map((g) => g.name))
      factsOf.set(`${i.type}:${i.id}`, q.data.facts ?? {})
    }
  })

  const times = all.map((h) => new Date(h.watched_at).getTime())
  const first = Math.min(...times)
  const { list: bars, monthly } = buckets(period, first, now)
  const from = period === 'all' ? Math.min(first, bars[0]!.from) : bars[0]!.from
  const inside = all.filter((_, n) => times[n]! >= from)
  // Marked by hand counts as watched, never as time, session, day or hour.
  const timed = inside.filter((h) => !h.manual)

  let total = 0
  let movieS = 0
  let movieN = 0
  let epN = 0
  const doneN = finishedCount(inside)
  const days: number[] = []
  const titleS = new Map<string, Top>()
  const genreS = new Map<string, number>()
  let genreKnown = 0
  inside.forEach((h) => {
    const s = seconds(h)
    const at = new Date(h.watched_at).getTime()
    total += s
    if (!h.manual) days.push(dayStart(at))
    if (h.item.type === 'movie') {
      movieS += s
      movieN++
    } else {
      epN++
    }
    const key = `${h.item.type}:${h.item.id}`
    const top = titleS.get(key) ?? { item: h.item, secs: 0, keys: new Set<string>() }
    top.keys.add(`${h.season ?? 0}:${h.episode ?? 0}`)
    top.secs += s
    titleS.set(key, top)
    const bar = bars.find((b) => at >= b.from && at < b.to)
    if (bar) bar[h.item.type] += s
    const g = genresOf.get(`${h.item.type}:${h.item.id}`)
    if (g && g.length > 0 && s > 0) {
      genreKnown += s
      for (const name of g) genreS.set(name, (genreS.get(name) ?? 0) + s / g.length)
    }
  })
  const tvS = total - movieS
  const active = new Set(days).size
  const run = longestRun(days)
  const topTitles = [...titleS.values()].filter((x) => x.secs > 0).sort((a, b) => b.secs - a.secs).slice(0, 8)
  const genres = [...genreS.entries()].sort((a, b) => b[1] - a[1]).slice(0, 6)
  const ticks = hourAxis(Math.max(...bars.map((b) => b.movie + b.tv)))
  const axisTop = ticks[ticks.length - 1]! * 3600
  const hours = new Intl.NumberFormat(locale(), { style: 'unit', unit: 'hour', unitDisplay: 'narrow' })
  const shortDate = new Intl.DateTimeFormat(locale(), { day: 'numeric', month: 'short' })
  const pct = (n: number, of: number) => (of > 0 ? Math.round((n / of) * 100) : 0)
  const labelEvery = bars.length > 14 ? Math.ceil(bars.length / 8) : 1
  const loc = locale()

  // S2/S3: days of the period; "all" shows at least a whole year of calendar
  const dayMap = perDay(timed)
  const today = dayStart(now)
  const heatFrom = period === 'all' ? Math.min(dayStart(from), addDays(today, -364)) : from
  const cur = currentRun(new Set(dayMap.keys()), now)
  // S5: the same span right before (S12: the page gets the whole history, so nothing is cut off)
  const prevR = previousRange(period, from)
  const prevList = prevR ? all.filter((_, n) => times[n]! >= prevR.from && times[n]! < prevR.to) : []
  const prevS = prevList.reduce((a, h) => a + seconds(h), 0)
  const titles = titleCount(inside)
  const prevTitles = titleCount(prevList)
  const vsKey = period === 'week' ? 'hstat.vsweek' : period === 'month' ? 'hstat.vsmonth' : 'hstat.vsyear'
  const vs = change(total, prevS)

  // S1: highlights of the period
  const wdS = [0, 0, 0, 0, 0, 0, 0]
  inside.forEach((h) => (wdS[weekdayOf(new Date(h.watched_at).getTime())]! += seconds(h)))
  const favWd = wdS.indexOf(Math.max(...wdS))
  const best = bars.reduce((a, b) => (b.movie + b.tv > a.movie + a.tv ? b : a))
  const longest = inside.reduce<HistoryEntry | null>(
    (a, h) => (h.item.type === 'movie' && h.duration > 0 && (!a || h.duration > a.duration) ? h : a),
    null,
  )
  const rated = new Map<string, number>()
  inside.forEach((h) => h.item.rating && h.item.rating > 0 && rated.set(`${h.item.type}:${h.item.id}`, h.item.rating))
  const highs: Highlight[] = []
  if (genres.length > 0)
    highs.push({ key: 'genre', label: t('hstat.topGenre'), value: genres[0]![0], note: t('hstat.share', { n: pct(genres[0]![1], genreKnown) }) })
  else if (details.some((q) => q.isPending)) highs.push({ key: 'genre', label: t('hstat.topGenre'), value: '…', note: '\u00a0' /* keeps the line, so nothing below moves when the genre arrives */ })
  if (best.movie + best.tv > 0)
    highs.push({
      key: 'best',
      label: monthly ? t('hstat.bestMonth') : t('hstat.bestDay'),
      value: best.tip,
      note: minutes(best.movie + best.tv),
      data: { 'data-from': best.from, 'data-s': Math.round(best.movie + best.tv) },
    })
  if (total > 0)
    highs.push({
      key: 'weekday',
      label: t('hstat.favWeekday'),
      value: weekdayNames(loc, 'long')[favWd],
      note: t('hstat.share', { n: pct(wdS[favWd]!, total) }),
      data: { 'data-wd': favWd, 'data-s': Math.round(wdS[favWd]!) },
    })
  if (longest)
    highs.push({
      key: 'movie',
      label: t('hstat.longestMovie'),
      value: <Link to={titlePath(longest.item)}>{longest.item.title}</Link>,
      note: minutes(longest.duration),
      data: { 'data-id': longest.item.id, 'data-s': Math.round(longest.duration) },
    })
  if (doneN > 0) highs.push({ key: 'finished', label: t('hstat.finished'), value: doneN, note: t('hstat.finishedSub') })
  if (rated.size > 0) {
    const avg = [...rated.values()].reduce((a, b) => a + b, 0) / rated.size
    highs.push({
      key: 'rating',
      label: t('hstat.avgRating'),
      value: new Intl.NumberFormat(loc, { minimumFractionDigits: 1, maximumFractionDigits: 1 }).format(avg),
      note: t('hstat.ratingSub', { n: rated.size }),
      data: { 'data-avg': avg.toFixed(3) },
    })
  }

  const share = (label: string, n: number, sec: number, cls: string) => (
    <li>
      <i className={cls} />
      <span>{label}</span>
      <b>{n}</b>
      <span>{minutes(sec)}</span>
    </li>
  )

  return (
    <>
      <div className="ml-bar">
        <Seg
          value={period}
          options={PERIODS.map((id) => ({ id, label: t(`hstat.${id}`) }))}
          label={t('hstat.period')}
          onChange={setPeriod}
        />
        <p className="ml-count">{shortDate.formatRange(from, now)}</p>
      </div>

      {inside.length === 0 ? (
        <div className="ml-none">
          <p>{t('hstat.emptyPeriod')}</p>
          <button type="button" className="btn btn-glass btn-s" onClick={() => setPeriod('all')}>
            {t('hstat.all')}
          </button>
        </div>
      ) : (
        <div className="ms">
          <section className="ms-top">
            <div className="ms-time">
              <h2>{t('hstat.watchTime')}</h2>
              <p className="ms-big" data-testid="hs-total" data-seconds={Math.round(total)}>
                {minutes(total)}
              </p>
              {prevR && (
                <p className="ms-vs" data-testid="hs-cmp" data-prev={Math.round(prevS)} data-titles={titles} data-prev-titles={prevTitles}>
                  {vs === null || prevList.length === 0 ? (
                    t('hstat.prevEmpty')
                  ) : (
                    <>
                      <b>{`${vs > 0 ? '+' : vs < 0 ? '−' : '±'}${Math.abs(vs)} %`}</b> {t(vsKey)}
                    </>
                  )}
                </p>
              )}
              <ul className="ms-kinds">
                {share(t('hstat.movies'), movieN, movieS, 'is-movie')}
                {share(t('hstat.episodes'), epN, tvS, 'is-tv')}
              </ul>
            </div>

            <div className="ms-chart">
              <h2>{monthly ? t('hstat.perMonth') : t('hstat.perDay')}</h2>
              <div className="ms-plot">
                <div className="ms-axis" aria-hidden="true">
                  {ticks.map((h) => (
                    <span key={h} style={{ bottom: `${((h * 3600) / axisTop) * 100}%` }}>
                      {hours.format(h)}
                    </span>
                  ))}
                </div>
                <div className="ms-bars" style={{ ['--cols' as string]: bars.length }}>
                  {bars.map((b, n) => {
                    const sum = b.movie + b.tv
                    return (
                      <div
                        key={b.from}
                        className="ms-col"
                        role="img"
                        tabIndex={0}
                        aria-label={`${b.tip}: ${sum > 0 ? minutes(sum) : '0'}`}
                        data-side={n > bars.length * 0.7 ? 'left' : n < bars.length * 0.3 ? 'right' : undefined}
                      >
                        <div className="ms-stack" style={{ height: `${(sum / axisTop) * 100}%` }}>
                          {b.tv > 0 && <span className="is-tv" style={{ flexGrow: b.tv }} />}
                          {b.movie > 0 && <span className="is-movie" style={{ flexGrow: b.movie }} />}
                        </div>
                        {(bars.length - 1 - n) % labelEvery === 0 && (
                          <span className="ms-tick" aria-hidden="true">
                            {b.label}
                          </span>
                        )}
                        <span className="ms-tip" aria-hidden="true">
                          <b>{b.tip}</b>
                          {sum > 0 ? minutes(sum) : t('hstat.nothing')}
                          {b.movie > 0 && b.tv > 0 && (
                            <small>
                              {t('hstat.movies')} {minutes(b.movie)}, {t('hstat.episodes')} {minutes(b.tv)}
                            </small>
                          )}
                        </span>
                      </div>
                    )
                  })}
                </div>
              </div>
            </div>
          </section>

          {topTitles.length > 0 && (
            <section>
              <h2>{t('liste.topTitles')}</h2>
              <ol className="ms-covers">
                {topTitles.map((x) => (
                  <li key={`${x.item.type}:${x.item.id}`}>
                    <Link to={titlePath(x.item)}>
                      <span className="ms-cover">
                        {x.item.poster && <img src={x.item.poster} srcSet={tmdbSrcSet(x.item.poster)} sizes="180px" alt="" loading="lazy" decoding="async" />}
                      </span>
                      <b>{x.item.title}</b>
                      <small>
                        {minutes(x.secs)}
                        {x.item.type === 'tv' && `, ${t('hstat.epCount', { n: x.keys.size })}`}
                      </small>
                    </Link>
                  </li>
                ))}
              </ol>
            </section>
          )}

          <div className="ms-two">
            {genres.length > 0 && (
              <section>
                <h2>{t('liste.genres')}</h2>
                <ul className="ms-genres">
                  {genres.map(([name, sec]) => (
                    <li key={name}>
                      <span>{name}</span>
                      <i aria-hidden="true">
                        <i style={{ width: `${(sec / genres[0]![1]) * 100}%` }} />
                      </i>
                      <b>{pct(sec, genreKnown)} %</b>
                    </li>
                  ))}
                </ul>
              </section>
            )}
            <WhenGrid grid={whenGrid(timed)} fmt={minutes} />
          </div>

          <section>
            <h2>{t('liste.streaks')}</h2>
            <div className="ms-runs">
              <dl>
                <div data-testid="hs-current" data-n={cur.n}>
                  <dt>{t('hstat.current')}</dt>
                  <dd>{t('hstat.days', { n: cur.n })}</dd>
                  <dd>{cur.n === 0 ? t('hstat.currentNone') : cur.open ? t('hstat.currentOpen') : t('hstat.currentOn')}</dd>
                </div>
                <div>
                  <dt>{t('hstat.longest')}</dt>
                  <dd>{t('hstat.days', { n: run.n })}</dd>
                  <dd>{run.n > 1 ? shortDate.formatRange(run.from, run.to) : run.n === 1 ? shortDate.format(run.from) : ''}</dd>
                </div>
                <div>
                  <dt>{t('hstat.perActive')}</dt>
                  <dd>{minutes(total / Math.max(active, 1))}</dd>
                  <dd>{t('hstat.activeDays', { n: active })}</dd>
                </div>
              </dl>
              <Heatmap from={heatFrom} now={now} days={dayMap} fmt={minutes} />
            </div>
          </section>

          <details className="ms-more">
            <summary>
              {t('liste.moreStats')}
              <Icon name="down" size={18} />
            </summary>
            <div className="hs-grid">
              <Highlights title={t('hstat.highlights')} items={highs} />
              <TitleCards inside={inside} all={all} facts={factsOf} pending={details.some((q) => q.isPending)} />
            </div>
            <p className="hs-note" data-testid="hs-scope" data-n={all.length}>
              {t('hstat.scope', { n: all.length })}
            </p>
          </details>
        </div>
      )}
    </>
  )
}
