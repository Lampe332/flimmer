import { labelMatcher } from '../lib/hubSearch'
import { useEffect, useMemo, useRef, useState } from 'react'
import { useI18n } from '../i18n'
import { IS_ANDROID_APP, pushBack } from '../lib/platform'
import { tagKey, type HentaiFilters } from '../lib/hentaiApi'
import { Toggle } from './Controls'
import Icon from './Icon'

type Draft = { tags: string[]; block: string[]; any: boolean }
type Props = {
  filters?: HentaiFilters
  current: Draft
  onApply: (draft: Draft) => void
  onClose: () => void
  onRetry: () => void
  error: boolean
}

export default function HentaiTagDialog({ filters, current, onApply, onClose, onRetry, error }: Props) {
  const { lang, t } = useI18n()
  const de = lang === 'de'
  const dialog = useRef<HTMLDialogElement>(null)
  const [draft, setDraft] = useState(current)
  const [find, setFind] = useState('')
  const [category, setCategory] = useState('')
  const [mode, setMode] = useState<'all' | 'adult' | 'selected'>('all')
  const limit = draft.any ? 4 : 12
  const tooManyForAny = !draft.any && draft.tags.length > 4
  const entries = useMemo(() => {
    const all = new Map((filters?.tags ?? []).map(tag => [tagKey(tag.name), tag]))
    // A previous local exclusion must remain removable even without a matching AniList tag.
    for (const name of current.tags.concat(current.block)) {
      if (!all.has(tagKey(name))) all.set(tagKey(name), { name, isAdult: false, category: null })
    }
    return [...all.values()].sort((a, b) => a.name.localeCompare(b.name))
  }, [filters, current])
  const closeRef = useRef(onClose)
  closeRef.current = onClose
  useEffect(() => {
    const d = dialog.current!
    d.showModal()
    const release = IS_ANDROID_APP ? pushBack(() => closeRef.current()) : undefined
    return () => {
      release?.()
      d.close()
    }
  }, [])
  const active = new Set(draft.tags.map(tagKey))
  const blocked = new Set(draft.block.map(tagKey))
  const categories = [...new Set(entries.flatMap(tag =>
    tag.category && (mode !== 'adult' || tag.isAdult) ? [tag.category] : []))].sort((a, b) => a.localeCompare(b))
  const needle = find.toLowerCase().trim()
  const match = labelMatcher(needle)
  const matches = entries.filter(tag => {
    const key = tagKey(tag.name)
    if (mode === 'adult' && !tag.isAdult) return false
    if (mode === 'selected' && !active.has(key) && !blocked.has(key)) return false
    if (category && tag.category !== category) return false
    const text = (tag.name + ' ' + (tag.category || '')).toLowerCase()
    return !needle || match(text) || key === tagKey(needle)
  })
  function choose(name: string, field: 'tags' | 'block') {
    const key = tagKey(name)
    const keep = (value: string) => tagKey(value) !== key
    const next = { ...draft, tags: draft.tags.filter(keep), block: draft.block.filter(keep) }
    if (!draft[field].some(value => tagKey(value) === key)) next[field].push(name)
    setDraft(next)
  }
  return (
    <dialog ref={dialog} className="modal lt hs-dialog" aria-labelledby="hs-tags-title" onClose={e => { if (!e.currentTarget.open) onClose() }}
      onClick={e => { if (e.currentTarget === e.target) onClose() }}>
      <div className="lt-box">
        <header className="lt-head">
          <div>
            <h2 id="hs-tags-title">AniList · Tags</h2>
            <p>{de ? 'Tags gelten für ganze Titel. Blockierte Tags bleiben gespeichert.' : 'Tags apply to titles. Blocked tags are saved.'}</p>
          </div>
          <button type="button" className="btn btn-glass btn-s" onClick={() => {
            setFind('')
            setCategory('')
            setDraft({ tags: [], block: [], any: false })
          }}>
            <Icon name="refresh" size={15} />{de ? 'Zurücksetzen' : 'Reset'}
          </button>
          <button type="button" className="icon-btn" aria-label={t('lan.pairClose')} onClick={onClose}><Icon name="close" size={18} /></button>
        </header>
        <div className="lt-body">
          <Toggle label={de ? 'Mindestens ein Tag' : 'Match any tag'} checked={draft.any} disabled={tooManyForAny}
            hint={tooManyForAny ? de ? 'Für diese Option höchstens vier Tags wählen.' : 'Select up to four tags to enable this option.'
              : draft.any ? de ? 'Ein passender Tag genügt. Wähle bis zu vier.' : 'One matching tag is enough. Select up to four.'
              : de ? 'Ein Titel muss alle gewählten Tags enthalten.' : 'Match every selected tag on the same title.'}
            onChange={any => setDraft({ ...draft, any })} />
          <div className="lt-tools">
            <div className="lf-search">
              <Icon name="search" size={19} />
              <input type="search" autoFocus={!IS_ANDROID_APP} value={find} onChange={e => setFind(e.target.value)}
                onKeyDown={e => { if (e.key === 'Escape' && find) { e.preventDefault(); setFind('') } }}
                aria-label={de ? 'Tags suchen' : 'Search tags'}
                placeholder={de ? 'Tag oder Kategorie suchen' : 'Find a tag or category'}
                autoComplete="off" spellCheck={false} />
            </div>
            {mode !== 'selected' && categories.length > 1 && <div className={'lf-pick hs-category' + (category ? ' is-on' : '')}>
              <select value={category} aria-label={de ? 'Kategorie' : 'Category'} onChange={e => setCategory(e.currentTarget.value)}>
                <option value="">{de ? 'Alle Kategorien' : 'All categories'}</option>
                {categories.map(name => <option key={name} value={name}>{name}</option>)}
              </select>
              <Icon name="down" size={14} />
            </div>}
            <p className="lt-sum" aria-live="polite">
              <span>{matches.length} Tags</span>
              <span className="is-in">{active.size}/{limit} {de ? 'dabei' : 'included'}</span>
              <span className="is-out">{blocked.size} {de ? 'blockiert' : 'blocked'}</span>
            </p>
          </div>
          <div className="hs-tag-tabs bw-chips" role="group" aria-label={de ? 'Tag-Ansicht' : 'Tag view'}>
            {(['all','adult','selected'] as const).map(key => <button key={key} type="button" className="bw-chip" aria-pressed={mode === key}
              onClick={() => {
                if (key === 'selected') setFind('')
                setCategory('')
                setMode(key)
              }}>
              {key === 'all' ? de ? 'Alle Tags' : 'All tags' : key === 'adult' ? '18+' : de ? 'Auswahl' : 'Selected'}
              {key === 'selected' && draft.tags.length + draft.block.length > 0 && ' · ' + (draft.tags.length + draft.block.length)}
            </button>)}
          </div>
          {error ? <p role="alert">{de ? 'AniList-Tags konnten nicht geladen werden.' : 'Could not load AniList tags.'}
            <button type="button" className="lf-reset" onClick={onRetry}>{de ? 'Erneut versuchen' : 'Retry'}</button></p>
            : !filters ? <p role="status">{de ? 'Tags werden geladen …' : 'Loading tags…'}</p>
            : !matches.length && <p className="lt-none">{mode === 'selected' && !needle
              ? de ? 'Noch keine Tags ausgewählt.' : 'No tags selected yet.'
              : de ? 'Keine passenden Tags.' : 'No matching tags.'}</p>}
          <ul className="lt-list">
            {matches.map(({ name, category }) => {
              const key = tagKey(name)
              const inside = active.has(key)
              const out = blocked.has(key)
              return <li key={key} className={inside ? 'is-in' : out ? 'is-out' : undefined}>
                <div className="lt-name"><b>{name}</b><span>{category || 'Tag'}</span></div>
                <div className="lt-pair" role="group" aria-label={name}>
                  <button type="button" aria-pressed={inside} disabled={!inside && active.size >= limit}
                    onClick={() => choose(name, 'tags')}>{de ? 'Dabei' : 'Include'}</button>
                  <button type="button" aria-pressed={out}
                    onClick={() => choose(name, 'block')}>{de ? 'Blockieren' : 'Block'}</button>
                </div>
              </li>
            })}
          </ul>
        </div>
        <footer className="lt-foot">
          {draft.tags.length > limit && <span role="alert">{de ? 'Maximal vier Tags bei breiter Suche.' : 'Broad search accepts up to four tags.'}</span>}
          <button type="button" className="btn btn-glass" onClick={onClose}>{t('common.cancel')}</button>
          <button type="button" disabled={draft.tags.length > limit} className="btn btn-primary" onClick={() => { onApply(draft); onClose() }}>
            {de ? 'Übernehmen' : 'Apply'}
          </button>
        </footer>
      </div>
    </dialog>
  )
}

