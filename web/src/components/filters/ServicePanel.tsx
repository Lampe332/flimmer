import { useState } from 'react'
import { useI18n } from '../../i18n'
import { setPrefs, usePrefs } from '../../lib/prefs'
import { useServiceList, type FilterState } from './useFilters'

/** The user's own streaming services: picking one saves it in the settings and filters at once. */
export default function ServicePanel({ f }: { f: FilterState }) {
  const { t } = useI18n()
  const saved = usePrefs().services
  const list = useServiceList()
  const active = f.filters.services.length > 0
  const mine = active ? f.filters.services : saved
  // the own ones first, in the order of the moment the panel opened: nothing moves under the pointer
  const [first] = useState(mine)
  const [find, setFind] = useState('')
  const word = find.trim().toLowerCase()
  const all = list.data ?? []
  const shown = [...all.filter((s) => first.includes(s.id)), ...all.filter((s) => !first.includes(s.id))].filter(
    (s) => !word || s.name.toLowerCase().includes(word),
  )

  const toggle = (id: number) => {
    const next = mine.includes(id) ? mine.filter((x) => x !== id) : [...mine, id].slice(-60)
    setPrefs({ services: next })
    f.set({ services: next })
  }

  if (list.isError) return <p className="sb-note">{t('stoebern.servicesError')}</p>
  return (
    <>
      <label className="sb-switch">
        <input
          type="checkbox"
          role="switch"
          checked={active}
          disabled={!mine.length}
          onChange={() => f.set({ services: active ? [] : saved })}
        />
        <span>{t('stoebern.servicesOnly')}</span>
      </label>
      {!mine.length && <p className="sb-note">{t('stoebern.servicesPick')}</p>}
      {all.length > 16 && (
        <input
          type="search"
          className="sb-find"
          value={find}
          placeholder={t('stoebern.servicesFind')}
          aria-label={t('stoebern.servicesFind')}
          onChange={(e) => setFind(e.target.value)}
        />
      )}
      <div className="sb-services" aria-busy={list.isPending}>
        {list.isPending
          ? Array.from({ length: 12 }, (_, n) => <span key={n} className="sb-service is-wait" />)
          : shown.map((s) => (
              <button key={s.id} type="button" data-opt className="sb-service" aria-pressed={mine.includes(s.id)} onClick={() => toggle(s.id)}>
                {s.logo ? <img src={s.logo} alt="" width={48} height={48} loading="lazy" decoding="async" /> : <i aria-hidden="true">{s.name.charAt(0)}</i>}
                <span>{s.name}</span>
              </button>
            ))}
      </div>
      {!list.isPending && shown.length === 0 && <p className="sb-note">{t('stoebern.servicesNone')}</p>}
    </>
  )
}
