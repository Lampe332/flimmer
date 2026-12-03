import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent } from 'react'
import { createPortal } from 'react-dom'
import { useQuery } from '@tanstack/react-query'
import { useLocation, useNavigate, useSearchParams } from 'react-router'
import Icon from './Icon'
import { Flicker } from './States'
import { useI18n, type Key } from '../i18n'
import { api, type Person, type PersonCredit } from '../lib/api'
import { formatDate, formatRating } from '../lib/format'
import '../person.css'

const PARAM = 'person'
/** The cast card that opened the panel; focus goes back to it on close. */
let opener: HTMLElement | null = null

/** Opens the person panel over the current page (`?person=ID`, a history entry, so Back closes it). */
export function usePersonOpener(): (id: number, from?: HTMLElement) => void {
  const [, setParams] = useSearchParams()
  return (id, from) => {
    // Drag-scroll rows suppress focus on press, so the clicked card is passed in.
    opener = from ?? (document.activeElement instanceof HTMLElement ? document.activeElement : null)
    setParams(
      (p) => {
        p.set(PARAM, String(id))
        return p
      },
      { state: { personPanel: true }, preventScrollReset: true },
    )
  }
}

export function initials(name: string): string {
  return name
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((w) => w[0]?.toUpperCase() ?? '')
    .join('')
}

function ageBetween(from: string, to: Date): number | null {
  const b = new Date(from)
  if (Number.isNaN(b.getTime())) return null
  let a = to.getFullYear() - b.getFullYear()
  if (to.getMonth() < b.getMonth() || (to.getMonth() === b.getMonth() && to.getDate() < b.getDate())) a--
  return a >= 0 && a < 130 ? a : null
}

const DEPT: Record<string, Key> = {
  Acting: 'person.acting',
  Directing: 'person.directing',
  Writing: 'person.writing',
  Production: 'person.production',
}

type Filter = 'all' | 'movie' | 'tv'
type Sort = 'known' | 'new'

export default function PersonPanel() {
  const [params, setParams] = useSearchParams()
  const raw = params.get(PARAM)
  const id = raw && /^\d{1,10}$/.test(raw) ? Number(raw) : null
  return id ? <Panel key={id} id={id} onGone={() => setParams((p) => (p.delete(PARAM), p), { replace: true })} /> : null
}

