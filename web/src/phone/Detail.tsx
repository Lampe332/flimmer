import { lazy, Suspense, useEffect, useMemo, useRef, useState } from 'react'
import { useQuery, useQueryClient, type QueryClient } from '@tanstack/react-query'
import { Link, useNavigate, useParams, useSearchParams } from 'react-router'
import { DismissNote } from '../components/DismissChip'
import Icon from '../components/Icon'
import PersonPanel, { initials, usePersonOpener } from '../components/PersonPanel'
import PosterCard from '../components/PosterCard'
import Row from '../components/Row'
import { ErrorState } from '../components/States'
import { localeOf, useI18n, type Key } from '../i18n'
import { api, isMediaType, playPath, type Details, type Item, type MediaType } from '../lib/api'
import { formatDate, formatRating, formatRuntime } from '../lib/format'
import { phoneImage } from '../lib/platform'
import { epCode, ratio, remaining, resumeTarget, useMarkTitle, useProgress } from '../lib/progress'
import { useTitle } from '../lib/title'
import { torrentApi, torrentPlayPath } from '../lib/torrents'
import NotFound from '../pages/NotFound'
import Episodes, { Bar } from './detail-episodes'
import Actions from './detail-more'
import { FreeWatch, WhereToWatch } from './detail-watch'
import './detail.css'

const TrailerModal = lazy(() => import('../components/TrailerModal'))
const DownloadDialog = lazy(() => import('../components/DownloadDialog'))

/** The season a series starts with: the first numbered one, specials only when nothing else exists. */
const firstNumbered = (seasons: { season_number: number }[]) => (seasons.find((s) => s.season_number >= 1) ?? seasons[0])?.season_number

/** The first object of this title in any loaded list that `ok` accepts. */
function find(v: unknown, type: string, id: number, ok: (o: Record<string, unknown>) => boolean, depth = 0): Item | null {
  if (!v || typeof v !== 'object' || depth > 5) return null
  const o = v as Record<string, unknown>
  if (o.id === id && o.type === type && typeof o.title === 'string' && ok(o)) return o as unknown as Item
  for (const k in o) {
    const hit = typeof o[k] === 'object' ? find(o[k], type, id, ok, depth + 1) : null
    if (hit) return hit
  }
  return null
}
const cached = (qc: QueryClient, type: string, id: number, field: 'logo_path' | 'backdrop') => {
  for (const q of qc.getQueryCache().getAll()) {
    if (q.queryKey[0] === 'title') continue
    const hit = find(q.state.data, type, id, (o) => typeof o[field] === 'string' && !!o[field])
    if (hit) return hit
  }
  return null
}

const calm = () => document.documentElement.dataset.motion === 'reduce' || window.matchMedia('(prefers-reduced-motion: reduce)').matches

export default function PhoneDetail() {
  const { type, id: raw } = useParams()
  const id = Number(raw)
  const valid = isMediaType(type) && Number.isInteger(id) && id > 0
  const { t } = useI18n()
  const qc = useQueryClient()
  const q = useQuery({ queryKey: ['title', type, id], queryFn: () => api.title(type as MediaType, id), enabled: valid, networkMode: 'always' })
  useTitle(q.data?.title)
  const seen = useMemo(() => (valid ? cached(qc, type, id, 'backdrop') : null), [qc, valid, type, id])
  const logo = useMemo(() => (valid ? (cached(qc, type, id, 'logo_path')?.logo_path ?? null) : null), [qc, valid, type, id])

  if (!valid) return <NotFound />
  if (q.error) return <ErrorState error={q.error} onRetry={() => void q.refetch()} page />
  if (q.isPending)
    return (
      <article className="pd" role="status" aria-busy="true" aria-label={t('common.loading')}>
        <TopBar title="" solid={false} />
        <Stage item={seen} />
        <div className="pd-head">
          {seen ? <p className="pd-title">{seen.title}</p> : <div className="skel pd-skel-title" />}
          <div className="skel skel-line pd-skel-meta" />
          <div className="skel pd-skel-play" />
        </div>
      </article>
    )
  return <Loaded key={`${type}-${id}`} d={q.data} logo={q.data.logo_path ?? logo} />
}

