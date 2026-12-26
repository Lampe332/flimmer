import { useEffect, useMemo, useRef, useState } from 'react'
import { useI18n } from '../i18n'
import { applyFilter, byEpisode, episodeRows, type Filter, type Row } from '../lib/localFilter'
import { Toggle } from './Controls'
import Icon from './Icon'

const TEXT = {
  de: {
    sub: 'Tags einschließen oder blockieren', reset: 'Zurücksetzen', broad: 'Breite Suche',
    all: 'Eine Reihe muss alle eingeschlossenen Tags haben.', any: 'Ein eingeschlossener Tag genügt.',
    find: 'Tags suchen', none: 'Kein Tag mit diesem Namen.', include: 'Dabei', block: 'Blockieren',
    in: (n: number) => `${n} dabei`, out: (n: number) => `${n} blockiert`,
    apply: (n: number) => (n ? `${n} Titel zeigen` : 'Kein Treffer'),
  },
  en: {
    sub: 'Include or block tags', reset: 'Reset', broad: 'Broad matches',
    all: 'A series must have all included tags.', any: 'One of the included tags is enough.',
    find: 'Find tags', none: 'No tag with this name.', include: 'Include', block: 'Block',
    in: (n: number) => `${n} included`, out: (n: number) => `${n} blocked`,
    apply: (n: number) => (n ? `Show ${n} title${n === 1 ? '' : 's'}` : 'No matches'),
  },
}
type Draft = Pick<Filter, 'tags' | 'block' | 'any'>
const EMPTY: Draft = { tags: [], block: [], any: false }

/** Every tag of the library with two answers: only with it, or never with it. Nothing changes behind it until you apply. */
export default function LocalTagDialog({ rows, filter, onApply, onClose }: { rows: Row[]; filter: Filter; onApply: (draft: Draft) => void; onClose: () => void }) {
  const { t, lang } = useI18n()
  const text = TEXT[lang === 'de' ? 'de' : 'en']
  const ref = useRef<HTMLDialogElement>(null)
  const [draft, setDraft] = useState<Draft>({ tags: filter.tags, block: filter.block, any: filter.any })
  const [find, setFind] = useState('')
  // closing the window itself hands the focus back to the button that opened it
  const close = () => ref.current?.close()
  useEffect(() => {
    const dialog = ref.current
    dialog?.showModal()
    return () => dialog?.close()
  }, [])

  const all = useMemo(() => {
    // a blocked tag stays in the list even when no series has it any more, else it could not be taken back
    const n = new Map<string, number>([...filter.tags, ...filter.block].map((tag) => [tag, 0]))
    for (const row of byEpisode(rows) ? episodeRows(rows) : rows) for (const tag of row.tags) n.set(tag, (n.get(tag) ?? 0) + 1)
    return [...n].sort(([a], [b]) => a.localeCompare(b, undefined, { sensitivity: 'base' }))
  }, [rows, filter])
  const shown = all.filter(([tag]) => tag.toLowerCase().includes(find.trim().toLowerCase()))
  const result = useMemo(() => applyFilter(rows, { ...filter, ...draft }), [rows, filter, draft])
  const hits = result.hits.length
  const episodeLabel = lang === 'de'
    ? hits + (hits === 1 ? ' Folge zeigen' : ' Folgen zeigen')
    : 'Show ' + hits + (hits === 1 ? ' episode' : ' episodes')
  const answer = (tag: string, to: 'tags' | 'block') =>
    setDraft((d) => {
      const rest = { ...d, tags: d.tags.filter((x) => x !== tag), block: d.block.filter((x) => x !== tag) }
      return d[to].includes(tag) ? rest : { ...rest, [to]: [...rest[to], tag] }
    })

  return (
    <dialog
      ref={ref}
      className="modal lt"
      aria-labelledby="lt-title"
      onClose={onClose}
      onClick={(e) => {
        if (e.target === e.currentTarget) close()
      }}
    >
      <div className="lt-box">
        <header className="lt-head">
          <div>
            <h2 id="lt-title">Tags</h2>
            <p>{text.sub}</p>
          </div>
          <button type="button" className="btn btn-glass btn-s" disabled={!draft.tags.length && !draft.block.length && !draft.any} onClick={() => setDraft(EMPTY)}>
            <Icon name="refresh" size={15} />
            {text.reset}
          </button>
          <button type="button" className="icon-btn" aria-label={t('lan.pairClose')} onClick={close}>
            <Icon name="close" size={18} />
          </button>
        </header>

        <div className="lt-body">
          <Toggle label={text.broad} hint={draft.any ? text.any : byEpisode(rows)
            ? (lang === 'de' ? 'Eine Folge muss alle gewählten Tags haben.' : 'An episode must have all selected tags.')
            : text.all} checked={draft.any} onChange={(any) => setDraft((d) => ({ ...d, any }))} />
          <div className="lt-tools">
            <div className="lf-search">
              <Icon name="search" size={18} />
              <input
                type="search"
                value={find}
                placeholder={text.find}
                aria-label={text.find}
                autoComplete="off"
                spellCheck={false}
                onChange={(e) => setFind(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key !== 'Escape' || !find) return
                  e.preventDefault()
                  e.stopPropagation()
                  setFind('')
                }}
              />
            </div>
            <p className="lt-sum" aria-live="polite">
              <span className="is-in">{text.in(draft.tags.length)}</span>
              <span className="is-out">{text.out(draft.block.length)}</span>
            </p>
          </div>
          <ul className="lt-list">
            {shown.map(([tag, n]) => {
              const inside = draft.tags.includes(tag)
              const out = draft.block.includes(tag)
              return (
                <li key={tag} className={inside ? 'is-in' : out ? 'is-out' : undefined}>
                  <div className="lt-name">
                    <b>{tag}</b>
                    <span>{byEpisode(rows) ? t('hstat.epCount', { n }) : t('hstat.titleCount', { n })}</span>
                  </div>
                  <div className="lt-pair" role="group" aria-label={tag}>
                    <button type="button" aria-pressed={inside} onClick={() => answer(tag, 'tags')}>{text.include}</button>
                    <button type="button" aria-pressed={out} onClick={() => answer(tag, 'block')}>{text.block}</button>
                  </div>
                </li>
              )
            })}
          </ul>
          {!shown.length && <p className="lt-none">{text.none}</p>}
        </div>

        <footer className="lt-foot">
          <button type="button" className="btn btn-glass" onClick={close}>{t('common.cancel')}</button>
          <button type="button" className="btn btn-primary" onClick={() => {
            onApply(draft)
            close()
          }}>{result.episodes && hits ? episodeLabel : text.apply(hits)}</button>
        </footer>
      </div>
    </dialog>
  )
}
