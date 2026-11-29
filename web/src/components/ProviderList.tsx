import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Toggle } from './Controls'
import { useI18n } from '../i18n'
import { ApiError, api, type ProviderInfo, type Settings } from '../lib/api'

/** Every stream website with an on/off switch; saved at once into the scan settings. At least one stays on. */
export default function ProviderList() {
  const { t } = useI18n()
  const qc = useQueryClient()
  const list = useQuery({ queryKey: ['providers'], queryFn: api.providers, retry: false })
  const save = useMutation({
    mutationFn: async (off: string[]) => {
      const s = qc.getQueryData<Settings>(['settings']) ?? (await api.settings())
      const next = { ...s, providers_off: off }
      await api.settingsPut(next)
      return next
    },
    onSuccess: (next) => {
      qc.setQueryData(['settings'], next)
      qc.setQueryData<ProviderInfo[]>(['providers'], (old) => old?.map((p) => ({ ...p, on: !next.providers_off.includes(p.id) })))
    },
  })
  const all = list.data ?? []
  if (!all.length) return list.isError ? <p className="field-error">{t('set.saveFailed')}</p> : null
  const offOf = (ps: ProviderInfo[]) => ps.filter((p) => !p.on).map((p) => p.id)
  const on = all.filter((p) => p.on).length
  const toggle = (id: string, v: boolean) => save.mutate(v ? offOf(all).filter((x) => x !== id) : [...offOf(all), id])
  // "all off" keeps the first website on: a scan with none would find nothing
  const allOff = all.slice(1).map((p) => p.id)
  const lastOne = on === 1
  return (
    <div className="web-list">
      <div className="web-head">
        <p className="pref-label" aria-live="polite">
          {t('web.count', { a: on, b: all.length })}
        </p>
        <div className="web-bulk">
          <button type="button" className="chip" disabled={save.isPending || on === all.length} onClick={() => save.mutate([])}>
            {t('web.allOn')}
          </button>
          <button type="button" className="chip" disabled={save.isPending || lastOne} onClick={() => save.mutate(allOff)}>
            {t('web.allOff')}
          </button>
        </div>
      </div>
      <p className="field-hint">{lastOne ? t('web.oneStays') : t('web.hint')}</p>
      <div className="src-grid">
        {all.map((p) => (
          <Toggle
            key={p.id}
            label={p.name}
            hint={
              <span className="web-kinds">
                {p.movie && <span className="tag">{t('web.movies')}</span>}
                {p.tv && <span className="tag">{t('web.shows')}</span>}
              </span>
            }
            checked={p.on}
            disabled={save.isPending || (p.on && lastOne)}
            onChange={(v) => toggle(p.id, v)}
          />
        ))}
      </div>
      {save.isError && (
        <p className="field-error" role="alert">
          {save.error instanceof ApiError && save.error.status === 400 ? t('web.oneStays') : t('set.saveFailed')}
        </p>
      )}
    </div>
  )
}
