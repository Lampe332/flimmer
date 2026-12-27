import { useEffect, useRef, useState, type ReactNode, type RefObject } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { useLocation, useNavigate } from 'react-router'
import Icon from '../components/Icon'
import { Mark } from '../components/Logo'
import { OpenPage, TokenField } from '../components/SetupParts'
import { LinkManager, MarketTab } from '../components/ExtensionsSettings'
import { LANGUAGES, useI18n, type Key } from '../i18n'
import { useExtLinks, useInstalled, useMarketplace } from '../lib/extensions'
import { setupApi, type SetupState } from '../lib/setup'
import { useOnDevice } from '../lib/platform'
import { syncApi, SYNC_KEY, useSyncStatus, type SyncStatus } from '../lib/sync'
import { Pairing } from '../components/SyncSettings'

type Step = 'welcome' | 'tmdb' | 'sources' | 'done'
const STEPS: { id: Step; label: Key }[] = [
  { id: 'welcome', label: 'ob.navWelcome' },
  { id: 'tmdb', label: 'ob.navTmdb' },
  { id: 'sources', label: 'setup.navSources' },
  { id: 'done', label: 'ob.navDone' },
]

/** Number shown in a step's kicker, the same as its dot in the progress bar. */
const stepNo = (id: Step) => STEPS.findIndex((s) => s.id === id) + 1

/**
 * First-run setup, full screen: language, TMDB key (required), a marketplace link (can wait). Torrents, VPN and
 * folders have working defaults and stay in the settings. Shown until finished.
 */
export default function Onboarding({ state, onFinish }: { state: SetupState; onFinish: () => void }) {
  const { t } = useI18n()
  // The step lives in the history entry: browser Back goes one step back, a reload stays on the step.
  const navigate = useNavigate()
  const loc = useLocation()
  const here = (loc.state as { obStep?: Step; obFrom?: Step } | null) ?? {}
  const step: Step = STEPS.some((s) => s.id === here.obStep) ? here.obStep! : 'welcome'
  const at = STEPS.findIndex((s) => s.id === step)
  const heading = useRef<HTMLHeadingElement>(null)
  const to = { pathname: loc.pathname, search: loc.search }
  const go = (next: Step) => navigate(to, { state: { obStep: next, obFrom: step } })
  // the on-screen Back walks the same history entries as the browser's, as long as there is one
  const back = (prev: Step) => (here.obFrom === prev ? navigate(-1) : navigate(to, { replace: true, state: { obStep: prev } }))

  // Each step starts with its heading focused, so screen readers and keyboard users land at the top.
  useEffect(() => {
    heading.current?.focus()
  }, [step])

  return (
    <div className="ob">
      <div className="ob-glow" aria-hidden="true" />
      <header className="ob-top">
        <span className="ob-brand">
          <Mark size={26} />
          Flimmer
        </span>
        <ol className="ob-steps" aria-label={t('ob.progress', { n: at + 1, total: STEPS.length })}>
          {STEPS.map((s, i) => (
            <li key={s.id} className={i < at ? 'is-done' : i === at ? 'is-now' : ''} aria-current={i === at ? 'step' : undefined}>
              <span className="ob-step-dot" aria-hidden="true">
                {i < at ? <Icon name="check" size={12} stroke={2.6} /> : i + 1}
              </span>
              <span className="ob-step-label">{t(s.label)}</span>
            </li>
          ))}
        </ol>
      </header>

      <main className="ob-card" key={step}>
        {step === 'welcome' && <Welcome heading={heading} onNext={() => go('tmdb')} />}
        {step === 'tmdb' && <Tmdb heading={heading} has={state.tmdb === 'set'} onBack={() => back('welcome')} onNext={(paired) => go(paired ? 'done' : 'sources')} />}
        {step === 'sources' && <Sources heading={heading} onBack={() => back('tmdb')} onNext={() => go('done')} />}
        {step === 'done' && <Done heading={heading} onBack={() => back(here.obFrom === 'tmdb' ? 'tmdb' : 'sources')} onFinish={onFinish} />}
      </main>
    </div>
  )
}

