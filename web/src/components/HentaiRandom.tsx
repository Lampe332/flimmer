/** End of the Hentais home: a shuffled shelf over the whole catalogue and one title to watch next. */
import { useQuery } from '@tanstack/react-query'
import { useEffect, useRef, useState, type ReactNode } from 'react'
import { Link } from 'react-router'
import { useI18n } from '../i18n'
import { formatRating } from '../lib/format'
import { catalogImage, hubLink, mediaCover, mediaTags, mediaTitle, type Media } from '../lib/hentaiApi'
import { plain } from '../lib/hubMarks'
import type { Entry } from '../lib/localLibrary'
import { RANDOM_MODES, randomTitles, remember, shuffle, type RandomMode } from '../lib/randomPicks'
import { useSeen } from '../lib/seen'
import { Segmented } from './Controls'
import { CatalogArt } from './HentaiHomeArt'
import Icon from './Icon'
import Row from './Row'
import { CardSkeletons } from './States'

const KEY = 'hentais.randomMode'
const SHELF = 24
const NAMES = {
  any: { de: 'Alles', en: 'Everything' },
  taste: { de: 'Mein Geschmack', en: 'My taste' },
  best: { de: 'Gut bewertet', en: 'Top rated' },
} as const

function stored(): RandomMode {
  try {
    return RANDOM_MODES.find((m) => m === localStorage.getItem(KEY)) ?? 'any'
  } catch {
    return 'any'
  }
}

type Source = { allow: (m: Media) => boolean; taste: ReadonlySet<string> }

/**
 * `size` titles out of a draw. The next ones come from the same draw at once and only an empty one asks the catalogue
 * again; the order never changes under the pointer, whatever is marked meanwhile.
 */
function useDraw(name: string, mode: RandomMode, size: number, enabled: boolean, source: Source) {
  const [at, setAt] = useState({ mode, round: 0, from: 0 })
  const now = at.mode === mode ? at : { mode, round: 0, from: 0 }
  const live = useRef(source)
  live.current = source
  const query = useQuery({
    queryKey: ['hentai', 'random', name, mode, now.round],
    queryFn: ({ signal }) => randomTitles(mode, { ...live.current, signal }),
    enabled, retry: 1, staleTime: Infinity, gcTime: 5 * 60_000, refetchOnWindowFocus: false, refetchOnReconnect: false,
  })
  const all = query.data ?? []
  const items = all.slice(now.from, now.from + size)
  const shown = items.map((m) => m.id).join()
  useEffect(() => {
    if (shown) remember(shown.split(',').map(Number))
  }, [shown])
  const next = () => setAt(now.from + 2 * size <= all.length ? { mode, round: now.round, from: now.from + size } : { mode, round: now.round + 1, from: 0 })
  return { items, next, loading: query.isLoading, failed: query.isError, retry: query.refetch }
}

type Props = Source & {
  online: boolean
  /** The shelf can be switched off in the settings; the single title stays. */
  shelf: boolean
  local: Entry[][]
  card: (m: Media) => ReactNode
  localCard: (g: Entry[]) => ReactNode
}

