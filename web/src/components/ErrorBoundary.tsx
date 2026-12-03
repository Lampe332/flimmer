import { Component, type ReactNode } from 'react'
import { t } from '../i18n'
import Icon from './Icon'

type Props = { children: ReactNode }
type State = { error: Error | null; tries: number }

/** A page's code or style file did not arrive (offline, server stopped while the app was open). */
let tryCount = 0
/** Goes up with every "try again": a page whose file failed loads it anew only then (App.tsx page()). */
export const loadTry = () => tryCount

const chunkFailed = (e: Error) =>
  /dynamically imported module|Failed to fetch|Importing a module script failed|Unable to preload CSS|error loading dynamically/i.test(e.message)

/** Catches render errors and failed lazy chunk loads. A missing chunk is a hint with "try again", not the crash page. */
export default class ErrorBoundary extends Component<Props, State> {
  state: State = { error: null, tries: 0 }

  static getDerivedStateFromError(error: Error): Partial<State> {
    return { error }
  }

  componentDidMount() {
    window.addEventListener('online', this.onOnline)
  }

  componentWillUnmount() {
    window.removeEventListener('online', this.onOnline)
  }

  // back online: the page loads by itself
  onOnline = () => {
    const { error } = this.state
    if (error && chunkFailed(error)) this.retry()
  }

  // A second miss while online: the browser may keep the failed file, a fresh load fetches it again.
  retry = () => {
    if (this.state.tries > 0 && navigator.onLine) {
      window.location.reload()
      return
    }
    tryCount++
    this.setState((s) => ({ error: null, tries: s.tries + 1 }))
  }

  // Texts come from the current language; App re-renders this boundary when it changes.
  render() {
    const { error } = this.state
    if (!error) return this.props.children
    if (chunkFailed(error)) {
      const offline = !navigator.onLine
      return (
        <div className="state is-error" role="alert">
          <span className="state-icon is-warn">
            <Icon name="warn" size={26} />
          </span>
          <h2>{t('err.pageMissing')}</h2>
          <p>{offline ? t('err.pageOffline') : t('err.pageRetry')}</p>
          <div className="state-actions">
            <button type="button" className="btn btn-primary" onClick={this.retry}>
              <Icon name="refresh" size={18} />
              {t('err.retry')}
            </button>
          </div>
        </div>
      )
    }
    return (
      <div className="state" role="alert">
        <span className="state-icon is-warn">
          <Icon name="warn" size={26} />
        </span>
        <h2>{t('err.crashed')}</h2>
        <p>{error.message}</p>
        <div className="state-actions">
          <button type="button" className="btn btn-primary" onClick={() => window.location.reload()}>
            <Icon name="refresh" size={18} />
            {t('err.reload')}
          </button>
        </div>
      </div>
    )
  }
}