type HeadingRef = { heading: RefObject<HTMLHeadingElement | null> }

function Nav({ onBack, next }: { onBack?: () => void; next: ReactNode }) {
  const { t } = useI18n()
  return (
    <div className="ob-nav">
      {onBack ? (
        <button type="button" className="btn btn-glass" onClick={onBack}>
          <Icon name="left" size={16} />
          {t('ob.back')}
        </button>
      ) : (
        <span />
      )}
      {next}
    </div>
  )
}

function Welcome({ heading, onNext }: HeadingRef & { onNext: () => void }) {
  const { t, lang, setLang } = useI18n()
  const onDevice = useOnDevice()
  return (
    <>
      <p className="ob-kicker">{t('ob.welcomeKicker')}</p>
      <h1 className="ob-title" ref={heading} tabIndex={-1}>
        {t('ob.welcomeTitle')}
      </h1>
      <p className="ob-lead">{t(onDevice ? 'ob.welcomeTextDevice' : 'ob.welcomeText')}</p>
      <p className="field-label" id="ob-lang">
        {t('settings.language')}
      </p>
      <div className="ob-langs" role="radiogroup" aria-labelledby="ob-lang">
        {LANGUAGES.map((l) => (
          <button
            key={l.id}
            type="button"
            role="radio"
            lang={l.locale}
            aria-checked={l.id === lang}
            className="ob-lang"
            onClick={() => setLang(l.id)}
          >
            {l.name}
            {l.id === lang && <Icon name="check" size={15} stroke={2.4} />}
          </button>
        ))}
      </div>
      <Nav
        next={
          <button type="button" className="btn btn-primary" onClick={onNext}>
            {t('ob.start')}
            <Icon name="right" size={16} />
          </button>
        }
      />
    </>
  )
}

/**
 * Step 2 has two ways to TMDB: an own key, or the one of Flimmer on the PC, taken over with the PIN pairing.
 * A paired device gets its extensions from the PC as well, so it skips the sources step.
 */
function Tmdb({ heading, has, onBack, onNext }: HeadingRef & { has: boolean; onBack: () => void; onNext: (paired: boolean) => void }) {
  const { t } = useI18n()
  const onDevice = useOnDevice()
  // On a phone or tablet the PC is the usual way; on a PC the own token.
  const [way, setWay] = useState<'pc' | 'token'>(onDevice && !has ? 'pc' : 'token')
  const [ok, setOk] = useState(has)
  const [replace, setReplace] = useState(false)
  // "replace" open and no new key saved yet: Next must not silently drop what was typed
  const [warn, setWarn] = useState(false)
  const [savedNew, setSavedNew] = useState(false)
  const pending = replace && !savedNew
  return (
    <>
      <p className="ob-kicker">{t('ob.tmdbKicker', { n: stepNo('tmdb') })}</p>
      <h1 className="ob-title" ref={heading} tabIndex={-1}>
        {t('ob.tmdbTitle')}
      </h1>
      <div className="ob-ways" role="radiogroup" aria-label={t('ob.wayLabel')}>
        {(['pc', 'token'] as const).map((w) => (
          <button key={w} type="button" role="radio" aria-checked={way === w} className="ob-lang" onClick={() => setWay(w)}>
            <span className="ob-way-name">
              <Icon name={w === 'pc' ? 'app' : 'globe'} size={17} />
              {t(w === 'pc' ? 'ob.wayPc' : 'ob.wayToken')}
            </span>
            {way === w && <Icon name="check" size={15} stroke={2.4} />}
          </button>
        ))}
      </div>
      {way === 'pc' ? (
        <PcWay onReady={() => setOk(true)} />
      ) : (
        <>
      <p className="ob-lead">{t('ob.tmdbText')}</p>
      <ol className="ob-howto">
        <li>
          <span>{t('ob.tmdbStep1')}</span>
          <OpenPage page="tmdb_signup" label={t('ob.tmdbSignup')} />
        </li>
        <li>
          <span>{t('ob.tmdbStep2')}</span>
          <OpenPage page="tmdb_api" label={t('ob.tmdbApiPage')} />
        </li>
        <li>
          <span>{t(onDevice ? 'ob.tmdbStep3Device' : 'ob.tmdbStep3')}</span>
        </li>
        <li>
          <span>{t('ob.tmdbStep4')}</span>
        </li>
      </ol>
      {has && !replace ? (
        <div className="ob-saved">
          <span className="token-status is-ok">
            <Icon name="check" size={16} stroke={2.4} />
            {t('ob.tokenStored')}
          </span>
          <button type="button" className="link-btn" onClick={() => setReplace(true)}>
            {t('ob.tokenReplace')}
          </button>
        </div>
      ) : (
        <TokenField
          autoFocus={!has}
          onSaved={() => {
            setOk(true)
            setSavedNew(true)
            setWarn(false)
            // the first key was accepted: nothing left to do on this step
            if (!has) onNext(false)
          }}
        />
      )}
        </>
      )}
      <Nav
        onBack={onBack}
        next={
          <button type="button" className="btn btn-primary" disabled={!ok} aria-describedby={ok ? (warn ? 'ob-token-unsaved' : undefined) : 'ob-next-why'} onClick={() => (pending ? setWarn(true) : onNext(way === 'pc'))}>
            {t('ob.next')}
            <Icon name="right" size={16} />
          </button>
        }
      />
      {warn && pending && (
        <p className="field-error ob-next-why" id="ob-token-unsaved" role="alert">
          {t('ob.tokenUnsaved')}{' '}
          <button
            type="button"
            className="link-btn"
            onClick={() => {
              setReplace(false)
              setWarn(false)
            }}
          >
            {t('ob.tokenKeep')}
          </button>
        </p>
      )}
      {!ok && (
        <p className="field-hint ob-next-why" id="ob-next-why">
          {t(way === 'pc' ? 'ob.nextNeedsPc' : 'ob.nextNeedsToken')}
        </p>
      )}
    </>
  )
}

