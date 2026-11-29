import { useEffect, useRef, useState } from 'react'
import { useNavigate, useSearchParams } from 'react-router'
import Icon from '../components/Icon'
import { NoHits, SearchIdle, SearchResults, useRecent, useSearchHits } from '../components/SearchParts'
import { useI18n } from '../i18n'
import { useTitle } from '../lib/title'
import '../search.css'

/**
 * Search on a phone: a full-screen page with its own large field (the header hides), the last searches while the
 * field is empty, and live results as you type.
 */
export default function MobileSearch() {
  const { t } = useI18n()
  const navigate = useNavigate()
  const [params, setParams] = useSearchParams()
  const urlQ = params.get('q') ?? ''
  const [value, setValue] = useState(urlQ)
  const recent = useRecent()
  const input = useRef<HTMLInputElement>(null)
  const q = urlQ.trim()
  useTitle(q ? t('search.tab', { q }) : t('nav.search'))

  useEffect(() => {
    if (!urlQ) input.current?.focus()
  }, []) // only when the page opens

  // live: the URL follows the field 250 ms after the last key (replace, so Back leaves the search)
  useEffect(() => {
    const next = value.trim()
    if (next === q) return
    const timer = window.setTimeout(() => setParams(next ? { q: next } : {}, { replace: true }), 250)
    return () => window.clearTimeout(timer)
  }, [value, q, setParams])

  const pick = (term: string) => {
    setValue(term)
    setParams({ q: term }, { replace: true })
    recent.remember(term)
    input.current?.blur()
  }
  const clear = () => {
    setValue('')
    setParams({}, { replace: true })
    input.current?.focus()
  }
  const hits = useSearchHits(q)

  return (
    <div className="msearch home browse pg srch">
      <form
        className="msearch-bar"
        role="search"
        onSubmit={(e) => {
          e.preventDefault()
          pick(value)
        }}
      >
        <button
          type="button"
          className="msearch-icon"
          onClick={() => (window.history.length > 1 ? navigate(-1) : navigate('/'))}
          aria-label={t('m.back')}
        >
          <Icon name="arrowLeft" size={22} />
        </button>
        <input
          ref={input}
          data-search-field
          type="search"
          className="msearch-input"
          value={value}
          onChange={(e) => setValue(e.target.value)}
          placeholder={t('search.placeholder')}
          aria-label={t('search.placeholder')}
          autoComplete="off"
          autoCorrect="off"
          spellCheck={false}
          maxLength={100}
          enterKeyHint="search"
        />
        {value && (
          <button type="button" className="msearch-icon" onClick={clear} aria-label={t('m.clear')}>
            <Icon name="close" size={20} />
          </button>
        )}
      </form>

      {!q ? (
        <>
          {recent.list.length > 0 && (
            <section className="msearch-recent" aria-labelledby="msearch-recent-h">
              <div className="msearch-recent-head">
                <h2 id="msearch-recent-h">{t('m.recent')}</h2>
                <button type="button" className="link-btn" onClick={recent.clear}>
                  {t('m.clearAll')}
                </button>
              </div>
              <ul>
                {recent.list.map((term) => (
                  <li key={term} className="msearch-recent-row">
                    <button type="button" className="msearch-recent-term" onClick={() => pick(term)}>
                      <Icon name="clock" size={18} />
                      <span>{term}</span>
                    </button>
                    <button type="button" className="msearch-icon" onClick={() => recent.forget(term)} aria-label={t('m.forget', { q: term })}>
                      <Icon name="close" size={16} />
                    </button>
                  </li>
                ))}
              </ul>
            </section>
          )}
          <SearchIdle onPick={pick} />
        </>
      ) : hits.none ? (
        <NoHits q={q} onClear={clear} minor={hits.minor} />
      ) : (
        // A tap on a result keeps the term in the recent list.
        <div className="msearch-results" onClickCapture={(e) => (e.target as HTMLElement).closest('a') && recent.remember(q)}>
          <SearchResults hits={hits} q={q} onPick={pick} />
        </div>
      )}
    </div>
  )
}
