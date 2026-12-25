import { useEffect, useRef, useState } from 'react'
import { useSearchParams } from 'react-router'
import Icon from '../components/Icon'
import PersonPanel from '../components/PersonPanel'
import { NoHits, SearchIdle, SearchResults, useRecent, useSearchHits } from '../components/SearchParts'
import { useI18n } from '../i18n'
import { bindAmbient } from '../lib/ambient'
import { useCoarse, useIsPhone } from '../lib/platform'
import { PressArea } from '../phone/home-press'
import { useTitle } from '../lib/title'
import MobileSearch from './MobileSearch'
import '../search.css'

export default function Search() {
  const phone = useIsPhone()
  const touch = useCoarse()
  if (phone) return <MobileSearch />
  if (!touch) return <DesktopSearch />
  return (
    <PressArea className="press-area">
      <DesktopSearch />
    </PressArea>
  )
}

/**
 * Search on desktop and tablet: a small title, the ranked hits right under it. On the PC the field in the head is the
 * search field (components/SearchParts HeaderSearch); a touch screen has no field up there, so the page brings one.
 */
function DesktopSearch() {
  const { t } = useI18n()
  const [params, setParams] = useSearchParams()
  const q = (params.get('q') ?? '').trim()
  const touch = useCoarse()
  const recent = useRecent()
  useTitle(q ? t('search.tab', { q }) : t('nav.search'))

  useEffect(() => {
    if (!q) focusField()
  }, []) // only when the page opens

  const hits = useSearchHits(q)
  const pick = (term: string) => {
    setParams({ q: term }, { replace: true })
    recent.remember(term)
  }
  const clear = () => {
    setParams({}, { replace: true })
    focusField()
  }

  return (
    <div className="home browse pg srch">
      <div className="home-ambient" aria-hidden="true" ref={bindAmbient}>
        <i />
        <i />
      </div>
      <header className="srch-head">
        {touch && <PageField q={q} onPick={pick} onClear={clear} />}
        <h1 className={touch ? 'sr-only' : 'srch-title'}>{q ? t('shell.resultsFor', { q }) : t('search.emptyTitle')}</h1>
      </header>
      {/* a click on a result keeps the term among the recent searches */}
      <div onClickCapture={(e) => q && (e.target as HTMLElement).closest('a') && recent.remember(q)}>
        {!q ? (
          <SearchIdle onPick={pick} recent={recent} />
        ) : hits.none ? (
          <NoHits q={q} onClear={clear} minor={hits.minor} />
        ) : (
          <SearchResults hits={hits} q={q} onPick={pick} onPerson={() => recent.remember(q)} />
        )}
      </div>
      <PersonPanel />
    </div>
  )
}

const focusField = () => document.querySelector<HTMLInputElement>('[data-search-field]')?.focus({ preventScroll: true })

/** The field of the page on touch screens. The URL follows it 250 ms after the last key. */
function PageField({ q, onPick, onClear }: { q: string; onPick: (term: string) => void; onClear: () => void }) {
  const { t } = useI18n()
  const [params, setParams] = useSearchParams()
  const [value, setValue] = useState(q)
  const input = useRef<HTMLInputElement>(null)

  // a chip or a corrected word sets the URL: follow it while this field is not the one being typed in
  useEffect(() => {
    if (document.activeElement !== input.current) setValue(q)
  }, [q])

  // live, with replace, so Back leaves the search
  useEffect(() => {
    const next = value.trim()
    if (next === q || document.activeElement !== input.current) return
    const timer = window.setTimeout(() => {
      const p = new URLSearchParams(params)
      if (next) p.set('q', next)
      else p.delete('q')
      setParams(p, { replace: true })
    }, 250)
    return () => window.clearTimeout(timer)
  }, [value, q, params, setParams])

  return (
    <form
      className="srch-field"
      role="search"
      onSubmit={(e) => {
        e.preventDefault()
        if (value.trim()) onPick(value.trim())
        input.current?.blur()
      }}
    >
      <Icon name="search" size={22} />
      <input
        ref={input}
        data-search-field
        type="search"
        value={value}
        onChange={(e) => setValue(e.target.value)}
        placeholder={t('search.placeholder')}
        aria-label={t('search.placeholder')}
        autoComplete="off"
        spellCheck={false}
        maxLength={100}
        enterKeyHint="search"
      />
      {value && (
        <button
          type="button"
          className="header-icon"
          aria-label={t('m.clear')}
          onClick={() => {
            setValue('')
            onClear()
          }}
        >
          <Icon name="close" size={20} />
        </button>
      )}
    </form>
  )
}
