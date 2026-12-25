import { useEffect, useRef, useState, type ReactNode } from 'react'
import { Link, useNavigate, useSearchParams } from 'react-router'
import Icon from '../components/Icon'
import PersonPanel from '../components/PersonPanel'
import { useTrending } from '../components/ResultGrid'
import SaveButton from '../components/SaveButton'
import { PeopleStrip, useRecent, useSearchHits, useTypeFilter } from '../components/SearchParts'
import { ErrorState } from '../components/States'
import { useI18n } from '../i18n'
import type { Item } from '../lib/api'
import { formatRating, typeLabel } from '../lib/format'
import { phoneImage } from '../lib/platform'
import { useTitle } from '../lib/title'
import { EmptyState, ListRow, Segments } from '../phone/ui'

/**
 * Search on a phone: its own bar with the field (the top bar of the shell is off here), rows instead of covers, live
 * from the first letter. Words and filter live in the URL, so Back from a title brings the same hits and position.
 */
export default function MobileSearch() {
  const { t } = useI18n()
  const navigate = useNavigate()
  const [params, setParams] = useSearchParams()
  const urlQ = params.get('q') ?? ''
  const q = urlQ.trim()
  const [value, setValue] = useState(urlQ)
  const recent = useRecent()
  const input = useRef<HTMLInputElement>(null)
  useTitle(q ? t('search.tab', { q }) : t('nav.search'))

  useEffect(() => {
    if (!urlQ) input.current?.focus({ preventScroll: true })
  }, []) // only when the page opens

  const go = (term: string) => {
    const next = new URLSearchParams(params)
    if (term) next.set('q', term)
    else next.delete('q')
    setParams(next, { replace: true })
  }
  // live: the URL follows the field shortly after the last key (replace, so Back leaves the search)
  useEffect(() => {
    const next = value.trim()
    if (next === q) return
    const timer = window.setTimeout(() => {
      window.scrollTo(0, 0)
      go(next)
    }, 180)
    return () => window.clearTimeout(timer)
  }, [value, q, setParams])

  const pick = (term: string) => {
    setValue(term)
    go(term.trim())
    recent.remember(term)
    input.current?.blur()
  }
  const clear = () => {
    setValue('')
    go('')
    input.current?.focus()
  }

  return (
    <div className="p-search">
      <form
        className="p-search-bar"
        role="search"
        onSubmit={(e) => {
          e.preventDefault()
          pick(value)
        }}
      >
        <button
          type="button"
          className="p-icon-btn"
          onClick={() => ((window.history.state as { idx?: number } | null)?.idx ? navigate(-1) : navigate('/', { replace: true }))}
          aria-label={t('m.back')}
        >
          <Icon name="arrowLeft" size={24} />
        </button>
        <div className="p-search-field">
          <input
            ref={input}
            data-search-field
            type="search"
            value={value}
            onChange={(e) => setValue(e.target.value)}
            placeholder={t('handy.searchHint')}
            aria-label={t('search.placeholder')}
            autoComplete="off"
            autoCorrect="off"
            spellCheck={false}
            maxLength={100}
            enterKeyHint="search"
          />
          {value && (
            <button type="button" className="p-icon-btn" onClick={clear} aria-label={t('m.clear')}>
              <Icon name="close" size={20} />
            </button>
          )}
        </div>
      </form>
      {q ? <Hits q={q} onPick={pick} onOpen={() => recent.remember(q)} /> : <Idle recent={recent} onPick={pick} />}
      <PersonPanel />
    </div>
  )
}

function Section({ title, action, children }: { title: string; action?: ReactNode; children: ReactNode }) {
  return (
    <section className="p-search-section">
      <div className="p-search-head">
        <h2>{title}</h2>
        {action}
      </div>
      {children}
    </section>
  )
}

/** Before the first letter: the last searches, then what is popular. */
function Idle({ recent, onPick }: { recent: ReturnType<typeof useRecent>; onPick: (term: string) => void }) {
  const { t } = useI18n()
  const trending = useTrending()
  return (
    <>
      {recent.list.length > 0 && (
        <Section
          title={t('m.recent')}
          action={
            <button type="button" onClick={recent.clear}>
              {t('m.clearAll')}
            </button>
          }
        >
          {recent.list.slice(0, 5).map((term) => (
            <div key={term} className="p-line">
              <ListRow icon="clock" title={term} onClick={() => onPick(term)} />
              <button type="button" className="p-icon-btn" onClick={() => recent.forget(term)} aria-label={t('m.forget', { q: term })}>
                <Icon name="close" size={18} />
              </button>
            </div>
          ))}
        </Section>
      )}
      {trending.length > 0 && (
        <Section title={t('handy.popular')}>
          <HitRows items={trending.slice(0, 10)} />
        </Section>
      )}
    </>
  )
}

