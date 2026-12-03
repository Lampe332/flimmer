import { useEffect, type ReactNode } from 'react'
import { Link, useLocation } from 'react-router'
import { useI18n } from '../i18n'
import { bindAmbient, imageColor, setAmbient } from '../lib/ambient'
import { ApiError } from '../lib/api'
import { errorText } from '../lib/errors'
import Icon, { type IconName } from './Icon'
import { Mark } from './Logo'
import { StageImg } from './Stage'
import '../browse.css'

type StageProps = {
  icon: IconName
  kicker: string
  title: ReactNode
  sub?: ReactNode
  /** Picture behind the page name; without one the stage is lit by the lamp alone. */
  backdrop?: string | null
  /** Right side of the stage: actions, tabs, a badge. */
  side?: ReactNode
  /** Under the sub line (a search field, a row of chips). */
  children?: ReactNode
  className?: string
}

/** The stage on top of a page, the same as on Movies/TV shows: page name large, a picture behind it. */
export function PageStage({ icon, kicker, title, sub, backdrop = null, side, children, className = '' }: StageProps) {
  // the mood light of the page takes the colour of the stage picture
  useEffect(() => {
    if (!backdrop) {
      setAmbient('hero', null)
      return
    }
    let on = true
    void imageColor(backdrop).then((c) => {
      if (on) setAmbient('hero', c)
    })
    return () => {
      on = false
    }
  }, [backdrop])
  useEffect(() => () => setAmbient('hero', null), [])

  return (
    <>
      <div className="home-ambient" aria-hidden="true" ref={bindAmbient}>
        <i />
        <i />
      </div>
      <section className={`bw-hero pg-hero ${backdrop ? 'has-img' : 'is-bare'} ${className}`}>
        <div className="bw-stage" aria-hidden="true">
          {backdrop ? <StageImg key={backdrop} src={backdrop} className="bw-img" eager /> : <div className="pg-glow" />}
          <div className="bw-shade" />
        </div>
        <div className="bw-body">
          <p className="bw-kicker">
            <Icon name={icon} size={15} />
            {kicker}
          </p>
          <h1 className="bw-title">{title}</h1>
          {sub && <p className="bw-sub">{sub}</p>}
          {children}
        </div>
        {side && <div className="pg-side">{side}</div>}
      </section>
    </>
  )
}

/** `page`: the state stands in for a whole page, so its title is the page's h1. */
/** `sources`: one failed source request is no sign of a stopped server, so it is not worded as one. */
export function ErrorState({
  error,
  onRetry,
  page,
  sources,
}: {
  error: unknown
  onRetry?: () => void
  page?: boolean
  sources?: boolean
}) {
  const { pathname } = useLocation()
  const { t } = useI18n()
  const status = error instanceof ApiError ? error.status : -1
  let title = t('err.generic')
  // The server's message is English and for the log; the text comes from its reason code.
  let text = errorText(error)
  if (status === 0 && sources) {
    title = t('err.sourcesDown')
    text = t('err.sourcesDownText')
  } else if (status === 0) {
    title = t('err.serverDown')
  } else if (status === 404) {
    title = t('err.notFound')
    text = t('err.notFoundText')
  } else if (status >= 500) {
    title = t('err.tmdbDown')
  }
  return (
    <div className="state is-error" role="alert">
      <span className="state-icon is-warn">
        <Icon name="warn" size={26} />
      </span>
      {page ? <h1>{title}</h1> : <h2>{title}</h2>}
      <p>{text}</p>
      <div className="state-actions">
        {onRetry && status !== 404 && (
          <button type="button" className="btn btn-primary" onClick={onRetry}>
            <Icon name="refresh" size={18} />
            {t('err.retry')}
          </button>
        )}
        {pathname !== '/' && (
          <Link to="/" className="btn btn-glass">
            {t('common.toHome')}
          </Link>
        )}
      </div>
    </div>
  )
}

type EmptyProps = { title: string; text: string; icon?: IconName; children?: ReactNode }

export function EmptyState({ title, text, icon = 'film', children }: EmptyProps) {
  return (
    <div className="state">
      <span className="state-icon">
        <Icon name={icon} size={26} />
      </span>
      <h2>{title}</h2>
      <p>{text}</p>
      {children && <div className="state-actions">{children}</div>}
    </div>
  )
}

export function CardSkeletons({ count = 8 }: { count?: number }) {
  return (
    <>
      {Array.from({ length: count }, (_, i) => (
        <div key={i} className="card card-skel" aria-hidden="true">
          <div className="card-poster skel" />
          <div className="skel skel-line" />
          <div className="skel skel-line short" />
        </div>
      ))}
    </>
  )
}

/** The mark, flickering like a lamp that is warming up. */
export function Flicker({ size = 44, label }: { size?: number; label?: string }) {
  return (
    <span className="flicker" role={label ? 'status' : undefined} aria-label={label}>
      <Mark size={size} />
    </span>
  )
}

export function PageLoader() {
  const { t } = useI18n()
  return (
    <div className="page-loader">
      <Flicker label={t('common.loading')} />
    </div>
  )
}
