import type { CSSProperties } from 'react'
import { Link } from 'react-router'
import { useI18n } from '../../i18n'
import { titlePath } from '../../lib/api'
import type { FreeHit, FreeKind } from '../../lib/extra'
import { formatRating, formatRuntime } from '../../lib/format'
import Icon from '../Icon'
import { WideImg } from '../PosterCard'
import { channelName, channelTone } from './channels'

/** What a card hands to the play page: the entry itself (for a clear error text), its section, the second to go on at. */
export type FreeState = { hit?: FreeHit; kind?: FreeKind; at?: number }

/** Public address of the entry at its broadcaster; anything but http(s) is no link. */
export const siteOf = (h: FreeHit | undefined) => (h?.website && /^https?:\/\//i.test(h.website) ? h.website : null)

export const freePath = (id: string) => `/play/frei/${encodeURIComponent(id)}`

export function episodeLabel(h: FreeHit, t: ReturnType<typeof useI18n>['t']): string | null {
  return h.season !== null && h.episode !== null ? t('player.episodeLabel', { s: h.season, e: h.episode }) : null
}

/** Sender, length, subtitles in one quiet line. `short`: subtitles as a sign, for cards. */
export function FreeFacts({ hit, rating, short }: { hit: FreeHit; rating?: boolean; short?: boolean }) {
  const { t } = useI18n()
  const note = hit.note ? t(`frei.note.${hit.note}`) : null
  const stars = rating ? formatRating(hit.item?.rating ?? null) : null
  return (
    <p className="fr-facts">
      <span className="fr-sender">{channelName(hit.channel)}</span>
      {hit.minutes > 0 && <span>{formatRuntime(hit.minutes)}</span>}
      {stars && (
        <span className="fr-stars">
          <Icon name="star" size={12} />
          {stars}
        </span>
      )}
      {hit.age && <span title={t('frei.ageHint')}>{t('frei.age', { age: hit.age })}</span>}
      {note && <span>{note}</span>}
      {hit.subtitles &&
        (short ? (
          <span className="fr-subs" title={t('frei.subs')}>
            <Icon name="subtitles" size={16} />
            <span className="sr-only">{t('frei.subs')}</span>
          </span>
        ) : (
          <span>{t('frei.subs')}</span>
        ))}
    </p>
  )
}

/** Picture of the matched title, or a card of type in the broadcaster's tone. */
export function FreePicture({ hit }: { hit: FreeHit }) {
  if (hit.item?.backdrop) return <WideImg src={hit.item.backdrop} alt="" />
  return (
    <div className="fr-type" style={{ '--fr-tone': channelTone(hit.channel) } as CSSProperties} aria-hidden="true">
      <span className="fr-type-sender">{channelName(hit.channel)}</span>
      <span className={`fr-type-title${hit.title.length > 34 ? ' is-long' : ''}`}>{hit.title}</span>
    </div>
  )
}

/**
 * One film of the media library: a tap plays it, "Details" leads to the title page when the film is known there.
 * `inShow`: the shelf is headed by the show already, so the card names the episode only.
 */
export default function FreeCard({ hit, kind, inShow }: { hit: FreeHit; kind?: FreeKind; inShow?: boolean }) {
  const { t } = useI18n()
  const ep = episodeLabel(hit, t)
  const show = ep && hit.topic && !inShow ? hit.topic : null
  // the lettered card carries the title already
  const lettered = !hit.item?.backdrop && !show
  return (
    <article className="card card-wide fr-card">
      <Link to={freePath(hit.id)} state={{ hit, kind } satisfies FreeState} className="card-link" aria-label={t('frei.playTitle', { title: hit.title })}>
        <div className="card-poster">
          <FreePicture hit={hit} />
          <span className="fr-go" aria-hidden="true">
            <Icon name="play" size={20} />
          </span>
        </div>
        <div className="fr-card-text">
          <h3 className={lettered ? 'sr-only' : 'card-title'}>{show ?? hit.title}</h3>
          {ep && <p className="fr-ep">{show ? `${ep}: ${hit.title}` : ep}</p>}
          <FreeFacts hit={hit} rating short />
        </div>
      </Link>
      {hit.item && (
        <Link to={titlePath(hit.item)} className="fr-info" aria-label={t('frei.detailsOf', { title: hit.title })} title={t('common.details')}>
          <Icon name="info" size={20} />
        </Link>
      )}
    </article>
  )
}
