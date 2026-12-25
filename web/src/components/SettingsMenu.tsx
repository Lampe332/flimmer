import { NavLink } from 'react-router'
import { LANGUAGES, useI18n } from '../i18n'
import Icon from './Icon'
import { SyncDot } from './SyncBadge'

/** Settings in the header. On a PC a small button with the current language code, on touch screens the gear alone. */
export default function SettingsMenu({ wide = false }: { wide?: boolean }) {
  const { lang, t } = useI18n()
  const current = LANGUAGES.find((l) => l.id === lang) ?? LANGUAGES[0]
  return (
    <NavLink
      to="/einstellungen"
      className={({ isActive }) => `${wide ? 'settings-btn is-wide' : 'header-icon settings-btn'}${isActive ? ' active' : ''}`}
      data-tour="settings"
      aria-label={t('settings.title')}
      title={t('settings.title')}
    >
      <Icon name={wide ? 'sliders' : 'gear'} size={wide ? 18 : 22} />
      {wide && <span aria-hidden="true">{current.id.toUpperCase()}</span>}
      <SyncDot />
    </NavLink>
  )
}
