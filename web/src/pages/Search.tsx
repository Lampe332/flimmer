import { useEffect, useRef, useState } from 'react'
import { useSearchParams } from 'react-router'
import Icon from '../components/Icon'
import { NoHits, SearchIdle, SearchResults, useRecent, useSearchHits } from '../components/SearchParts'
import { useI18n } from '../i18n'
import { bindAmbient } from '../lib/ambient'
import { useIsPhone } from '../lib/platform'
import { useTitle } from '../lib/title'
import MobileSearch from './MobileSearch'
import '../search.css'

export default function Search() {
  return useIsPhone() ? <MobileSearch /> : <DesktopSearch />
}

/** Search on desktop and tablet: no stage picture, one large field at the top, ranked hits right under it. */
function DesktopSearch() {
  const { t } = useI18n()
  const [params, setParams] = useSearchParams()
  const urlQ = params.get('q') ?? ''
  const q = urlQ.trim()
  const [value, setValue] = useState(urlQ)
  const input = useRef<HTMLInputElement>(null)
  const recent = useRecent()
  useTitle(q ? t('search.tab', { q }) : t('nav.search'))

  useEffect(() => {
    input.current?.focus()
  }, []) // only when the page opens

  // the header field writes the URL too: follow it while this field is not the one being typed in
  useEffect(() => {
    if (document.activeElement !== input.current) setValue(urlQ)
  }, [urlQ])

  // live: the URL follows the field 250 ms after the last key (replace, so Back leaves the search)
  useEffect(() => {
    const next = value.trim()
    if (next === q) return
    const timer = window.setTimeout(() => {
      const p = new URLSearchParams(params)
      if (next) p.set('q', next)
      else p.delete('q')
      setParams(p, { replace: true })
    }, 250)
    return () => window.clearTimeout(timer)
  }, [value, q, params, setParams])

  const hits = useSearchHits(q)
  const pick = (term: string) => {
    setValue(term)
    setParams({ q: term }, { replace: true })
    recent.remember(term)
  }
  const clear = () => {
    setValue('')
    setParams({}, { replace: true })
    input.current?.focus()
  }

  return (
    <div className="home browse pg srch">
      <div className="home-ambient" aria-hidden="true" ref={bindAmbient}>
        <i />
        <i />
      </div>
      <header className="srch-head">
        <h1 className={q ? 'srch-title is-kicker' : 'srch-title'}>{q ? t('nav.search') : t('search.emptyTitle')}</h1>
        <form
          className="srch-field"
          role="search"
          onSubmit={(e) => {
            e.preventDefault()
            pick(value.trim())
          }}
        >
          <Icon name="search" size={24} />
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
          {value ? (
            <button type="button" className="icon-btn" onClick={clear} aria-label={t('m.clear')}>
              <Icon name="close" size={18} />
            </button>
          ) : (
            <kbd className="srch-kbd" aria-hidden="true">
              /
            </kbd>
          )}
        </form>
      </header>
      {/* a click on a result keeps the term among the recent searches */}
      <div onClickCapture={(e) => q && (e.target as HTMLElement).closest('a') && recent.remember(q)}>
        {!q ? (
          <SearchIdle onPick={pick} recent={recent} />
        ) : hits.none ? (
          <NoHits q={q} onClear={clear} minor={hits.minor} />
        ) : (
          <SearchResults hits={hits} q={q} onPick={pick} />
        )}
      </div>
    </div>
  )
}
