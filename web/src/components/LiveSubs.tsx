/** Settings: the speech model for live subtitles, downloaded, switched and deleted here. Windows app only. */
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useEffect, useRef, type CSSProperties } from 'react'
import { useI18n } from '../i18n'
import { api, type SpeechModel, type SpeechStatus } from '../lib/api'
import { formatBytes } from '../lib/torrents'
import Icon from './Icon'
import '../live-subs.css'

export default function LiveSubs() {
  const { t } = useI18n()
  const qc = useQueryClient()
  const { data } = useQuery({
    queryKey: ['speech'], queryFn: api.speechStatus, retry: 1,
    refetchInterval: (q) => (q.state.data?.job && !q.state.data.job.error ? 700 : false),
  })
  const act = useMutation({
    mutationFn: (run: () => Promise<SpeechStatus>) => run(),
    onSuccess: (s) => qc.setQueryData(['speech'], s),
    onError: () => void qc.invalidateQueries({ queryKey: ['speech'] }),
  })
  const here = useRef<HTMLElement>(null)
  const supported = data?.supported
  // "Set up live subtitles" in the player leads here
  useEffect(() => {
    if (supported && window.location.hash === '#live') here.current?.scrollIntoView({ block: 'center' })
  }, [supported])
  if (!data?.supported) return null
  const job = data.job
  const running = !!job && !job.error
  const row = (m: SpeechModel) => {
    const name = t(`sub.model.${m.id}`)
    const loading = running && job.model === m.id
    const used = data.active === m.id
    const part = loading ? Math.min(100, (job.done / job.total) * 100) : 0
    return (
      <li key={m.id} className={`ls-model${used ? ' is-used' : ''}`}>
        <div className="ls-text">
          <b>{name}</b>
          <span className="field-hint">{t(`sub.model.${m.id}Hint`)} {formatBytes(m.size)}</span>
        </div>
        <div className="ls-act">
          {loading ? (
            <button type="button" className="btn btn-glass btn-s" onClick={() => act.mutate(api.speechCancel)}>{t('sub.stop')}</button>
          ) : used ? (
            <span className="ls-used"><Icon name="check" size={16} />{t('sub.inUse')}</span>
          ) : (
            <button type="button" className={`btn btn-s ${m.id === 'turbo' && !data.active ? 'btn-primary' : 'btn-glass'}`} disabled={running || act.isPending} onClick={() => act.mutate(() => api.speechUse(m.id))}>
              {!m.installed && <Icon name="download" size={16} />}{t(m.installed ? 'sub.use' : 'sub.get')}
            </button>
          )}
          {m.installed && (
            <button type="button" className="ls-remove" disabled={running || act.isPending} aria-label={t('sub.remove', { name })} title={t('sub.remove', { name })} onClick={() => act.mutate(() => api.speechRemove(m.id))}>
              <Icon name="trash" size={17} />
            </button>
          )}
        </div>
        {loading && (
          <div className="ls-load">
            <div className="ls-bar" role="progressbar" aria-label={name} aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(part)} style={{ '--p': `${part}%` } as CSSProperties}><span /></div>
            <span>{t('sub.loading', { done: formatBytes(job.done), total: formatBytes(job.total) })}</span>
          </div>
        )}
        {job?.error && job.model === m.id && <p className="ls-fail" role="alert">{t(`sub.fail.${job.error}`)}</p>}
      </li>
    )
  }
  return (
    <section id="live" ref={here} className="set-card pref-card pref-group" aria-label={t('sub.liveTitle')}>
      <h3 className="pref-group-title">{t('sub.liveTitle')}</h3>
      <p className="field-hint pref-group-note">{t('sub.liveHint')}</p>
      <ul className="ls-models">{data.models.map(row)}</ul>
      <p className="field-hint ls-foot">{t('sub.livePrivacy')}</p>
    </section>
  )
}
