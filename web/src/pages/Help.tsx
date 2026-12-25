import { Link, useNavigate } from 'react-router'
import Icon from '../components/Icon'
import { ProtonSteps } from '../components/SetupParts'
import { startTour } from '../components/Tour'
import { useI18n, type Key } from '../i18n'
import { PLAYER_KEYS } from '../lib/keys'
import { useCoarse, useIsPhone } from '../lib/platform'
import { useTitle } from '../lib/title'

/** On a phone the player is used with fingers, so the help shows these instead of the keyboard shortcuts. */
const GESTURES: { id: string; how: Key; what: Key }[] = [
  { id: 'tap', how: 'help.gTap', what: 'help.gTapWhat' },
  { id: 'double', how: 'help.gDouble', what: 'help.gDoubleWhat' },
  { id: 'scrub', how: 'help.gScrub', what: 'help.gScrubWhat' },
  { id: 'subs', how: 'help.gSubs', what: 'help.gSubsWhat' },
]

/** The eight questions people ask most; `to` leads to the place the answer talks about. */
const FAQ: { q: Key; a: Key; to?: string; steps?: boolean }[] = [
  { q: 'einst.q1', a: 'einst.a1', to: '/mediathek' },
  { q: 'einst.q2', a: 'einst.a2', to: '/mediathek' },
  { q: 'einst.q3', a: 'einst.a3', to: '/merkliste' },
  { q: 'einst.q4', a: 'einst.a4', to: '/einstellungen/wiedergabe' },
  { q: 'einst.q5', a: 'einst.a5', to: '/einstellungen/geraete' },
  { q: 'einst.q6', a: 'einst.a6', steps: true },
  { q: 'einst.q7', a: 'einst.a7', to: '/einstellungen/daten' },
  { q: 'einst.q8', a: 'einst.a8', to: '/einstellungen/daten' },
]

export default function Help() {
  const { t } = useI18n()
  useTitle(t('help.title'))
  const navigate = useNavigate()
  const coarse = useCoarse()
  const phone = useIsPhone()
  const touch = coarse || phone
  const keys: { id: string; keys: string; what: string }[] = [
    { id: 'search', keys: '/', what: t('help.keySearch') },
    ...PLAYER_KEYS.map((k) => ({ id: k.id, keys: k.keys.startsWith('vp.') ? t(k.keys as Key) : k.keys, what: t(k.what) })),
  ]
  return (
    <div className="home browse pg help">
      <div className="pg-body einst-help">
        <header className="einst-help-head">
          <h1 className="einst-title">{t('help.title')}</h1>
          <div className="einst-help-ways">
            <button
              type="button"
              className="btn btn-glass"
              onClick={() => {
                navigate('/')
                window.setTimeout(startTour, 300)
              }}
            >
              <Icon name="play" size={16} />
              {t('pref.tour')}
            </button>
            <Link to="/einstellungen" className="btn btn-glass">
              <Icon name="sliders" size={16} />
              {t('settings.title')}
            </Link>
          </div>
        </header>
        <section className="einst-faq" aria-labelledby="help-faq">
          <h2 className="einst-help-title" id="help-faq">
            {t('help.faq')}
          </h2>
          {FAQ.map((f) => (
            <details key={f.q} className="einst-faq-item">
              <summary>
                {t(f.q)}
                <Icon name="down" size={18} />
              </summary>
              <div className="einst-faq-body">
                <p>{t(f.a)}</p>
                {f.steps && (
                  <>
                    <h3>{t('vpn.howTitle')}</h3>
                    <ProtonSteps />
                  </>
                )}
                {f.to && (
                  <Link to={f.to} className="link-btn">
                    {t('einst.goto')}
                  </Link>
                )}
              </div>
            </details>
          ))}
        </section>
        {touch ? (
          <section className="einst-keys" aria-labelledby="help-gestures">
            <h2 className="einst-help-title" id="help-gestures">
              {t('help.gestures')}
            </h2>
            <dl className="vp-help-list help-gestures">
              {GESTURES.map((g) => (
                <div key={g.id}>
                  <dt>{t(g.how)}</dt>
                  <dd>{t(g.what)}</dd>
                </div>
              ))}
            </dl>
          </section>
        ) : (
        <section className="einst-keys" aria-labelledby="help-keys">
          <h2 className="einst-help-title" id="help-keys">
            {t('vp.shortcuts')}
          </h2>
          <dl className="vp-help-list">
            {keys.map((k) => (
              <div key={k.id}>
                <dt>
                  {k.keys.split(' / ').map((part, i) => (
                    <span key={part}>
                      {i > 0 && ' '}
                      <kbd>{part}</kbd>
                    </span>
                  ))}
                </dt>
                <dd>{k.what}</dd>
              </div>
            ))}
          </dl>
        </section>
        )}
        <section className="einst-credits" aria-labelledby="help-credits">
          <h2 className="einst-help-title" id="help-credits">
            {t('help.credits')}
          </h2>
                      <p>
              {t('help.creditsSkip')
                .split(/(\{skipdb\}|\{odbl\})/)
                .map((part, i) =>
                  part === '{skipdb}' ? (
                    <a key={i} href="https://skipdb.tv" target="_blank" rel="noreferrer noopener">
                      SkipDB (skipdb.tv)
                    </a>
                  ) : part === '{odbl}' ? (
                    <a key={i} href="https://opendatacommons.org/licenses/odbl/1-0/" target="_blank" rel="noreferrer noopener">
                      Open Database License 1.0 (opendatacommons.org/licenses/odbl/1-0/)
                    </a>
                  ) : (
                    part
                  ),
                )}
            </p>
        </section>
      </div>
    </div>
  )
}
