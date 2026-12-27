import { useEffect, useRef, useState, type RefObject } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { useLocation, useNavigate } from 'react-router'
import Icon from '../components/Icon'
import { Mark } from '../components/Logo'
import TmdbGuide from '../components/TmdbGuide'
import { LinkManager, MarketTab } from '../components/ExtensionsSettings'
import { Pairing } from '../components/SyncSettings'
import { LANGUAGES, useI18n, type Key } from '../i18n'
import { useExtLinks, useInstalled, useMarketplace } from '../lib/extensions'
import { setupApi, type SetupState } from '../lib/setup'
import { useOnDevice } from '../lib/platform'
import { syncApi, SYNC_KEY, useSyncStatus, type SyncStatus } from '../lib/sync'
import '../guide.css'

type Step = 'welcome' | 'pc' | 'tmdb' | 'sources' | 'done'
const ALL: Step[] = ['welcome', 'pc', 'tmdb', 'sources', 'done']
/** What the progress bar shows. The welcome page comes before it, connecting to a PC replaces the first two. */
const BAR: { id: Step; label: Key }[] = [
  { id: 'tmdb', label: 'ob.navTmdb' },
  { id: 'sources', label: 'setup.navSources' },
  { id: 'done', label: 'ob.navDone' },
]

/**
 * First-run setup, one thing per screen: what is coming, the TMDB key (copied, not typed), a marketplace link, done.
 * A phone or tablet can take everything over from the PC instead. Torrents, VPN and folders have working defaults and
 * stay in the settings.
 */
export default function Onboarding({ state, onFinish }: { state: SetupState; onFinish: () => void }) {
  const { t } = useI18n()
  // The step lives in the history entry: browser Back goes one step back, a reload stays on the step.
  const navigate = useNavigate()
  const loc = useLocation()
  const here = (loc.state as { obStep?: Step; obFrom?: Step } | null) ?? {}
  const step: Step = here.obStep && ALL.includes(here.obStep) ? here.obStep : 'welcome'
  const at = BAR.findIndex((s) => s.id === step)
  const heading = useRef<HTMLHeadingElement>(null)
  const to = { pathname: loc.pathname, search: loc.search }
  const go = (next: Step) => navigate(to, { state: { obStep: next, obFrom: step } })
  // the on-screen Back walks the same history entries as the browser's, as long as there is one
  const back = (prev: Step) => (here.obFrom === prev ? navigate(-1) : navigate(to, { replace: true, state: { obStep: prev } }))

  // Connected from outside the steps (a scanned code): show that, the PC has just handed over the key.
  const linked = useSyncStatus().data?.connected
  const was = useRef(linked)
  useEffect(() => {
    if (linked && was.current === false && (step === 'welcome' || step === 'tmdb')) go('pc')
    was.current = linked
  }, [linked])

  // Each step starts with its heading focused, so screen readers and keyboard users land at the top.
  useEffect(() => {
    heading.current?.focus()
    window.scrollTo(0, 0)
  }, [step])

  return (
    <div className="ob">
      <div className="ob-glow" aria-hidden="true" />
      <header className="ob-top">
        <span className="ob-brand">
          <Mark size={26} />
          Flimmer
        </span>
        {at >= 0 ? (
          <ol className="ob-steps" aria-label={t('ob.progress', { n: at + 1, total: BAR.length })}>
            {BAR.map((s, i) => (
              <li key={s.id} className={i < at ? 'is-done' : i === at ? 'is-now' : ''} aria-current={i === at ? 'step' : undefined}>
                <span className="ob-step-dot" aria-hidden="true">
                  {i < at ? <Icon name="check" size={12} stroke={2.6} /> : i + 1}
                </span>
                <span className="ob-step-label">{t(s.label)}</span>
              </li>
            ))}
          </ol>
        ) : (
          <LangSelect />
        )}
      </header>

      <main className="ob-card" key={step}>
        {step === 'welcome' && <Welcome heading={heading} onPc={() => go('pc')} onNext={() => go(state.tmdb === 'set' ? 'sources' : 'tmdb')} />}
        {step === 'pc' && <WithPc heading={heading} onBack={() => back('welcome')} onNext={() => go('done')} />}
        {step === 'tmdb' && <Tmdb heading={heading} has={state.tmdb === 'set'} onBack={() => back('welcome')} onNext={() => go('sources')} />}
        {step === 'sources' && <Sources heading={heading} onBack={() => back(here.obFrom === 'welcome' ? 'welcome' : 'tmdb')} onNext={() => go('done')} />}
        {step === 'done' && <Done heading={heading} onSources={() => go('sources')} onFinish={onFinish} />}
      </main>
    </div>
  )
}