function Loaded({ d, logo }: { d: Details; logo: string | null }) {
  const { t, lang } = useI18n()
  const [params, setParams] = useSearchParams()
  const [trailer, setTrailer] = useState(false)
  const [download, setDownload] = useState(false)
  const [plot, setPlot] = useState(false)
  const openPerson = usePersonOpener()
  const progress = useProgress(d.type, d.id)
  const markTitle = useMarkTitle(d.type, d.id)
  const tv = d.type === 'tv'
  const rows = progress.data ?? []

  // ---- where playing goes on
  const first = firstNumbered(d.seasons) ?? 1
  const resume = tv ? resumeTarget(rows, d.seasons) : null
  const target = resume ? { s: resume.s, e: resume.e } : { s: first, e: 1 }
  const row = tv ? resume?.row : rows[0]
  const started = row && !row.finished && row.position >= 30 ? row : undefined
  const going = !!started || !!resume
  const local = useQuery({
    queryKey: ['local-file', d.type, d.id, tv ? target.s : undefined, tv ? target.e : undefined],
    queryFn: () => torrentApi.local(d.type, d.id, tv ? target.s : undefined, tv ? target.e : undefined),
    enabled: !progress.isPending,
    retry: false,
  })
  const file = local.data?.completed ? local.data : undefined
  const playTo = file ? torrentPlayPath(file.torrent_id, file.file) : tv ? playPath('tv', d.id, target.s, target.e) : playPath('movie', d.id)
  const code = tv ? epCode(target.s, target.e) : null
  const left = started ? remaining(started.position, started.duration) : null
  const seen = rows.some((r) => r.finished) && (!tv || !resume)
  const toggleSeen = () => markTitle.mutate({ watched: !seen, meta: { item: d } })

  // ---- chosen season
  const wish = params.get('staffel')?.trim() ?? ''
  const has = (n: number | undefined): n is number => d.seasons.some((s) => s.season_number === n)
  const wished = /^\d+$/.test(wish) ? Number(wish) : undefined
  const season = has(wished) ? wished : has(resume?.s) ? resume.s : first
  const pickSeason = (n: number) => {
    if (n !== wished) setParams({ staffel: String(n) }, { replace: true, preventScrollReset: true })
  }

  // ---- slim bar: title once the big one is gone, play once the button is gone
  const head = useRef<HTMLHeadingElement>(null)
  const play = useRef<HTMLAnchorElement>(null)
  const [past, setPast] = useState({ title: false, play: false })
  useEffect(() => {
    const io = new IntersectionObserver(
      (list) =>
        setPast((was) => {
          const now = { ...was }
          for (const x of list) now[x.target === head.current ? 'title' : 'play'] = !x.isIntersecting && x.boundingClientRect.top < 100
          return now
        }),
      { rootMargin: '-58px 0px 0px 0px' },
    )
    if (head.current) io.observe(head.current)
    if (play.current) io.observe(play.current)
    return () => io.disconnect()
  }, [])

  const facts = [
    d.year,
    tv && d.seasons.length > 0 && seasonCount(d, t),
    formatRuntime(d.runtime),
    d.certification && (/^\d+$/.test(d.certification) ? t('extra.age', { n: d.certification }) : d.certification),
  ].filter(Boolean)
  const rating = formatRating(d.rating)
  const set = d.facts?.collection
  const parts = (set?.parts ?? []).filter((p) => p.id !== d.id && p.poster)
  // a part of the series of films stands in its own row already
  const similar = d.recommendations.filter((r) => r.poster && !(r.type === d.type && parts.some((p) => p.id === r.id)))

  return (
    <article className="pd">
      <TopBar title={d.title} solid={past.title} play={past.play ? { to: playTo, label: `${t('common.play')}: ${d.title}` } : undefined} />
      <Stage item={d} />
      <div className="pd-head">
        <h1 ref={head} className={`pd-title${d.title.length > 34 ? ' is-long' : ''}`}>
          <Name title={d.title} logo={logo} />
        </h1>
        <p className="pd-meta">
          {facts.map((f) => (
            <span key={String(f)}>{f}</span>
          ))}
          {rating && (
            <span className="pd-star">
              <Icon name="star" size={15} solid />
              {rating}
            </span>
          )}
          {seen && (
            <span className="pd-meta-seen">
              <Icon name="check" size={16} stroke={2.6} />
              {t('ep.seen')}
            </span>
          )}
        </p>
        <Link ref={play} to={playTo} className="pd-play" aria-busy={progress.isPending || undefined}>
          <Icon name="play" size={22} solid />
          <span>
            {t(going ? 'home.continue' : 'common.play')}
            {code && <b> {code}</b>}
            {left && <small>{left}</small>}
          </span>
        </Link>
        {started && started.duration > 0 && <Bar k={ratio(started.position, started.duration)} />}
        {file && (
          <p className="pd-local">
            <Icon name="download" size={16} />
            {t('ep.onDevice')}
          </p>
        )}
        {local.data?.missing && <p className="pd-local">{t('detail.fileMissing')}</p>}
        <Actions d={d} seen={seen} onSeen={toggleSeen} onTrailer={() => setTrailer(true)} onDownload={() => setDownload(true)} season={tv ? season : undefined} />
        <DismissNote item={d} />
        <Plot text={d.overview} open={plot} onToggle={() => setPlot(!plot)} />
        {d.genres.length > 0 && (
          <p className="pd-genres" aria-label={t('detail.genres')}>
            {d.genres.map((g) => (
              <Link key={g.id} to={`${tv ? '/serien' : '/filme'}?genre=${g.id}`}>
                {g.name}
              </Link>
            ))}
          </p>
        )}
      </div>

      {tv && d.seasons.length > 0 && <Episodes d={d} season={season} target={target} onSeason={pickSeason} onDownload={() => setDownload(true)} />}
      {!progress.isPending && <FreeWatch type={d.type} id={d.id} s={tv ? target.s : undefined} e={tv ? target.e : undefined} />}
      <WhereToWatch type={d.type} id={d.id} />

      {d.cast.length > 0 && (
        <section className="pd-sec" aria-labelledby="pd-cast">
          <h2 id="pd-cast">{t('detail.cast')}</h2>
          <ul className="pd-swipe pd-cast">
            {d.cast.map((c) => {
              const body = (
                <>
                  <span className="pd-face">{c.profile ? <img src={c.profile} alt="" loading="lazy" decoding="async" width={72} height={72} /> : <span aria-hidden="true">{initials(c.name)}</span>}</span>
                  <span className="pd-cast-name">{c.name}</span>
                  {c.character && <span className="pd-cast-role">{c.character}</span>}
                </>
              )
              return (
                <li key={`${c.id}-${c.name}-${c.character}`}>
                  {c.id ? (
                    <button type="button" aria-label={t('person.open', { name: c.name })} onClick={(e) => openPerson(c.id!, e.currentTarget)}>
                      {body}
                    </button>
                  ) : (
                    <div>{body}</div>
                  )}
                </li>
              )
            })}
          </ul>
        </section>
      )}
      <PersonPanel />

      {set && parts.length > 0 && (
        <Row title={`${t('detail.partOf')} ${set.name}`} look="poster">
          {parts.map((p) => (
            <PosterCard key={p.id} item={p as Item} />
          ))}
        </Row>
      )}
      {similar.length > 0 && (
        <Row title={t('detail.recommendations')} look="poster">
          {similar.map((r) => (
            <PosterCard key={`${r.type}-${r.id}`} item={r} />
          ))}
        </Row>
      )}
      <Facts d={d} lang={lang} />

      {download && (
        <Suspense fallback={null}>
          <DownloadDialog d={d} season={tv ? season : undefined} onClose={() => setDownload(false)} />
        </Suspense>
      )}
      {trailer && d.trailer_youtube_key && (
        <Suspense fallback={null}>
          <TrailerModal youtubeKey={d.trailer_youtube_key} title={d.title} onClose={() => setTrailer(false)} />
        </Suspense>
      )}
    </article>
  )
}

