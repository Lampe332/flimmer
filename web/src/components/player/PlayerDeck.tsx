import { useEffect } from 'react'
import { Link, useNavigate } from 'react-router'
import { useI18n } from '../../i18n'
import { isPlayerPath } from '../../lib/platform'
import { getPrefs } from '../../lib/prefs'
import Icon from '../Icon'

/**
 * "Vollbild beim Abspielen": the browser only allows fullscreen shortly after a click, and the stream is often
 * ready later. So the page goes fullscreen right when the player opens (the click on "Abspielen") and leaves it
 * with the player. Going on to the next episode is no leaving, also where the page starts anew for it.
 */
let mine = false
export function useAutoFullscreen() {
  useEffect(() => {
    const html = document.documentElement
    if (getPrefs().autoFullscreen && !document.fullscreenElement) {
      void html
        .requestFullscreen?.()
        .then(() => {
          mine = true
        })
        .catch(() => undefined)
    }
    return () => {
      window.setTimeout(() => {
        if (!mine || isPlayerPath(window.location.pathname)) return
        mine = false
        if (document.fullscreenElement === html) void document.exitFullscreen().catch(() => undefined)
      }, 0)
    }
  }, [])
}

type Heading = {
  backTo: string
  backdrop?: string | null
  title: string
  episode?: string
  name?: string | null
}

export function PlayerHeading({ backTo, backdrop, title, episode, name }: Heading) {
  const { t } = useI18n()
  const navigate = useNavigate()
  return (
    <>
      <div className="player-glow" aria-hidden="true">
        {backdrop && <img src={backdrop} alt="" />}
      </div>
      <div className="player-top">
        <Link
          to={backTo}
          className="back-link"
          aria-label={t('player.back')}
          title={t('player.back')}
          onClick={(ev) => {
            // Came here from inside Flimmer: go back to exactly that page (and its scroll position).
            if (((window.history.state as { idx?: number } | null)?.idx ?? 0) > 0) {
              ev.preventDefault()
              void navigate(-1)
            }
          }}
        >
          <Icon name="left" size={18} />
        </Link>
        <div className="player-heading">
          <h1 className="player-title">{title}</h1>
          {episode && (
            <p className="player-ep">
              {episode}
              {name && <span className="player-ep-name">{name}</span>}
            </p>
          )}
        </div>
      </div>
    </>
  )
}

export function EpisodeNav({ prev, next }: { prev?: () => void; next?: () => void }) {
  const { t } = useI18n()
  return (
    <div className="ep-nav">
      <button type="button" className="btn btn-glass" disabled={!prev} onClick={prev}>
        <Icon name="left" size={16} />
        {t('player.prevEpisode')}
      </button>
      <button type="button" className="btn btn-glass" disabled={!next} onClick={next}>
        {t('player.nextEpisode')}
        <Icon name="right" size={16} />
      </button>
    </div>
  )
}
