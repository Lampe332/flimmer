import { useI18n } from '../i18n'
import { formatRating } from '../lib/format'
import { hubLink, mediaTitle, type Media } from '../lib/hentaiApi'
import { toggleOnlineFavorite, toggleOnlineSave, useHentaiPrefs } from '../lib/hentaiPrefs'
import { details, play, seriesText, type Entry } from '../lib/localLibrary'
import { savedAt, toggleSave } from '../lib/localMarks'
import { isOnlineDone, plain, toggleOnlineDone } from '../lib/hubMarks'
import { HeroCarousel, type HeroSlide } from './Hero'
import { FittedArt, useArtwork } from './HentaiArtwork'
import { SaveControl } from './SaveButton'
import { FavButton } from './LocalMarks'
import { showUndo } from './Toasts'
import Icon from './Icon'
import '../hub-spotlight.css'

export { HeroSkeleton as SpotlightSkeleton } from './Hero'

export type Slide = { item?: Media; entry?: Entry }

/** Long titles get a smaller step, so they stand complete instead of being cut off. */
export const titleStep = (title: string) => {
  const n = title.length
  return n <= 18 ? 'is-xl' : n <= 32 ? 'is-l' : n <= 56 ? 'is-m' : n <= 84 ? 'is-s' : 'is-xs'
}

/** Three lines are for the story, not for who wrote the summary. */
const teaser = (text?: string | null) => plain(text ?? '').replace(/\s*(\(Source:|\[Written by|Notes?:)[\s\S]*$/i, '')

function Marks({ item, entry, title }: Slide & { title: string }) {
  const { lang, t } = useI18n()
  const { saved, favorites } = useHentaiPrefs()
  const de = lang === 'de'
  const savedOnline = saved.some(m => m.id === item?.id)
  const stored = entry && !savedOnline ? savedAt([entry]) > 0 : savedOnline
  const favorite = favorites.some(m => m.id === item?.id)
  const favLabel = favorite ? de ? 'Aus Favoriten entfernen' : 'Remove from favourites' : de ? 'Zu Favoriten' : 'Add to favourites'
  const done = item && isOnlineDone(item.id)
  const markLabel = t(done ? 'mark.unwatched' : 'mark.watched')
  return <>
    <SaveControl title={title} variant="round" saved={stored}
      toggle={() => entry && !savedOnline ? toggleSave([entry]) : item && toggleOnlineSave(item)} />
    {entry && !favorite ? <FavButton items={[entry]} className="btn-round" /> : item &&
      <button className="btn-round hub-star" aria-pressed={favorite} aria-label={favLabel} title={favLabel} onClick={() => toggleOnlineFavorite(item)}>
        <Icon name="star" size={19} solid={favorite} />
      </button>}
    {item && <button className="btn-round" aria-pressed={!!done} aria-label={markLabel} title={markLabel}
      onClick={() => showUndo(done ? de ? 'Als ungesehen markiert' : 'Marked as unwatched' : de ? 'Als gesehen markiert' : 'Marked as watched', toggleOnlineDone(item.id))}>
      <Icon name="check" size={20} />
    </button>}
  </>
}

export default function Spotlight({ slides }: { slides: Slide[] }) {
  const { lang, t } = useI18n()
  const de = lang === 'de'
  const artwork = useArtwork()
  const stage = slides.map(({ item, entry }): HeroSlide => {
    const title = item ? mediaTitle(item, lang) : entry!.title
    const to = item ? hubLink(item.id) : details(entry!)
    const [backdrop, ...fallback] = artwork(item, entry)
    const year = item?.startDate?.year ?? item?.seasonYear ?? entry?.info.Year
    const score = item?.averageScore ? formatRating(item.averageScore / 10) : null
    return {
      key: to,
      title,
      heading: <span className={titleStep(title)} title={title}>{title}</span>,
      backdrop,
      fallback,
      overview: (de && entry && seriesText([entry], lang)) || teaser(item?.description) || (entry && seriesText([entry], lang)),
      details: to,
      play: entry && play(entry),
      facts: <ul className="hero-facts">
        <li className="hero-rank">{item ? 'AniList' : de ? 'Lokal' : 'Local'}</li>
        {item?.format && <li>{item.format}</li>}
        {year && <li>{year}</li>}
        {!!item?.episodes && <li>{t('hstat.epCount', { n: item.episodes })}</li>}
        {score && <li className="hero-rating"><Icon name="star" size={13} solid />{score}</li>}
      </ul>,
      actions: <Marks item={item} entry={entry} title={title} />,
    }
  })
  return <HeroCarousel slides={stage} Artwork={FittedArt} />
}
