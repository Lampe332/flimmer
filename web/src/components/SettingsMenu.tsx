import { NavLink } from 'react-router'
import { useI18n } from '../i18n'
import Icon from './Icon'
import { SyncDot } from './SyncBadge'
import { UpdateDot } from './UpdateWindow'

/** The gear in the header: opens the settings page (the language is chosen there). */
export default function SettingsMenu() {
  const { t } = useI18n()
  return (
    <NavLink to="/einstellungen" className="header-icon settings-btn" data-tour="settings" aria-label={t('settings.title')} title={t('settings.title')}>
      <Icon name="gear" size={22} />
      <UpdateDot />
      <SyncDot />
    </NavLink>
  )
}
