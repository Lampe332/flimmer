import { Link } from 'react-router'
import { useI18n, type Key } from '../i18n'
import { IS_ANDROID_APP } from '../lib/platform'
import Icon, { type IconName } from './Icon'
import { Mark } from './Logo'

const LINKS: { to: string; label: Key; icon: IconName }[] = [
  { to: '/filme', label: 'nav.movies', icon: 'film' },
  { to: '/serien', label: 'nav.tv', icon: 'tv' },
  { to: '/merkliste', label: 'nav.watchlist', icon: 'bookmark' },
  { to: '/suche', label: 'nav.search', icon: 'search' },
  { to: '/einstellungen', label: 'settings.title', icon: 'gear' },
  { to: '/hilfe', label: 'help.title', icon: 'help' },
]

const toTop = () => {
  const still =
    document.documentElement.dataset.motion === 'reduce' || window.matchMedia('(prefers-reduced-motion: reduce)').matches
  window.scrollTo({ top: 0, behavior: still ? 'auto' : 'smooth' })
}

/** The last thing on every page, in the look of the home page: the lamp of the logo lights the edge, links are pills. */
export default function Footer() {
  const { t } = useI18n()
  return (
    <footer className="footer">
      <div className="footer-inner">
        <div className="footer-lead">
          <Link to="/" className="footer-brand" aria-label={t('app.home')}>
            <Mark size={28} />
            <span className="footer-word" aria-hidden="true">
              Flimmer
            </span>
          </Link>
          <p className="footer-note">
            {t(IS_ANDROID_APP ? 'footer.beforeApp' : 'footer.before')}{' '}
            <a href="https://www.themoviedb.org/" target="_blank" rel="noreferrer noopener">
              TMDB
            </a>
            {t('footer.after')}
          </p>
        </div>
        <nav className="footer-nav" aria-label={t('nav.footer')}>
          {LINKS.map((l) => (
            <Link key={l.to} to={l.to}>
              <Icon name={l.icon} size={15} />
              {t(l.label)}
            </Link>
          ))}
        </nav>
        <button type="button" className="footer-top" aria-label={t('footer.top')} title={t('footer.top')} onClick={toTop}>
          <Icon name="down" size={18} />
        </button>
      </div>
    </footer>
  )
}
