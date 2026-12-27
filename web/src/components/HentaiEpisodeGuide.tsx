import { useEffect } from 'react'
import { Link, useSearchParams } from 'react-router'
import { useI18n } from '../i18n'
import { formatClock, formatDate, formatRuntime } from '../lib/format'
import { IS_ANDROID_APP } from '../lib/platform'
import { mediaCover, mediaTags, type Media } from '../lib/hentaiApi'
import { description, episodeArt, image, play, release, tagsOf, type Entry } from '../lib/localLibrary'
import { isDone, position, upNext } from '../lib/localMarks'
import HentaiEpisodeText from './HentaiEpisodeText'
import { CatalogArt } from './HentaiHomeArt'
import Icon from './Icon'
import { LikeButton } from './LikedEpisodes'
import { DoneButton } from './LocalMarks'

type Props = {
  media: Media
  items: Entry[]
  filtered: boolean
}

export default function HentaiEpisodeGuide({ media, items, filtered }: Props) {
  const { lang, t } = useI18n()
  const de = lang === 'de'
  const [params] = useSearchParams()
  const target = Number(params.get('episode'))
  const local = new Map(items.map(x => [x.episode, x]))
  const schedule = new Map((media.airingSchedule?.nodes ?? []).filter(x => x.episode > 0 && x.airingAt > 0)
    .map(x => [x.episode, x.airingAt]))
  const available = new Set(local.keys())
  if (!filtered) {
    for (const n of schedule.keys()) available.add(n)
    if (media.status === 'FINISHED') {
      for (let n = 1; n <= Math.min(media.episodes ?? 0, 500); n++) available.add(n)
    }
  }
  const found = target > 0 && available.has(target)
  useEffect(() => {
    if (found) document.getElementById('hub-episode-' + target)?.scrollIntoView({ block: 'center' })
  }, [target, found])
  if (!available.size) return null
  const active = items.length ? upNext(items).item.episode : undefined
  return <div className="hub-guide"><section className="dt-eps hc-guide" aria-label={t('detail.episodes')}>
    <h2 className="row-title">{t('detail.episodes')}</h2>
    <ol className="episodes is-upright">
      {[...available].sort((a, b) => a - b).map(n => {
        const item = local.get(n)
        const name = t('player.episodeN', { e: n })
        const air = schedule.get(n)
        const upcoming = air && air * 1000 > Date.now()
        const date = item ? release(item) : air
          ? formatDate(new Date((air + 9 * 3600) * 1000).toISOString().slice(0, 10) + 'T12:00:00') : null
        const rating = item?.info.Rating
        const length = item ? formatClock(item.duration) : formatRuntime(media.duration)
        const quality = item?.info.Quality
        const text = item && description(item, lang)
        const episodeTags = item ? tagsOf([item]) : []
        const tags = episodeTags.length ? episodeTags : mediaTags(media)
        const at = item ? position(item.id) : 0
        const done = !!item && isDone(item.id)
        const covers = [...(item ? [episodeArt(item), image(item)] : []), mediaCover(media)].filter((s): s is string => !!s)
        const state = at > 0 ? t('card.resume') + ' ' + formatClock(at) : done ? t('ep.seen')
          : item ? (de ? 'Lokal' : 'Local')
          : upcoming ? (de ? 'Angekündigt' : 'Upcoming') : IS_ANDROID_APP ? '' : de ? 'Nicht auf diesem PC' : 'Not on this PC'
        const cls = 'episode' + (active === n ? ' is-current' : '') + (done ? ' is-seen' : '')
        const body = <>
          <span className="episode-still">
            <CatalogArt src={covers[0]} fallback={covers.slice(1)} />
            {item && <span className="episode-play"><Icon name="play" size={22} /></span>}
            {length && <span className="local-time">{length}</span>}
          </span>
          <span className="episode-text">
            <strong className="episode-name">{name}</strong>
            <span className="episode-meta">
              {rating && <span className="now-rating"><Icon name="star" size={13} />{rating}</span>}
              {quality && <span>{quality}</span>}{date && <span>{date}</span>}
              {item?.subtitles && <span>CC EN</span>}
            </span>
            <span className={'episode-state' + (item ? '' : ' is-missing')}>{state}</span>
          </span>
        </>
        return <li key={n} id={'hub-episode-' + n} className={'episode-item' + (target === n ? ' is-target' : '')}>
          {item ? <Link to={play(item)} className={cls}>{body}</Link>
            : <div className={cls}>{body}</div>}
          {text && <HentaiEpisodeText text={text} />}
          {item && <DoneButton items={[item]} name={name} className="episode-mark" size={18} />}
          {item ? <LikeButton item={item} /> : !upcoming && <LikeButton media={media} episode={n} />}
          {!!tags.length && <details className="episode-tags">
            <summary>{episodeTags.length ? t('detail.genres') : de ? 'Seriengenres' : 'Series genres'} · {tags.length}</summary>
            <div className="local-genres">{tags.map(tag => <Link key={tag} to={'/hentais/search?' +
              new URLSearchParams({ [media.genres.includes(tag) ? 'genre' : 'tag']: tag })}>{tag}</Link>)}</div>
          </details>}
        </li>
      })}
    </ol>
  </section></div>
}
