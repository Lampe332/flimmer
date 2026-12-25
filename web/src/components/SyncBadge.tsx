import { useEffect, useState } from 'react'
import { Link } from 'react-router'
import { useI18n } from '../i18n'
import { IS_ANDROID_APP } from '../lib/platform'
import { useRole } from '../lib/session'
import { useSyncStatus, type SyncStatus } from '../lib/sync'
import { ago, syncLine, syncState } from '../lib/syncText'
import Icon from './Icon'

/** Render again every second or so, for "vor 5 Sekunden". */
export function useTick(ms: number) {
  const [, tick] = useState(0)
  useEffect(() => {
    const timer = window.setInterval(() => tick((n) => n + 1), ms)
    return () => window.clearInterval(timer)
  }, [ms])
}

/** The state in words, with its dot and the PC below. */
export function SyncLine({ s }: { s: SyncStatus }) {
  const { t } = useI18n()
  useTick(1000)
  const state = syncState(s)
  const pc = s.hub_name ?? t('sync.pcUnnamed')
  return (
    <span className="sync-line">
      <span className={`sync-dot is-${state}`} aria-hidden="true" />
      <span className="sync-line-text">
        <span className="sync-line-state" role="status">
          {syncLine(s, t)}
        </span>
        <span className="sync-line-sub">{state === 'none' ? t('sync.stNoneHint') : s.last_ok ? t('sync.stWith', { pc, when: ago(s.last_ok, t) }) : pc}</span>
      </span>
    </span>
  )
}

/** Only the Android app syncs; a browser on the phone works on the PC directly. */
const useSyncs = () => useRole() === 'pc' && IS_ANDROID_APP

/** First line of the settings on phone and tablet: is the sync with the PC fine? */
export default function SyncBadge() {
  const syncs = useSyncs()
  const s = useSyncStatus(syncs).data
  if (!syncs || !s) return null
  return (
    <Link to="/einstellungen/sync" className="sync-badge">
      <SyncLine s={s} />
      <Icon name="right" size={18} />
    </Link>
  )
}

/** For the header: a small dot, only while something is wrong. */
export function SyncDot() {
  const { t } = useI18n()
  const syncs = useSyncs()
  const s = useSyncStatus(syncs).data
  if (!syncs || !s) return null
  const state = syncState(s)
  // Never connected is a choice, not a fault; being removed by the PC is one.
  if (state === 'ok' || state === 'running' || (state === 'none' && !s.revoked)) return null
  return <span className={`sync-dot is-${state}`} role="img" aria-label={syncLine(s, t)} />
}
