import { useQuery } from '@tanstack/react-query'
import Icon from '../components/Icon'
import { useI18n, type Key } from '../i18n'
import type { MediaType } from '../lib/api'
import { extra, type Service } from '../lib/extra'
import { usePrefs } from '../lib/prefs'

const HOUR = 3_600_000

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
