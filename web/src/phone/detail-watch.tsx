import { useQuery } from '@tanstack/react-query'
import { useState } from 'react'
import { Link } from 'react-router'
import { channelName } from '../components/free/channels'
import Icon from '../components/Icon'
import { useI18n, type Key } from '../i18n'
import type { MediaType } from '../lib/api'
import { extra, type FreeHit, type Service } from '../lib/extra'
import { formatHeight, formatRuntime } from '../lib/format'
import { usePrefs } from '../lib/prefs'

const NOTE: Record<NonNullable<FreeHit['note']>, Key> = { ad: 'htitel.freeAd', ov: 'htitel.freeOv', sign: 'htitel.freeSign' }
const HOUR = 3_600_000

/** Legal free copies (Mediathek, Internet Archive). Nothing at all when there are none or the server cannot say. */
export function FreeWatch({ type, id, s, e }: { type: MediaType; id: number; s?: number; e?: number }) {
  const { t } = useI18n()
  const [all, setAll] = useState(false)
  const q = useQuery({ queryKey: ['free', type, id, s, e], queryFn: () => extra.free(type, id, s, e), retry: false, staleTime: HOUR })
  const hits = q.data?.results ?? []
  if (hits.length === 0) return null
  return (
    <section className="pd-sec" aria-labelledby="pd-free">
      <h2 id="pd-free">{t('htitel.free')}</h2>
      <ul className="pd-free">
        {hits.slice(0, all ? undefined : 3).map((h) => (
          <li key={h.id}>
            <Link to={`/play/frei/${encodeURIComponent(h.id)}`} state={{ hit: h }} className="p-row pd-free-row">
              <Icon name="play" size={20} solid />
              <span className="p-row-text">
                <span className="p-row-title">{channelName(h.channel)}</span>
                <span className="p-row-hint">{[formatRuntime(h.minutes || null), formatHeight(h.height), h.age ? t('frei.age', { age: h.age }) : null, h.note && t(NOTE[h.note])].filter(Boolean).join(' · ')}</span>
              </span>
            </Link>
          </li>
        ))}
      </ul>
      {hits.length > 3 && !all && (
        <button type="button" className="pd-morebtn" onClick={() => setAll(true)}>
          {t('htitel.more')}
          <Icon name="down" size={18} />
        </button>
      )}
    </section>
  )
}

/** Streaming services that carry the title, the user's own first. */
export function WhereToWatch({ type, id }: { type: MediaType; id: number }) {
  const { t } = useI18n()
  const own = usePrefs().services
  const q = useQuery({ queryKey: ['where', type, id], queryFn: () => extra.where(type, id), retry: false, staleTime: HOUR })
  const w = q.data
  if (!w) return null
  const kinds: [Service[] | undefined, Key][] = [
    [w.flatrate, 'htitel.flat'],
    [w.free, 'htitel.gratis'],
    [w.ads, 'htitel.ads'],
    [w.rent, 'htitel.rent'],
    [w.buy, 'htitel.buy'],
  ]
  const seen = new Map<number, { s: Service; kind: Key; mine: boolean }>()
  for (const [list, kind] of kinds)
    for (const s of list ?? []) {
      if (seen.has(s.id)) continue
      const mine = own.includes(s.id) && kind !== 'htitel.rent' && kind !== 'htitel.buy'
      seen.set(s.id, { s, kind: mine && kind === 'htitel.flat' ? 'htitel.own' : kind, mine })
    }
  const rows = [...seen.values()].sort((a, b) => Number(b.mine) - Number(a.mine))
  if (rows.length === 0) return null
  return (
    <section className="pd-sec" aria-labelledby="pd-where">
      <h2 id="pd-where">{t('htitel.where')}</h2>
      <ul className="pd-swipe pd-where">
        {rows.map(({ s, kind, mine }) => {
          const body = (
            <>
              {s.logo ? <img src={s.logo} alt="" width={56} height={56} loading="lazy" decoding="async" /> : <span className="pd-where-blank"><Icon name="tv" size={24} /></span>}
              <span className="pd-where-name">{s.name}</span>
              <span className={`pd-where-kind${mine ? ' is-mine' : ''}`}>{t(kind)}</span>
            </>
          )
          return (
            <li key={s.id}>
              {w.link ? (
                <a href={w.link} target="_blank" rel="noreferrer noopener">
                  {body}
                </a>
              ) : (
                <div>{body}</div>
              )}
            </li>
          )
        })}
      </ul>
      <p className="pd-src">{t('htitel.whereSrc')}</p>
    </section>
  )
}