type HeadingRef = { heading: RefObject<HTMLHeadingElement | null> }

function LangSelect() {
  const { t, lang, setLang } = useI18n()
  return (
    <span className="select">
      <select aria-label={t('settings.language')} value={lang} onChange={(e) => setLang(e.target.value as typeof lang)}>
        {LANGUAGES.map((l) => (
          <option key={l.id} value={l.id} lang={l.locale}>
            {l.name}
          </option>
        ))}
      </select>
      <Icon name="down" size={14} />
    </span>
  )
}

function BackButton({ onClick }: { onClick: () => void }) {
  const { t } = useI18n()
  return (
    <button type="button" className="btn btn-glass" onClick={onClick}>
      <Icon name="left" size={16} />
      {t('ob.back')}
    </button>
  )
}

function Welcome({ heading, onPc, onNext }: HeadingRef & { onPc: () => void; onNext: () => void }) {
  const { t } = useI18n()
  const onDevice = useOnDevice()
  return (
    <>
      <h1 className="ob-title" ref={heading} tabIndex={-1}>
        {t('ob.welcomeTitle')}
      </h1>
      <p className="ob-lead">{t('setup.lead')}</p>
      <ol className="ob-plan">
        <li>
          <span className="ob-plan-ico" aria-hidden="true">
            <Icon name="film" size={22} />
          </span>
          <b>{t('setup.plan1')}</b>
          <span>{t('setup.plan1Text')}</span>
        </li>
        <li>
          <span className="ob-plan-ico" aria-hidden="true">
            <Icon name="layers" size={22} />
          </span>
          <b>{t('setup.plan2')}</b>
          <span>{t('setup.plan2Text')}</span>
        </li>
      </ol>
      {onDevice && <p className="ob-lead">{t('setup.pcText')}</p>}
      <div className="ob-foot">
        {onDevice ? (
          <span className="ob-start">
            <button type="button" className="btn btn-primary" onClick={onPc}>
              <Icon name="app" size={18} />
              {t('ob.wayPc')}
            </button>
            <button type="button" className="btn btn-glass" onClick={onNext}>
              {t('setup.alone')}
            </button>
          </span>
        ) : (
          <>
            <button type="button" className="btn btn-primary" onClick={onNext}>
              {t('ob.start')}
              <Icon name="right" size={16} />
            </button>
            <button type="button" className="link-btn" onClick={onPc}>
              {t('setup.otherPc')}
            </button>
          </>
        )}
      </div>
    </>
  )
}

/** The key from TMDB. Once it is accepted the next step opens by itself. */
function Tmdb({ heading, has, onBack, onNext }: HeadingRef & { has: boolean; onBack: () => void; onNext: () => void }) {
  const { t } = useI18n()
  return (
    <>
      <h1 className="ob-title" ref={heading} tabIndex={-1}>
        {t('setup.keyTitle')}
      </h1>
      <p className="ob-lead">{t('ob.tmdbText')}</p>
      {has && (
        <p className="token-status is-ok">
          <Icon name="check" size={16} stroke={2.4} />
          {t('ob.tokenStored')}
        </p>
      )}
      {!has && <TmdbGuide onSaved={onNext} />}
      <div className="ob-foot">
        <BackButton onClick={onBack} />
        {has && (
          <button type="button" className="btn btn-primary" onClick={onNext}>
            {t('ob.next')}
            <Icon name="right" size={16} />
          </button>
        )}
      </div>
    </>
  )
}

/** Takes the TMDB key, the lists and the extensions over from Flimmer on the PC; goes on once both are connected. */
function WithPc({ heading, onBack, onNext }: HeadingRef & { onBack: () => void; onNext: () => void }) {
  const { t } = useI18n()
  const qc = useQueryClient()
  const sync = useSyncStatus()
  const s = sync.data
  const ready = !!s?.connected && !!s.tmdb
  const [retrying, setRetrying] = useState(false)
  const done = (next: SyncStatus) => {
    qc.setQueryData(SYNC_KEY, next)
    if (next.connected && next.tmdb) void qc.invalidateQueries({ queryKey: ['setup'] })
  }
  const retry = async () => {
    setRetrying(true)
    try {
      done(await syncApi.now())
    } catch {
      // the hint stays; the next try may work
    } finally {
      setRetrying(false)
    }
  }
  return (
    <>
      <h1 className="ob-title" ref={heading} tabIndex={-1}>
        {t('ob.wayPc')}
      </h1>
      <p className="ob-lead">{t('setup.pcText')}</p>
      {!s ? null : !s.connected ? (
        <div className="ob-pc">
          <Pairing revoked={!!s.revoked} hub={s.hub_name} setup onConnected={done} />
        </div>
      ) : ready ? (
        <p className="token-status is-ok" role="status">
          <Icon name="check" size={16} stroke={2.4} />
          {t('ob.pcDone', { pc: s.hub_name ?? t('sync.pcUnnamed') })}
        </p>
      ) : (
        <div className="ob-saved">
          <p className="field-error" role="alert">
            {t('ob.pcNoToken')}
          </p>
          <button type="button" className="btn btn-glass btn-s" disabled={retrying} onClick={() => void retry()}>
            {retrying ? t('sync.connecting') : t('ob.pcRetry')}
          </button>
        </div>
      )}
      <div className="ob-foot">
        <BackButton onClick={onBack} />
        {ready && (
          <button type="button" className="btn btn-primary" onClick={onNext}>
            {t('ob.next')}
            <Icon name="right" size={16} />
          </button>
        )}
      </div>
    </>
  )
}