export default function HentaiRandom({ online, shelf, local, card, localCard, ...source }: Props) {
  const de = useI18n().lang === 'de'
  const [ref, seen] = useSeen<HTMLDivElement>()
  const [wish, setWish] = useState(stored)
  const [open, setOpen] = useState(false)
  const [mixed, setMixed] = useState(() => shuffle(local))
  // Without favourites there is no taste to go by.
  const modes = RANDOM_MODES.filter((m) => m !== 'taste' || source.taste.size > 0)
  const mode = modes.includes(wish) ? wish : 'any'
  const row = useDraw('row', mode, SHELF, online && shelf && seen, source)
  const pick = useDraw('pick', mode, 1, online && open, source)
  const choose = (m: RandomMode) => {
    setWish(m)
    try {
      localStorage.setItem(KEY, m)
    } catch {
      /* private window: the choice lasts for this visit */
    }
  }
  const loading = online && (!seen || row.loading)
  const useLocal = !online || (row.failed && !!local.length)
  // A video deleted meanwhile leaves the shelf, a new one joins at its end.
  const files = [...mixed.filter((g) => local.some((l) => l[0]!.id === g[0]!.id)), ...local.filter((l) => !mixed.some((g) => l[0]!.id === g[0]!.id))]
  if (!online && !(shelf && local.length)) return null
  return <div className="shelf-slot hc-random" ref={ref}>
    {shelf && <Row title={de ? 'Zufallsauswahl' : 'Random picks'} action={<>
      {online && <Segmented label={de ? 'Woraus gemischt wird' : 'What to shuffle'} value={mode} onChange={choose}
        options={modes.map((id) => ({ id, label: NAMES[id][de ? 'de' : 'en'] }))} />}
      <button type="button" className="row-more" disabled={loading} onClick={(e) => {
        e.currentTarget.closest('.row')?.querySelector('.row-track')?.scrollTo({ left: 0 })
        if (useLocal) setMixed(shuffle(files))
        else row.next()
      }}><Icon name="shuffle" size={16} />{de ? 'Neu mischen' : 'Shuffle'}</button>
    </>}>
      {useLocal ? files.map(localCard) : loading ? <CardSkeletons /> : row.items.length ? row.items.map(card)
        : <p className="hc-note" role="status">{row.failed ? de ? 'AniList ist gerade nicht erreichbar.' : 'AniList is currently unavailable.'
          : de ? 'Dafür passt gerade kein Titel.' : 'No title fits this right now.'}
          <button type="button" className="btn btn-glass btn-s" onClick={() => void row.retry()}>{de ? 'Noch einmal' : 'Try again'}</button></p>}
    </Row>}
    {online && <Pick title={pick.items[0]} open={open} loading={pick.loading} failed={pick.failed}
      next={() => open ? pick.failed ? void pick.retry() : pick.next() : setOpen(true)} />}
  </div>
}

function Pick({ title: m, open, loading, failed, next }: { title?: Media; open: boolean; loading: boolean; failed: boolean; next: () => void }) {
  const { lang, t } = useI18n()
  const de = lang === 'de'
  if (!open) return <p className="home-end"><button type="button" className="btn btn-glass" onClick={next}>
    <Icon name="shuffle" size={17} />{de ? 'Such mir einen Titel aus' : 'Pick a title for me'}</button></p>
  const again = <button type="button" className="btn btn-glass" disabled={loading} onClick={next}>
    <Icon name="shuffle" size={17} />{de ? 'Ein anderer' : 'Another one'}</button>
  if (!m) return <section className="hc-pick is-empty" aria-busy={loading}>
    <p role="status">{loading ? de ? 'Titel wird gezogen …' : 'Drawing a title…' : failed ? de ? 'AniList ist gerade nicht erreichbar.' : 'AniList is currently unavailable.'
      : de ? 'Dafür passt gerade kein Titel.' : 'No title fits this right now.'}</p>
    {!loading && again}
  </section>
  const year = m.startDate?.year || m.seasonYear
  const story = plain(m.description ?? '')
  const banner = catalogImage(m.bannerImage)
  return <section className="hc-pick" aria-label={de ? 'Zufälliger Titel' : 'Random title'} aria-live="polite">
    {banner && <img className="hc-pick-bg" src={banner} alt="" />}
    <Link className="hc-pick-cover card-poster" to={hubLink(m.id)} tabIndex={-1} aria-hidden="true"><CatalogArt key={m.id} src={mediaCover(m)} /></Link>
    <div className="hc-pick-text" key={m.id}>
      <h2>{mediaTitle(m, lang)}</h2>
      <ul className="hero-facts">
        {year && <li>{year}</li>}
        {!!m.episodes && <li>{t('hstat.epCount', { n: m.episodes })}</li>}
        {!!m.averageScore && <li className="hero-rating"><Icon name="star" size={13} solid />{formatRating(m.averageScore / 10)}</li>}
      </ul>
      {story && <p className="hc-pick-story">{story}</p>}
      <p className="hc-pick-tags">{mediaTags(m).slice(0, 5).join(' · ')}</p>
      <div className="hc-pick-act">
        <Link className="btn btn-primary" to={hubLink(m.id)}><Icon name="play" size={17} />{de ? 'Ansehen' : 'Open'}</Link>
        {again}
      </div>
    </div>
  </section>
}
