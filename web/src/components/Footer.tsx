import { Link, useLocation } from 'react-router'
import { useI18n } from '../i18n'
import { useConcealed } from '../lib/hentaiLock'
import { IS_ANDROID_APP, useCoarse, useIsPhone } from '../lib/platform'
import { Mark } from './Logo'

/** The last line of every page: where the data comes from and the three links the header does not have. */
export default function Footer() {
  const { t, lang } = useI18n()
  const concealed = useConcealed()
  const hub = /^\/hentais(?:\/|$)/.test(useLocation().pathname) && !concealed
  const touch = useCoarse()
  const phone = useIsPhone()
  return (
    <footer className="footer">
      <p className="footer-note">
        <Mark size={18} className="footer-mark" />
        {hub ? <span>
          {lang === 'de' ? 'Online-Katalog mit Daten von ' : 'Online catalogue powered by '}
          <a href="https://anilist.co/" target="_blank" rel="noreferrer noopener">AniList</a>.
        </span> : <span>
          {t(IS_ANDROID_APP ? 'footer.beforeApp' : 'footer.before')}{' '}
          <a href="https://www.themoviedb.org/" target="_blank" rel="noreferrer noopener">
            TMDB
          </a>
          {t('footer.after')}
        </span>}
      </p>
      <nav className="footer-nav" aria-label={t('nav.footer')}>
        <Link to={hub ? '/hentais/settings' : '/einstellungen'}>{t('settings.title')}</Link>
        <Link to="/hilfe">{t('help.title')}</Link>
        {!touch && !phone && (
          <button type="button" onClick={() => window.dispatchEvent(new Event('flimmer:keys'))}>
            {t('shell.keys')}
          </button>
        )}
      </nav>
    </footer>
  )
}
