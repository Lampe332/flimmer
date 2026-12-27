import { useState } from 'react'
import { useI18n } from '../i18n'
import { CopyChip, Guide } from './Guide'
import Icon from './Icon'
import { OpenPage, TokenField } from './SetupParts'

/** From no TMDB account to a saved key. The key only has to be copied, TokenField picks it up. */
export default function TmdbGuide({ onSaved }: { onSaved?: () => void }) {
  const { t } = useI18n()
  const [at, setAt] = useState(0)
  return (
    <Guide
      at={at}
      onAt={setAt}
      steps={[
        {
          title: t('setup.key1'),
          body: (
            <div className="gd-row">
              <button type="button" className="btn btn-primary" onClick={() => setAt(1)}>
                {t('setup.haveAccount')}
              </button>
              <OpenPage page="tmdb_signup" label={t('ob.tmdbSignup')} onOpen={() => setAt(1)} />
            </div>
          ),
        },
        {
          title: t('setup.key2'),
          body: (
            <>
              <div className="gd-row">
                <OpenPage page="tmdb_api" label={t('ob.tmdbApiPage')} strong />
              </div>
              <p>{t('setup.key2Text')}</p>
              <figure className="gd-pic" aria-hidden="true">
                <figcaption>themoviedb.org/settings/api</figcaption>
                <div>
                  <b>API Key</b>
                  <code>3f9a••••••••••••••••••••••••••••</code>
                </div>
                <div>
                  <b>API Read Access Token</b>
                  <code>eyJhbGciOiJIUzI1NiJ9•••••••••••••••••••••••••</code>
                </div>
              </figure>
              <TokenField onSaved={onSaved} />
              <details className="gd-more">
                <summary>
                  {t('setup.form')}
                  <Icon name="down" size={15} />
                </summary>
                <div>
                  <p>{t('setup.formText')}</p>
                  <CopyChip label="Application Name" value="Flimmer" />
                  <CopyChip label="Application URL" value="http://localhost" />
                  <CopyChip label="Application Summary" value="Private movie and TV app for my own use at home" />
                </div>
              </details>
            </>
          ),
        },
      ]}
    />
  )
}
