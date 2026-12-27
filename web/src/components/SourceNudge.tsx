import { useState } from 'react'
import { Link } from 'react-router'
import { useI18n } from '../i18n'
import { useInstalled } from '../lib/extensions'
import Icon from './Icon'
import '../guide.css'

const KEY = 'flimmer.nudge.sources'

/** Home, as long as nothing is installed: the step that was skipped in the setup. Goes away for good on "Not now". */
export default function SourceNudge() {
  const { t } = useI18n()
  const installed = useInstalled()
  const [off, setOff] = useState(() => {
    try {
      return localStorage.getItem(KEY) === '1'
    } catch {
      return false
    }
  })
  if (off || !installed.data || installed.data.length > 0) return null
  return (
    <aside className="nudge" aria-label={t('setup.homeTitle')}>
      <span className="nudge-ico" aria-hidden="true">
        <Icon name="layers" size={22} />
      </span>
      <p className="nudge-text">
        <b>{t('setup.homeTitle')}</b>
        <span>{t('setup.homeText')}</span>
      </p>
      <span className="nudge-do">
        <Link to="/einstellungen/erweiterungen?tab=market" className="btn btn-primary btn-s">
          {t('setup.addNow')}
        </Link>
        <button
          type="button"
          className="btn btn-glass btn-s"
          onClick={() => {
            setOff(true)
            try {
              localStorage.setItem(KEY, '1')
            } catch {
              /* storage blocked: back on the next start */
            }
          }}
        >
          {t('taste.later')}
        </button>
      </span>
    </aside>
  )
}