function seasonCount(d: Details, t: ReturnType<typeof useI18n>['t']) {
  const n = d.seasons.filter((s) => s.season_number > 0).length || d.seasons.length
  return n === 1 ? t('htitel.seasonOne') : t('htitel.seasonCount', { n })
}

/** Back (and search) over the picture; once the big title is scrolled away, a solid bar with title and play. */
function TopBar({ title, solid, play }: { title: string; solid: boolean; play?: { to: string; label: string } }) {
  const navigate = useNavigate()
  const { t } = useI18n()
  return (
    <div className={`pd-top${solid ? ' is-solid' : ''}`}>
      <button type="button" className="pd-top-btn" aria-label={t('player.back')} onClick={() => ((window.history.state?.idx ?? 0) > 0 ? navigate(-1) : navigate('/'))}>
        <span>
          <Icon name="arrowLeft" size={22} />
        </span>
      </button>
      <p className="pd-top-title" aria-hidden="true">
        {title}
      </p>
      {play ? (
        <Link to={play.to} className="pd-top-btn is-play" aria-label={play.label}>
          <span>
            <Icon name="play" size={18} solid />
          </span>
        </Link>
      ) : (
        <Link to="/suche" className="pd-top-btn" aria-label={t('nav.search')}>
          <span>
            <Icon name="search" size={22} />
          </span>
        </Link>
      )}
    </div>
  )
}

