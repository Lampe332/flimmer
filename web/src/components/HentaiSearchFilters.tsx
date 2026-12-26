import { useI18n } from '../i18n'
import { tagKey, type BrowseOptions } from '../lib/hentaiApi'
import Icon from './Icon'
import FilterButton, { Choice } from './filters/FilterButton'
import GenrePanel from './filters/GenrePanel'
import RatingPanel from './filters/RatingPanel'
import YearPanel from './filters/YearPanel'
import { ratingLabel, votesLabel, yearLabel } from './filters/useFilters'

type Sort = NonNullable<BrowseOptions['sort']>
export type OnlineFilters = {
  yearFrom: number | null
  yearTo: number | null
  ratingMin: number | null
  ratingMax: number | null
  votesMin: number | null
  sort: Sort | ''
  genres: string[]
  excludeGenres: string[]
  anyGenre: boolean
}
type Props = {
  value: OnlineFilters
  change: (patch: Partial<OnlineFilters>) => void
  sort: Sort
  hasQuery: boolean
  categories: string[]
  blocked: Set<string>
  hits?: string
  tagCount: number
  openTags: () => void
}

function Foot({ hits, active, reset }: { hits?: string; active: boolean; reset: () => void }) {
  const { t } = useI18n()
  return <div className="sb-foot">
    <span className="sb-hits" role="status">{hits}</span>
    <button type="button" className="sb-reset" aria-disabled={!active} onClick={() => active && reset()}>{t('stoebern.clear')}</button>
  </div>
}

// Reuse Flimmer's genre colours where names coincide. IDs stay local to the panel.
const genreIds: Record<string, number> = {
  action: 28, adventure: 12, comedy: 35, drama: 18, fantasy: 14, horror: 27, music: 10402,
  mystery: 9648, romance: 10749, scifi: 878, thriller: 53, sliceoflife: 10751, sports: 99,
  historical: 36, supernatural: 10765, psychological: 80, mecha: 16,
}

export default function HentaiSearchFilters(props: Props) {
  const { t, lang } = useI18n()
  const de = lang === 'de'
  const { value: v, change, hasQuery, sort, categories, blocked, hits, openTags, tagCount } = props
  const primary: { value: Sort; label: string }[] = [
    { value: 'popular', label: t('browse.popular') }, { value: 'score', label: t('stoebern.sortTop') },
    { value: 'newest', label: t('browse.newest') },
    { value: 'trending', label: t('stoebern.sortTrend') },
  ]
  const more: { value: Sort; label: string }[] = [
    { value: 'oldest', label: de ? 'Älteste' : 'Oldest' },
    { value: 'title', label: de ? 'Titel A–Z' : 'Title A–Z' },
    { value: 'title_desc', label: de ? 'Titel Z–A' : 'Title Z–A' },
    { value: 'episodes', label: de ? 'Meiste Folgen' : 'Most episodes' },
  ]
  if (hasQuery) more.unshift({ value: 'search', label: de ? 'Relevanz' : 'Relevance' })
  const label = [...primary, ...more].find(s => s.value === sort)?.label
  const picked = v.genres.length + v.excludeGenres.length
  const genre = picked > 1 ? t('stoebern.genre') + ' (' + picked + ')' : v.genres[0] ||
    (v.excludeGenres[0] && t('stoebern.not', { name: v.excludeGenres[0] }))
  const available = [...new Set([...categories, ...v.genres, ...v.excludeGenres])]
    .filter(name => !blocked.has(tagKey(name)) || v.genres.includes(name) || v.excludeGenres.includes(name))
    .map((name, i) => ({ name, id: genreIds[tagKey(name)] ?? 20000 + i }))
  const ids = (names: string[]) => available.filter(g => names.includes(g.name)).map(g => g.id)
  const names = (ids: number[]) => ids.map(id => available.find(g => g.id === id)!.name)
  const rating = !!(v.ratingMin || v.ratingMax)
  const years = !!(v.yearFrom || v.yearTo)

  return <>
    <FilterButton label={t('stoebern.sort')} value={label} on={sort !== 'popular'}>
      {close => <Choice value={sort} options={[...primary, ...more]} onPick={s => { close(); change({ sort: s }) }} />}
    </FilterButton>
    <FilterButton label={t('stoebern.genre')} value={genre} on={!!picked} size="xl">
      {() => <>
        {available.length > 0 ? <GenrePanel genres={available} full
          value={{ genres: ids(v.genres), without: ids(v.excludeGenres), anyGenre: v.anyGenre }}
          onChange={patch => {
            if (patch.anyGenre !== undefined) change({ anyGenre: patch.anyGenre })
            if (patch.genres && patch.without && patch.genres.length <= 8 && patch.without.length <= 8) {
              change({ genres: names(patch.genres), excludeGenres: names(patch.without) })
            }
          }} /> : <p className="sb-note">{de ? 'Keine Genres verfügbar.' : 'No genres available.'}</p>}
        {(v.genres.length >= 8 || v.excludeGenres.length >= 8) && <p className="sb-note">{de
          ? 'Bis zu acht Genres ein- oder ausschließen.' : 'Include or exclude up to eight genres.'}</p>}
        <Foot hits={picked ? hits : undefined} active={!!picked} reset={() => change({ genres: [], excludeGenres: [], anyGenre: false })} />
      </>}
    </FilterButton>
    <FilterButton label={t('stoebern.year')} value={years ? yearLabel(v, t) : null} on={years} size="l">
      {() => <YearPanel yearFrom={v.yearFrom} yearTo={v.yearTo} onChange={change} />}
    </FilterButton>
    <FilterButton label={t('stoebern.rating')} value={rating ? ratingLabel(v, t) : v.votesMin ? votesLabel(v.votesMin, t) : null}
      icon={rating ? <Icon name="star" size={16} /> : null} on={rating || !!v.votesMin} size="l">
      {() => <>
        <RatingPanel value={v} onChange={change} />
        <Foot hits={rating || v.votesMin ? hits : undefined} active={rating || !!v.votesMin}
          reset={() => change({ ratingMin: null, ratingMax: null, votesMin: null })} />
      </>}
    </FilterButton>
    <button type="button" className={'sb-btn' + (tagCount ? ' is-on' : '')} aria-haspopup="dialog" onClick={openTags}>
      <span>Tags{tagCount > 0 && ' (' + tagCount + ')'}</span><Icon name="down" size={16} />
    </button>
  </>
}