function Hits({ q, onPick, onOpen }: { q: string; onPick: (term: string) => void; onOpen: () => void }) {
  const { t } = useI18n()
  const hits = useSearchHits(q)
  const { res, main, minor, corrected, concepts, conceptHits, described, people } = hits
  const f = useTypeFilter(main, hits.counted, hits.more)
  const [openMinor, setOpenMinor] = useState<string | null>(null)

  // more pages load while the end of the list comes near
  const end = useRef<HTMLDivElement>(null)
  const more = !described && res.hasNextPage && !res.isFetchingNextPage && !res.isFetchNextPageError
  const next = useRef(res.fetchNextPage)
  next.current = res.fetchNextPage
  useEffect(() => {
    if (!more || !end.current) return
    const io = new IntersectionObserver((e) => e.some((x) => x.isIntersecting) && void next.current(), { rootMargin: '600px' })
    io.observe(end.current)
    return () => io.disconnect()
  }, [more, main.length])

  if (res.error && !res.data) return <ErrorState error={res.error} onRetry={() => void res.refetch()} />
  if (res.isPending) return <Ghosts n={7} />

  const minorShown = f.pick(minor)
  const conceptShown = f.pick(conceptHits)
  const names = concepts.map((c) => c.name).join(', ')
  const minorPart = minorShown.length > 0 && (openMinor === q || hits.none) && (
    <Section title={t('search.minorTitle')}>
      <HitRows items={minorShown} />
    </Section>
  )
  if (hits.none)
    return (
      <div onClickCapture={onOpen}>
        <EmptyState icon="search" title={t('handy.noHits', { q })} text={t('handy.noHitsText')} />
        {minorPart || <NoHitsPopular />}
      </div>
    )

  const titles = f.shown
  // only a person was found: no filter and no "none of this kind" for titles that never were there
  const anyTitle = main.length > 0 || conceptHits.length > 0
  return (
    // a tap on a result keeps the words in the recent list
    <div onClickCapture={(e) => (e.target as HTMLElement).closest('a') && onOpen()}>
      {anyTitle && <div className="p-search-filter">
        <Segments
          label={t('nav.search')}
          value={f.typ ?? 'all'}
          onChange={(id) => f.set(id === 'all' ? null : id)}
          options={[
            { id: 'all' as const, label: t('search.all') },
            { id: 'movie' as const, label: t('nav.movies') },
            { id: 'tv' as const, label: t('nav.tv') },
          ]}
        />
      </div>}
      <PeopleStrip people={people} onOpen={onOpen} />
      {corrected && !described && (
        <div className="p-search-note" role="status">
          {t('search.fixed')} <b>{corrected}</b> {t('search.fixedFrom', { q })}
          <button type="button" onClick={() => onPick(corrected)}>
            {t('search.fixedTake', { q: corrected })}
          </button>
        </div>
      )}
      {described && conceptShown.length > 0 && (
        <Section title={names ? `${t('search.searchedFor')} ${names}` : t('search.byDescription')}>
          <HitRows items={conceptShown} />
        </Section>
      )}
      {described ? (
        titles.length > 0 && (
          <Section title={t('search.titleHits')}>
            <HitRows items={titles.slice(0, 20)} />
          </Section>
        )
      ) : (
        <HitRows items={titles} />
      )}
      {!described && res.hasNextPage && <div ref={end}>{res.isFetchingNextPage && <Ghosts n={2} />}</div>}
      {!described && conceptShown.length > 0 && (
        <Section title={names ? t('search.alsoFits', { names }) : t('search.byDescription')}>
          <HitRows items={conceptShown.slice(0, 10)} />
        </Section>
      )}
      {anyTitle && titles.length === 0 && conceptShown.length === 0 && !res.hasNextPage && <p className="p-search-note">{t('search.noneType')}</p>}
      {minorPart ||
        (minorShown.length > 0 && !res.hasNextPage && (
          <ListRow icon="down" title={t('search.moreHits', { n: minorShown.length })} onClick={() => setOpenMinor(q)} />
        ))}
    </div>
  )
}

function NoHitsPopular() {
  const { t } = useI18n()
  const trending = useTrending()
  if (trending.length === 0) return null
  return (
    <Section title={t('handy.popular')}>
      <HitRows items={trending.slice(0, 5)} />
    </Section>
  )
}

function HitRows({ items }: { items: Item[] }) {
  return (
    <ul>
      {items.map((i) => (
        <HitRow key={`${i.type}-${i.id}`} item={i} />
      ))}
    </ul>
  )
}

function HitRow({ item }: { item: Item }) {
  const rating = formatRating(item.rating)
  const facts = [item.year, typeLabel(item.type)].filter(Boolean).join(', ')
  return (
    <li className="p-line">
      <Link to={`/titel/${item.type}/${item.id}`} className="p-row">
        {item.poster ? <img className="p-cover" src={phoneImage(item.poster, 'poster')} alt="" loading="lazy" decoding="async" /> : <span className="p-cover" />}
        <span className="p-row-text">
          <span className="p-row-title">{item.title}</span>
          <span className="p-row-hint">
            {facts}
            {rating && (
              <span className="p-hit-rating">
                <Icon name="star" size={13} solid />
                {rating}
              </span>
            )}
          </span>
        </span>
      </Link>
      <SaveButton item={item} variant="round" />
    </li>
  )
}

const Ghosts = ({ n }: { n: number }) => (
  <div aria-hidden="true">
    {Array.from({ length: n }, (_, i) => (
      <div key={i} className="p-hit-ghost">
        <span className="p-cover" />
        <i />
      </div>
    ))}
  </div>
)
