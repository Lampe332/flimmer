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

type Show = { item: Item; eps: number; secs: number }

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

  if (all.length < STATS_MIN) {
    return (
      <section className="hs hs-void" aria-label={t('hstat.title')}>
        <p>{t('hstat.empty')}</p>
      </section>
    )
  }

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
  const shows = new Map<number, Show & { keys: Set<string> }>()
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
      const sh = shows.get(h.item.id) ?? { item: h.item, eps: 0, secs: 0, keys: new Set<string>() }
      sh.keys.add(`${h.season ?? 0}:${h.episode ?? 0}`)
      sh.eps = sh.keys.size
      sh.secs += s
      shows.set(h.item.id, sh)
    }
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
  const topShows = [...shows.values()].sort((a, b) => b.secs - a.secs || b.eps - a.eps).slice(0, 5)
  const genres = [...genreS.entries()].sort((a, b) => b[1] - a[1]).slice(0, 6)
  const peak = Math.max(...bars.map((b) => b.movie + b.tv), 1)
  // Round the axis top up to whole hours so the grid line reads cleanly.
  const axisTop = Math.max(3600, Math.ceil(peak / 3600) * 3600)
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
  const delta = (p: number | null, label: string, id: string) => (
    <span className="hs-delta" data-testid={id} data-pct={p ?? ''} data-dir={p === null ? undefined : p > 0 ? 'up' : p < 0 ? 'down' : 'flat'}>
      <b>{p === null ? '–' : `${p > 0 ? '+' : p < 0 ? '−' : '±'}${Math.abs(p)} %`}</b>
      {label}
    </span>
  )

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

  return (
    <section className="hs" aria-label={t('hstat.title')}>
      <header className="hs-head">
        <h2 className="hs-range">
          {shortDate.format(from)} – {shortDate.format(now)}
        </h2>
        <div className="lx-seg" role="group" aria-label={t('hstat.period')}>
          {PERIODS.map((p) => (
            <button key={p} type="button" className="lx-seg-btn" aria-pressed={period === p} onClick={() => setPeriod(p)}>
              {t(`hstat.${p}`)}
            </button>
          ))}
        </div>
      </header>

      {inside.length === 0 ? (
        <p className="hs-void-period">{t('hstat.emptyPeriod')}</p>
      ) : (
        <div className="hs-grid">
          <div className="hs-card hs-hero">
            <p className="hs-label">{t('hstat.watchTime')}</p>
            <p className="hs-big" data-testid="hs-total" data-seconds={Math.round(total)}>
              {minutes(total)}
            </p>
            <p className="hs-sub">
              <span>{t('hstat.sessions', { n: timed.length })}</span>
              <span>{t('hstat.activeDays', { n: active })}</span>
            </p>
            {prevR && (
              <div className="hs-cmp" data-testid="hs-cmp" data-prev={Math.round(prevS)} data-titles={titles} data-prev-titles={prevTitles}>
                {prevList.length > 0 && (
                  <>
                    {delta(change(total, prevS), t('hstat.watchTime'), 'hs-cmp-time')}
                    {delta(change(titles, prevTitles), t('hstat.titles'), 'hs-cmp-titles')}
                  </>
                )}
                <p className="hs-cmp-sub">
                  {t(vsKey)} · {prevList.length > 0 ? t('hstat.prevWas', { time: minutes(prevS), n: prevTitles }) : t('hstat.prevEmpty')}
                </p>
              </div>
            )}
            <div className="hs-split" role="img" aria-label={`${t('hstat.movies')} ${pct(movieS, total)} %, ${t('hstat.episodes')} ${pct(tvS, total)} %`}>
              {movieS > 0 && <span className="hs-seg hs-movie" style={{ flexGrow: movieS }} />}
              {tvS > 0 && <span className="hs-seg hs-tv" style={{ flexGrow: tvS }} />}
            </div>
            <ul className="hs-legend">
              <li>
                <i className="hs-dot hs-movie" />
                <span className="hs-legend-name">{t('hstat.movies')}</span>
                <b>{movieN}</b>
                <span className="hs-legend-time">{minutes(movieS)}</span>
              </li>
              <li>
                <i className="hs-dot hs-tv" />
                <span className="hs-legend-name">{t('hstat.episodes')}</span>
                <b>{epN}</b>
                <span className="hs-legend-time">{minutes(tvS)}</span>
              </li>
            </ul>
          </div>

          <div className="hs-card hs-chart">
            <p className="hs-label">{monthly ? t('hstat.perMonth') : t('hstat.perDay')}</p>
            <div className="hs-plot" style={{ ['--cols' as string]: bars.length }}>
              <span className="hs-axis" aria-hidden="true">
                {new Intl.NumberFormat(locale(), { style: 'unit', unit: 'hour', unitDisplay: 'short' }).format(axisTop / 3600)}
              </span>
              {bars.map((b, n) => {
                const sum = b.movie + b.tv
                return (
                  <div key={b.from} className="hs-col" style={{ ['--i' as string]: n }} tabIndex={0} aria-label={`${b.tip}: ${sum > 0 ? minutes(sum) : '0'}`}>
                    <div className="hs-stack" style={{ height: `${(sum / axisTop) * 100}%` }}>
                      {b.tv > 0 && <span className="hs-tv" style={{ flexGrow: b.tv }} />}
                      {b.movie > 0 && <span className="hs-movie" style={{ flexGrow: b.movie }} />}
                    </div>
                    <span className="hs-tick" aria-hidden="true">
                      {(bars.length - 1 - n) % labelEvery === 0 ? b.label : ''}
                    </span>
                    <span className="hs-tip" aria-hidden="true">
                      <b>{b.tip}</b>
                      {sum > 0 ? minutes(sum) : '0'}
                      {b.movie > 0 && b.tv > 0 && (
                        <small>
                          {t('hstat.movies')} {minutes(b.movie)} / {t('hstat.episodes')} {minutes(b.tv)}
                        </small>
                      )}
                    </span>
                  </div>
                )
              })}
            </div>
          </div>

          <Highlights title={t('hstat.highlights')} items={highs} />

          <dl className="hs-facts">
            <div className="hs-fact hs-fact-now" data-testid="hs-current" data-n={cur.n}>
              <dt>{t('hstat.current')}</dt>
              <dd>{t('hstat.days', { n: cur.n })}</dd>
              <p>{cur.n === 0 ? t('hstat.currentNone') : cur.open ? t('hstat.currentOpen') : t('hstat.currentOn')}</p>
              <span className="hs-run" aria-hidden="true">
                <span style={{ width: `${run.n > 0 ? (cur.n / run.n) * 100 : 0}%` }} />
              </span>
            </div>
            <div className="hs-fact">
              <dt>{t('hstat.longest')}</dt>
              <dd>{t('hstat.days', { n: run.n })}</dd>
              <p>
                {run.n > 1
                  ? `${shortDate.format(run.from)} – ${shortDate.format(run.to)}`
                  : shortDate.format(run.from)}
              </p>
            </div>
            <div className="hs-fact">
              <dt>{t('hstat.perActive')}</dt>
              <dd>{minutes(total / Math.max(active, 1))}</dd>
              <p>{t('hstat.activeDays', { n: active })}</p>
            </div>
            <div className="hs-fact">
              <dt>{t('hstat.finished')}</dt>
              <dd>{doneN}</dd>
              <p>{t('hstat.finishedSub')}</p>
            </div>
          </dl>

          <Heatmap from={heatFrom} now={now} days={dayMap} fmt={minutes} />
          <WhenGrid grid={whenGrid(timed)} fmt={minutes} />

          {topShows.length > 0 && (
            <div className="hs-card hs-shows">
              <p className="hs-label">{t('hstat.topShows')}</p>
              <ol>
                {topShows.map((s) => (
                  <li key={s.item.id}>
                    <Link to={titlePath(s.item)} className="hs-show">
                      <span className="hs-cover">{s.item.poster && <img src={s.item.poster} srcSet={tmdbSrcSet(s.item.poster)} sizes="46px" alt="" width={46} height={69} decoding="async" />}</span>
                      <span className="hs-show-body">
                        <span className="hs-show-title">{s.item.title}</span>
                        <span className="hs-show-meta">
                          <span>{t('hstat.epCount', { n: s.eps })}</span>
                          <span>{minutes(s.secs)}</span>
                        </span>
                        <span className="hs-meter" aria-hidden="true">
                          <span style={{ width: `${(s.secs / topShows[0]!.secs) * 100}%` }} />
                        </span>
                      </span>
                    </Link>
                  </li>
                ))}
              </ol>
            </div>
          )}

          {genres.length > 0 && (
            <div className={`hs-card hs-genres${topShows.length === 0 ? ' hs-wide' : ''}`}>
              <p className="hs-label">{t('hstat.genres')}</p>
              <ul>
                {genres.map(([name, s]) => (
                  <li key={name}>
                    <span className="hs-genre-name">{name}</span>
                    <span className="hs-genre-pct">{pct(s, genreKnown)} %</span>
                    <span className="hs-meter" aria-hidden="true">
                      <span style={{ width: `${(s / genres[0]![1]) * 100}%` }} />
                    </span>
                  </li>
                ))}
              </ul>
              <p className="hs-note">{t('hstat.genresNote', { n: top.length })}</p>
            </div>
          )}

          <TitleCards inside={inside} all={all} facts={factsOf} pending={details.some((q) => q.isPending)} fmt={minutes} />
          <p className="hs-scope" data-testid="hs-scope" data-n={all.length}>
            {t('hstat.scope', { n: all.length })}
          </p>
        </div>
      )}
    </section>
  )
}