function Panel({ id, onGone }: { id: number; onGone: () => void }) {
  const { t, lang } = useI18n()
  const navigate = useNavigate()
  const location = useLocation()
  const titleId = useId()
  const box = useRef<HTMLDivElement>(null)
  const [leaving, setLeaving] = useState(false)
  const q = useQuery({ queryKey: ['person', id, lang], queryFn: () => api.person(id), staleTime: 60 * 60_000 })
  const pushed = Boolean((location.state as { personPanel?: boolean } | null)?.personPanel)

  const close = () => {
    if (leaving) return
    setLeaving(true)
    const reduce = matchMedia('(prefers-reduced-motion: reduce)').matches
    window.setTimeout(() => (pushed ? navigate(-1) : onGone()), reduce ? 0 : 170)
  }

  // Page underneath: no scrolling, no focus, no clicks; focus back to the card afterwards.
  useEffect(() => {
    const html = document.documentElement
    const prev = html.style.overflow
    const prevBody = document.body.style.overflow
    const gap = window.innerWidth - html.clientWidth
    html.style.overflow = 'hidden'
    document.body.style.overflow = 'hidden'
    if (gap > 0) html.style.paddingRight = `${gap}px`
    const host = box.current?.closest('.person-layer')
    const others = [...document.body.children].filter((el) => el !== host && !(el as HTMLElement).inert) as HTMLElement[]
    others.forEach((el) => (el.inert = true))
    box.current?.focus({ preventScroll: true })
    return () => {
      html.style.overflow = prev
      document.body.style.overflow = prevBody
      html.style.paddingRight = ''
      others.forEach((el) => (el.inert = false))
      const back = opener
      opener = null
      if (back?.isConnected) back.focus({ preventScroll: true })
    }
  }, [])

  const onKey = (e: KeyboardEvent) => {
    if (e.key === 'Escape') {
      e.stopPropagation()
      close()
      return
    }
    if (e.key !== 'Tab' || !box.current) return
    const f = [...box.current.querySelectorAll<HTMLElement>('button:not([disabled]), a[href], [tabindex="0"]')].filter(
      (el) => el.offsetParent !== null,
    )
    const first = f[0]
    const last = f[f.length - 1]
    if (!first || !last) return
    if (e.shiftKey && (document.activeElement === first || document.activeElement === box.current)) {
      e.preventDefault()
      last.focus()
    } else if (!e.shiftKey && document.activeElement === last) {
      e.preventDefault()
      first.focus()
    }
  }

  const openTitle = (c: PersonCredit) => {
    opener = null
    navigate(`/titel/${c.type}/${c.id}`)
  }

  return createPortal(
    <div className={`person-layer${leaving ? ' is-leaving' : ''}`}>
      <div className="person-scrim" onClick={close} aria-hidden="true" />
      <div
        ref={box}
        className="person-panel"
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        tabIndex={-1}
        onKeyDown={onKey}
      >
        <button type="button" className="person-close" onClick={close} aria-label={t('person.close')}>
          <Icon name="close" size={20} />
        </button>
        {q.data ? (
          <PersonBody p={q.data} titleId={titleId} onTitle={openTitle} />
        ) : q.isError ? (
          <div className="person-state">
            <h2 id={titleId} className="person-state-text">
              {t('person.error')}
            </h2>
            <button type="button" className="person-chip" onClick={() => q.refetch()}>
              {t('person.retry')}
            </button>
          </div>
        ) : (
          <div className="person-state">
            <h2 id={titleId} className="sr-only">
              {t('detail.cast')}
            </h2>
            <Flicker />
          </div>
        )}
      </div>
    </div>,
    document.body,
  )
}