/** "Connect to PC": the sync pairing; on success the device has the PC's TMDB token and Next opens. */
function PcWay({ onReady }: { onReady: () => void }) {
  const { t } = useI18n()
  const qc = useQueryClient()
  const sync = useSyncStatus()
  const s = sync.data
  const ready = !!s?.connected && !!s.tmdb
  const done = (next: SyncStatus) => {
    qc.setQueryData(SYNC_KEY, next)
    if (next.connected && next.tmdb) {
      onReady()
      void qc.invalidateQueries({ queryKey: ['setup'] })
    }
  }
  const [retrying, setRetrying] = useState(false)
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
  useEffect(() => {
    if (ready) onReady()
  }, [ready, onReady])

  return (
    <>
      <p className="ob-lead">{t('ob.pcText')}</p>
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
      <p className="ob-kicker">{t('ob.foldersKicker', { n: stepNo('sources') })}</p>
      <h1 className="ob-title" ref={heading} tabIndex={-1}>
        {t('setup.sourcesTitle')}
      </h1>
      <p className="ob-lead">{t('setup.sourcesText')}</p>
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
      <Nav
        onBack={onBack}
        next={
          <button type="button" className={`btn ${n ? 'btn-primary' : 'btn-glass'}`} onClick={onNext}>
            {n ? t('ob.next') : t('ob.skip')}
            <Icon name="right" size={16} />
          </button>
        }
      />
      <p className="field-hint ob-next-why" role="status">
        {n ? t('setup.sourcesCount', { n }) : t('setup.sourcesLater')}
      </p>
    </>
  )
}

function Done({ heading, onBack, onFinish }: HeadingRef & { onBack: () => void; onFinish: () => void }) {
  const { t } = useI18n()
  const [busy, setBusy] = useState(false)
  return (
    <>
      <span className="ob-done-mark" aria-hidden="true">
        <Icon name="check" size={30} stroke={2.4} />
      </span>
      <h1 className="ob-title" ref={heading} tabIndex={-1}>
        {t('ob.doneTitle')}
      </h1>
      <p className="ob-lead">{t('ob.doneText')}</p>
      <Nav
        onBack={onBack}
        next={
          <button
            type="button"
            className="btn btn-primary btn-lg"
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
        }
      />
    </>
  )
}
