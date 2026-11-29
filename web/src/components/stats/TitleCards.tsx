import { useState, type ReactNode } from 'react'
import { Link } from 'react-router'
import { titlePath, type HistoryEntry, type Item, type TitleFacts } from '../../lib/api'
import { useI18n } from '../../i18n'
import { locale } from '../../lib/format'
import BarList from './BarList'
import { factRows, releaseYears, repeats, showsDone, topMovies } from './titles'

const SHOWN = 5

function Title({ item, meta, fill, extra }: { item: Item; meta: ReactNode; fill: number; extra?: ReactNode }) {
  return (
    <Link to={titlePath(item)} className="hs-show">
      <span className="hs-cover">{item.poster && <img src={item.poster} alt="" loading="lazy" decoding="async" />}</span>
      <span className="hs-show-body">
        <span className="hs-show-title">
          {item.title}
          {extra}
        </span>
        <span className="hs-show-meta">{meta}</span>
        <span className="hs-meter" aria-hidden="true">
          <span style={{ width: `${Math.min(1, fill) * 100}%` }} />
        </span>
      </span>
    </Link>
  )
}

/** S6 to S9: top movies, titles watched again, finished shows, release years and where the titles come from. */
export default function TitleCards({
  inside,
  all,
  facts,
  pending,
  fmt,
}: {
  inside: HistoryEntry[]
  all: HistoryEntry[]
  facts: Map<string, TitleFacts>
  pending: boolean
  fmt: (s: number) => string
}) {
  const { t } = useI18n()
  const [allDone, setAllDone] = useState(false)
  const loc = locale()
  const movies = topMovies(inside)
  const again = repeats(inside).slice(0, SHOWN)
  const episodes = new Map<number, number>()
  facts.forEach((f, k) => k.startsWith('tv:') && f.number_of_episodes && episodes.set(Number(k.slice(3)), f.number_of_episodes))
  const done = showsDone(inside, all, episodes)
  const doneN = done.filter((d) => d.done).length
  const years = releaseYears(inside)
  const origin = factRows(inside, facts)
  const region = new Intl.DisplayNames(loc, { type: 'region' })
  const language = new Intl.DisplayNames(loc, { type: 'language' })
  const named = (f: (c: string) => string | undefined) => (r: { name: string }) => {
    try {
      return f(r.name) ?? r.name
    } catch {
      return r.name
    }
  }
  const count = (r: { n: number }) => t('hstat.titleCount', { n: r.n })

  const cards: { key: string; node: (cls: string) => ReactNode }[] = []
  if (movies.length > 0)
    cards.push({
      key: 'movies',
      node: (cls) => (
        <div key="movies" className={`hs-card hs-list hs-movies${cls}`}>
          <p className="hs-label">{t('hstat.topMovies')}</p>
          <ol>
            {movies.map((m) => (
              <li key={m.item.id} data-id={m.item.id} data-s={Math.round(m.secs)} data-views={m.views}>
                <Title
                  item={m.item}
                  fill={m.secs / movies[0]!.secs}
                  meta={
                    <>
                      <span>{m.views > 0 ? t('hstat.viewCount', { n: m.views }) : t('hstat.started')}</span>
                      <span>{fmt(m.secs)}</span>
                    </>
                  }
                />
              </li>
            ))}
          </ol>
        </div>
      ),
    })
  if (again.length > 0)
    cards.push({
      key: 'again',
      node: (cls) => (
        <div key="again" className={`hs-card hs-list hs-again${cls}`}>
          <p className="hs-label">{t('hstat.rewatched')}</p>
          <ol>
            {again.map((r) => (
              <li key={`${r.item.type}:${r.item.id}`} data-key={`${r.item.type}:${r.item.id}`} data-n={r.n}>
                <Title
                  item={r.item}
                  fill={r.n / again[0]!.n}
                  meta={<span>{r.eps ? t('hstat.rewatchEps', { n: r.n }) : t('hstat.viewCount', { n: r.n })}</span>}
                />
              </li>
            ))}
          </ol>
        </div>
      ),
    })
  if (done.length > 0)
    cards.push({
      key: 'done',
      node: (cls) => (
        <div key="done" className={`hs-card hs-list hs-done${cls}`} data-started={done.length} data-done={doneN}>
          <div className="hs-card-head">
            <p className="hs-label">{t('hstat.done')}</p>
            <p className="hs-done-sum">
              <b>{doneN}</b>/{done.length} <span>{t('hstat.doneSum')}</span>
            </p>
          </div>
          <ol>
            {(allDone ? done : done.slice(0, SHOWN)).map((d) => (
              <li key={d.item.id} data-id={d.item.id} data-x={d.x} data-y={d.y ?? ''} data-done={d.done ? 1 : 0}>
                <Title
                  item={d.item}
                  fill={d.y ? d.x / d.y : 0}
                  extra={d.done ? <span className="hs-done-mark">{t('hstat.doneMark')}</span> : null}
                  meta={
                    <>
                      <span>{d.y ? t('hstat.epOf', { x: d.x, y: d.y }) : t('hstat.epCount', { n: d.x })}</span>
                      {d.y ? <span>{Math.round((Math.min(d.x, d.y) / d.y) * 100)} %</span> : pending ? <span>…</span> : null}
                    </>
                  }
                />
              </li>
            ))}
          </ol>
          {done.length > SHOWN && (
            <button type="button" className="hs-more" aria-expanded={allDone} onClick={() => setAllDone(!allDone)}>
              {allDone ? t('hstat.showLess') : t('hstat.showAll', { n: done.length })}
            </button>
          )}
          <p className="hs-note">{t('hstat.doneNote')}</p>
        </div>
      ),
    })
  if (years.rows.length > 0)
    cards.push({
      key: 'years',
      node: (cls) => (
        <div key="years" className={`hs-card hs-years${cls}`}>
          <BarList
            id="years"
            label={<span className="hs-label">{t('hstat.years')}</span>}
            rows={years.rows}
            shown={8}
            name={(r) => (years.decades ? t('hstat.decade', { n: r.name }) : r.name)}
            value={count}
            accent
          />
        </div>
      ),
    })

  // pairs side by side (7 + 5 columns); a card left alone takes the whole row
  const out = cards.map((c, n) => {
    const paired = n % 2 === 0 ? n + 1 < cards.length : true
    return c.node(!paired ? ' hs-wide' : n % 2 === 0 ? ' hs-major' : ' hs-minor')
  })

  const known = origin.known > 0
  return (
    <>
      {out}
      {(known || pending) && (
        <div className="hs-card hs-origin" data-known={origin.known}>
          <p className="hs-label">{t('hstat.origin')}</p>
          {known ? (
            <div className="hs-origin-grid">
              <BarList id="studios" label={t('hstat.studios')} rows={origin.studios} value={count} accent />
              {origin.networks.length > 0 && <BarList id="networks" label={t('hstat.networks')} rows={origin.networks} value={count} />}
              <BarList id="countries" label={t('hstat.countries')} rows={origin.countries} name={named((c) => region.of(c))} value={count} />
              <BarList id="languages" label={t('hstat.languages')} rows={origin.languages} name={named((c) => language.of(c))} value={count} />
            </div>
          ) : (
            <p className="hs-bars-none">…</p>
          )}
          {known && <p className="hs-note">{t('hstat.originNote', { n: origin.known })}</p>}
        </div>
      )}
    </>
  )
}
