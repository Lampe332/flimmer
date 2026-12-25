import { useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { useNavigate } from 'react-router'
import { useI18n } from '../i18n'
import { isMediaType, playPath } from '../lib/api'
import { formatClock } from '../lib/format'
import { nowPlayingApi, type NowPlaying } from '../lib/nowPlaying'
import Icon from './Icon'

const HIDDEN_KEY = 'flimmer.handoffHidden'
const PAUSED_MS = 10 * 60_000
/** Reports come every 10 seconds: older than this, the player there is no longer running. */
const PLAYING_MS = 35_000

const time = (n: NowPlaying) => (typeof n.updated_at === 'number' ? n.updated_at : new Date(n.updated_at).getTime())
const keyOf = (n: NowPlaying) => `${n.device}/${n.type}/${n.id}/${n.season}/${n.episode}`

function hiddenKey(): string | null {
  try {
    return sessionStorage.getItem(HIDDEN_KEY)
  } catch {
    return null
  }
}

/** "Läuft auf PC: Dune, 1:12:30" with "Hier weiterschauen": takes over what plays on another device. */
export default function Handoff() {
  const { t } = useI18n()
  const navigate = useNavigate()
  const [hidden, setHidden] = useState(hiddenKey)
  const list = useQuery({
    queryKey: ['now-playing'],
    queryFn: nowPlayingApi.list,
    retry: false,
    staleTime: 5_000,
    refetchInterval: (q) => (q.state.status === 'error' ? 120_000 : 10_000),
  })
  const now = Date.now()
  const n = (list.data ?? [])
    .filter((x) => !x.self && isMediaType(x.type) && x.position > 0 && now - time(x) < PAUSED_MS)
    .sort((a, b) => time(b) - time(a))[0]
  if (!n || list.isError || keyOf(n) === hidden) return null

  const running = !n.paused && now - time(n) < PLAYING_MS
  const device = t(n.kind === 'phone' ? 'sync.devPhone' : n.kind === 'tablet' ? 'sync.devTablet' : 'sync.devPc')
  const title = n.type === 'tv' ? `${n.title} ${t('player.episodeLabel', { s: n.season, e: n.episode })}` : n.title
  const hide = () => {
    setHidden(keyOf(n))
    try {
      sessionStorage.setItem(HIDDEN_KEY, keyOf(n))
    } catch {
      // It stays hidden until the page reloads.
    }
  }
  return (
    <aside className="handoff" aria-label={t('sync.here')}>
      <Icon name={n.kind === 'pc' ? 'app' : n.kind} size={20} />
      <span className="handoff-text">
        <span className="handoff-where">{t(running ? 'sync.onNow' : 'sync.onPaused', { device })}</span>
        <span className="handoff-what">
          <span className="handoff-title">{title}</span>
          <span className="handoff-time">{formatClock(n.position)}</span>
        </span>
      </span>
      <button
        type="button"
        className="btn btn-primary btn-s"
        onClick={() => navigate(n.type === 'tv' ? playPath('tv', n.id, n.season, n.episode) : playPath('movie', n.id), { state: { at: n.position, ts: Date.now() } })}
      >
        {t('sync.here')}
      </button>
      <button type="button" className="handoff-x" aria-label={t('sync.hide')} onClick={hide}>
        <Icon name="close" size={18} />
      </button>
    </aside>
  )
}