function PersonBody({ p, titleId, onTitle }: { p: Person; titleId: string; onTitle: (c: PersonCredit) => void }) {
  const { t } = useI18n()
  const [open, setOpen] = useState(false)
  const [filter, setFilter] = useState<Filter>('all')
  const [sort, setSort] = useState<Sort>('known')

  const counts = useMemo(
    () => ({
      all: p.credits.length,
      movie: p.credits.filter((c) => c.type === 'movie').length,
      tv: p.credits.filter((c) => c.type === 'tv').length,
    }),
    [p.credits],
  )
  const shown = useMemo(() => {
    const list = filter === 'all' ? p.credits.slice() : p.credits.filter((c) => c.type === filter)
    // Server order is most known first; newest puts announced titles without a date last.
    if (sort === 'new') list.sort((a, b) => (b.date ?? '').localeCompare(a.date ?? ''))
    return list
  }, [p.credits, filter, sort])

  const dept = p.known_for_department
  const deptLabel = dept ? (DEPT[dept] ? t(DEPT[dept]) : dept) : null
  const age = p.birthday ? ageBetween(p.birthday, p.deathday ? new Date(p.deathday) : new Date()) : null
  const long = p.biography.length > 420

  return (
    <>
      <header className="person-head">
        {p.profile && <img className="person-glow" src={p.profile} alt="" aria-hidden="true" />}
        <div className="person-photo">
          {p.profile ? (
            <img src={p.profile} alt="" width={500} height={750} decoding="async" />
          ) : (
            <span aria-hidden="true">{initials(p.name)}</span>
          )}
        </div>
        <div className="person-id">
          {deptLabel && (
            <p className="person-kicker">
              {t('person.known')} · {deptLabel}
            </p>
          )}
          <h2 id={titleId} className="person-title">
            {p.name}
          </h2>
          <dl className="person-facts">
            {p.birthday && (
              <div>
                <dt>{t('person.born')}</dt>
                <dd>
                  {formatDate(p.birthday)}
                  {age !== null && !p.deathday && <span className="person-age"> · {t('person.age', { n: age })}</span>}
                </dd>
              </div>
            )}
            {p.deathday && (
              <div>
                <dt>{t('person.died')}</dt>
                <dd>
                  {formatDate(p.deathday)}
                  {age !== null && <span className="person-age"> · {t('person.age', { n: age })}</span>}
                </dd>
              </div>
            )}
            {p.place_of_birth && (
              <div className="person-place">
                <dd>{p.place_of_birth}</dd>
              </div>
            )}
          </dl>
          {p.imdb && (
            <a className="person-chip" href={`https://www.imdb.com/name/${p.imdb}/`} target="_blank" rel="noreferrer">
              {t('person.imdb')}
            </a>
          )}
        </div>
      </header>

      {p.biography && (
        <section className="person-bio">
          <p className={open || !long ? '' : 'is-clamped'}>{p.biography}</p>
          {long && (
            <button type="button" className="person-more" aria-expanded={open} onClick={() => setOpen((o) => !o)}>
              {open ? t('person.less') : t('person.more')}
            </button>
          )}
          {p.also_known_as.length > 0 && (
            <p className="person-alias">
              <span>{t('person.alias')}</span> {p.also_known_as.join(' · ')}
            </p>
          )}
        </section>
      )}

      {p.credits.length > 0 && (
        <section className="person-works" aria-label={t('person.films')}>
          <div className="person-works-bar">
            <h3 className="person-h">
              {t('person.films')} <span>{counts.all}</span>
            </h3>
            <div className="person-seg" role="group" aria-label={t('person.films')}>
              {(['all', 'movie', 'tv'] as const).map((f) => (
                <button
                  key={f}
                  type="button"
                  aria-pressed={filter === f}
                  disabled={f !== 'all' && counts[f] === 0}
                  onClick={() => setFilter(f)}
                >
                  {t(f === 'all' ? 'person.all' : f === 'movie' ? 'person.movies' : 'person.shows')}
                  <span>{counts[f]}</span>
                </button>
              ))}
            </div>
            <div className="person-seg person-sort" role="group" aria-label={t('person.sort')}>
              {(['known', 'new'] as const).map((s) => (
                <button key={s} type="button" aria-pressed={sort === s} onClick={() => setSort(s)}>
                  {t(s === 'known' ? 'person.sort_known' : 'person.sort_new')}
                </button>
              ))}
            </div>
          </div>
          {shown.length ? (
            <ul className="person-grid">
              {shown.map((c) => (
                <li key={`${c.type}-${c.id}`}>
                  <button type="button" className="person-cover" onClick={() => onTitle(c)}>
                    <span className="person-cover-img">
                      {c.poster ? (
                        <img src={c.poster} alt="" loading="lazy" decoding="async" width={342} height={513} />
                      ) : (
                        <Icon name={c.type === 'tv' ? 'tv' : 'film'} size={26} />
                      )}
                    </span>
                    <span className="person-cover-title">{c.title}</span>
                    <span className="person-cover-meta">
                      <span className="person-cover-year">
                        {[c.year, c.type === 'tv' && c.episodes ? t('person.episodes', { n: c.episodes }) : null]
                          .filter(Boolean)
                          .join(' · ')}
                      </span>
                      {c.rating !== null && c.votes >= 20 && (
                        <span className="person-rating">
                          <Icon name="star" size={11} solid />
                          {formatRating(c.rating)}
                        </span>
                      )}
                    </span>
                    {c.role && <span className="person-cover-role">{c.role}</span>}
                  </button>
                </li>
              ))}
            </ul>
          ) : (
            <p className="person-empty">{t('person.empty')}</p>
          )}
        </section>
      )}
    </>
  )
}