/** Flimmer comes empty: the user brings a marketplace link and picks from what it offers. */
function Sources({ heading, onBack, onNext }: HeadingRef & { onBack: () => void; onNext: () => void }) {
  const { t } = useI18n()
  const links = useExtLinks()
  const installed = useInstalled()
  const hasLinks = (links.data?.length ?? 0) > 0
  const market = useMarketplace(hasLinks)
  const n = installed.data?.length ?? 0
  return (
    <>
      <h1 className="ob-title" ref={heading} tabIndex={-1}>
        {t(hasLinks ? 'setup.pick' : 'setup.sourcesTitle')}
      </h1>
      <p className="ob-lead">{t(hasLinks ? 'setup.pickText' : 'setup.sourcesText')}</p>
      <LinkManager bare links={links.data} loading={links.isPending} failed={links.isError} sources={market.isPlaceholderData ? undefined : market.data?.sources} />
      {hasLinks && (
        <div className="ob-market">
          <MarketTab
            offers={market.data?.extensions}
            loading={market.isPending}
            old={market.isPlaceholderData}
            error={market.isPlaceholderData ? null : market.error}
            lastCheck={null}
          />
        </div>
      )}
      <div className="ob-foot">
        <BackButton onClick={onBack} />
        <button type="button" className={`btn ${n ? 'btn-primary' : 'btn-glass'}`} onClick={onNext}>
          {n ? t('ob.next') : t('ob.skip')}
          <Icon name="right" size={16} />
        </button>
      </div>
      <p className="field-hint" role="status">
        {n ? t('setup.sourcesCount', { n }) : t('setup.sourcesLater')}
      </p>
    </>
  )
}

function Done({ heading, onSources, onFinish }: HeadingRef & { onSources: () => void; onFinish: () => void }) {
  const { t } = useI18n()
  const installed = useInstalled()
  const [busy, setBusy] = useState(false)
  const n = installed.data?.length ?? 0
  // a connected device gets the sources from the PC, maybe a moment later
  const paired = !!useSyncStatus().data?.connected
  const good = n > 0 || paired
  return (
    <>
      <h1 className="ob-title" ref={heading} tabIndex={-1}>
        {t(good ? 'ob.doneTitle' : 'setup.homeTitle')}
      </h1>
      <p className="ob-lead">{t(good ? 'setup.doneText' : 'setup.doneEmpty')}</p>
      <ul className="ob-plan">
        <li>
          <span className="ob-plan-ico is-ok" aria-hidden="true">
            <Icon name="check" size={22} stroke={2.4} />
          </span>
          <b>{t('ob.navTmdb')}</b>
          <span>{t('setup.doneKey')}</span>
        </li>
        <li>
          <span className={`ob-plan-ico${good ? ' is-ok' : ''}`} aria-hidden="true">
            <Icon name={good ? 'check' : 'layers'} size={22} stroke={good ? 2.4 : undefined} />
          </span>
          <b>{t('setup.navSources')}</b>
          <span>{n ? t('setup.sourcesCount', { n }) : t(paired ? 'ext.syncNote' : 'setup.homeText')}</span>
        </li>
      </ul>
      <div className="ob-foot">
        <button
          type="button"
          className={`btn ${good ? 'btn-primary' : 'btn-glass'}`}
          disabled={busy}
          onClick={() => {
            setBusy(true)
            setupApi
              .done()
              .then(onFinish)
              .catch(() => setBusy(false))
          }}
        >
          {t('ob.finish')}
          <Icon name="right" size={16} />
        </button>
        {!good && (
          <button type="button" className="btn btn-primary" onClick={onSources}>
            <Icon name="plus" size={16} />
            {t('setup.addNow')}
          </button>
        )}
      </div>
    </>
  )
}