/** The picture on top. It scrolls a little slower than the page (transform only). */
function Stage({ item }: { item: Item | null }) {
  const pic = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (calm()) return
    let frame = 0
    const move = () => {
      frame = 0
      if (pic.current && window.scrollY < 500) pic.current.style.transform = `translate3d(0, ${Math.round(Math.max(0, window.scrollY) * 0.3)}px, 0)`
    }
    const on = () => {
      if (!frame) frame = requestAnimationFrame(move)
    }
    window.addEventListener('scroll', on, { passive: true })
    return () => {
      window.removeEventListener('scroll', on)
      cancelAnimationFrame(frame)
    }
  }, [])
  const src = item?.backdrop ? phoneImage(item.backdrop, 'wide') : item?.poster
  return (
    <div className={`pd-stage${item && !src ? ' is-bare' : item && !item.backdrop ? ' is-tall' : ''}`} aria-hidden="true">
      <div className="pd-pic" ref={pic}>
        {src ? <img src={src} alt="" className={item?.backdrop ? undefined : 'is-poster'} decoding="async" fetchPriority="high" /> : item && <Icon name="film" size={56} stroke={1.2} />}
      </div>
    </div>
  )
}

/** The film's own lettering when known, else its name. */
function Name({ title, logo }: { title: string; logo: string | null }) {
  const [bad, setBad] = useState(false)
  if (!logo || bad) return <>{title}</>
  return <img className="pd-logo" src={logo} alt={title} onError={() => setBad(true)} />
}

/** Three lines; a tap anywhere on the text shows the rest. Short texts are plain text. */
function Plot({ text, open, onToggle }: { text: string; open: boolean; onToggle: () => void }) {
  const { t } = useI18n()
  const box = useRef<HTMLSpanElement>(null)
  const [more, setMore] = useState(false)
  useEffect(() => {
    const el = box.current
    if (!el || open) return
    const check = () => el.isConnected && setMore(el.scrollHeight > el.clientHeight + 2)
    check()
    void document.fonts?.ready.then(check)
    const ro = new ResizeObserver(check)
    ro.observe(el)
    return () => ro.disconnect()
    // `more` swaps the element around the text, so the new one has to be watched
  }, [text, open, more])
  if (!text) return <p className="pd-quiet">{t('detail.noOverview')}</p>
  const body = (
    <span ref={box} className={`pd-plot-text${open ? ' is-open' : ''}`}>
      {text}
    </span>
  )
  if (!more) return <p className="pd-plot">{body}</p>
  return (
    <button type="button" className="pd-plot" aria-expanded={open} onClick={onToggle}>
      {body}
      <span className={`pd-turn${open ? ' is-up' : ''}`}>
        <Icon name="down" size={18} />
      </span>
    </button>
  )
}

const STATUS: Record<string, Key> = {
  'Returning Series': 'detail.stReturning',
  Ended: 'detail.stEnded',
  Canceled: 'detail.stCanceled',
  'In Production': 'detail.stProduction',
  Planned: 'detail.stPlanned',
  'Post Production': 'detail.stPost',
  Rumored: 'detail.stRumored',
  Pilot: 'detail.stPilot',
}

function Facts({ d, lang }: { d: Details; lang: Parameters<typeof localeOf>[0] }) {
  const { t } = useI18n()
  const f = d.facts
  if (!f) return null
  const locale = localeOf(lang)
  const name = (kind: 'language' | 'region', code: string) => {
    try {
      return new Intl.DisplayNames([locale], { type: kind }).of(code) ?? code
    } catch {
      return code
    }
  }
  const status = f.status ? STATUS[f.status] : undefined
  const list: [string, string | null | undefined | false][] = [
    [t('detail.crewCreator'), f.creators?.join(', ')],
    [t('detail.crewDirector'), f.directors?.join(', ')],
    [t('detail.crewWriter'), f.writers?.join(', ')],
    [t(d.type === 'tv' ? 'detail.factFirstAired' : 'detail.factReleased'), formatDate(f.release_date ?? null)],
    [t('detail.factStatus'), status && t(status)],
    [t('detail.factOriginal'), d.original_title !== d.title && d.original_title],
    [t('detail.factLanguage'), f.original_language && name('language', f.original_language)],
    [t('detail.factCountry'), f.countries?.map((c) => name('region', c)).join(', ')],
    [t('detail.crewNetwork'), f.networks?.join(', ')],
    [t('detail.crewStudio'), f.studios?.slice(0, 3).join(', ')],
  ]
  const rows = list.filter((x): x is [string, string] => !!x[1])
  if (rows.length === 0) return null
  return (
    <section className="pd-sec pd-facts" aria-labelledby="pd-facts">
      <h2 id="pd-facts">{t(d.type === 'tv' ? 'detail.aboutShow' : 'detail.aboutMovie')}</h2>
      <dl>
        {rows.map(([k, v]) => (
          <div key={k}>
            <dt>{k}</dt>
            <dd>{v}</dd>
          </div>
        ))}
      </dl>
    </section>
  )
}
