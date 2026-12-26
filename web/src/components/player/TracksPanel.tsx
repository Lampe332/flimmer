import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react'
import type { T } from '../../i18n'
import { langCode, trackLabel } from '../../lib/format'
import Icon from '../Icon'
import type { SubMenu } from './PlayerSettings'

type Item = { id: number; title: string; hint?: string }
export type LangGroup = { key: string; name: string; own: boolean; items: Item[]; best: number }
type Track = { id: number; lang: string | null }

/** From this many languages on the long list gets a search field. */
const SEARCH_FROM = 12

/**
 * One group per language, the viewer's own languages first (in the order given), the rest by name.
 * `describe` tells the versions of one language apart; `rank` 0 is the plain version a click on the language takes.
 */
export function groupByLanguage<X extends Track>(
  tracks: X[],
  own: string[],
  describe: (x: X, i: number) => { title: string; hint?: string; rank: number },
  unknown: (x: X, i: number) => { key: string; name: string },
): LangGroup[] {
  const map = new Map<string, LangGroup & { rank: number }>()
  tracks.forEach((x, i) => {
    const base = x.lang?.split(/[-_]/)[0] ?? null
    const code = langCode(base)?.toLowerCase()
    const id = code ? { key: code, name: trackLabel({ lang: base }, 0, '') } : unknown(x, i)
    const { rank, ...item } = describe(x, i)
    let g = map.get(id.key)
    if (!g) {
      g = { ...id, own: own.includes(id.key), items: [], best: x.id, rank }
      map.set(id.key, g)
    }
    if (rank < g.rank) {
      g.best = x.id
      g.rank = rank
    }
    const same = g.items.filter((o) => o.title.replace(/ \d+$/, '') === item.title && o.hint === item.hint).length
    g.items.push({ id: x.id, ...item, title: same ? `${item.title} ${same + 1}` : item.title })
  })
  const place = (g: LangGroup) => (g.own ? own.indexOf(g.key) : g.key === '?' ? 99 : 50)
  return [...map.values()].sort((a, b) => place(a) - place(b) || a.name.localeCompare(b.name))
}

type Choice = { value: number; groups: LangGroup[]; onPick: (id: number) => void }

/** One column: a row per language, its other versions behind a small toggle, foreign languages folded away. */
function Column({ t, title, choice, off, empty, foldFrom }: { t: T; title: string; choice: Choice; off?: string; empty: string; foldFrom: number }) {
  const { value, groups, onPick } = choice
  const has = (g: LangGroup) => g.items.some((x) => x.id === value)
  const main = groups.filter((g) => g.own || has(g))
  const rest = groups.filter((g) => !main.includes(g))
  const folds = rest.length >= foldFrom && main.length > 0
  const [more, setMore] = useState(false)
  const [opened, setOpened] = useState<string | null>(null)
  const [query, setQuery] = useState('')
  const q = query.trim().toLowerCase()
  const found = q ? rest.filter((g) => g.name.toLowerCase().includes(q) || g.key.startsWith(q)) : rest

  const row = (g: LangGroup) => {
    const cur = g.items.find((x) => x.id === value)
    const only = g.items.length === 1 ? g.items[0] : undefined
    const shown = cur ?? only
    const open = opened === g.key
    return (
      <div key={g.key} className="tp-lang">
        <div className="tp-line">
          <button type="button" role="radio" aria-checked={!!cur} className="tp-row" onClick={() => onPick(cur?.id ?? g.best)}>
            <span className="tp-check">{cur && <Icon name="check" size={18} />}</span>
            <span className="tp-text">
              <span className="tp-name">{g.name}</span>
              {shown && shown.title !== g.name && <span className="tp-note">{shown.title}</span>}
            </span>
          </button>
          {!only && (
            <button
              type="button"
              className="tp-more"
              aria-expanded={open}
              aria-label={t('player.versionsOf', { lang: g.name, n: g.items.length })}
              onClick={() => setOpened(open ? null : g.key)}
            >
              {t('player.versions', { n: g.items.length })}
              <Icon name="down" size={14} />
            </button>
          )}
        </div>
        {open && !only && (
          <div className="tp-versions" role="radiogroup" aria-label={g.name}>
            {g.items.map((x) => (
              <button key={x.id} type="button" role="radio" aria-checked={x.id === value} className="tp-row" onClick={() => onPick(x.id)}>
                <span className="tp-check">{x.id === value && <Icon name="check" size={16} />}</span>
                <span className="tp-text">
                  <span className="tp-name">{x.title}</span>
                  {x.hint && (
                    <span className="tp-note" title={x.hint}>
                      {x.hint}
                    </span>
                  )}
                </span>
              </button>
            ))}
          </div>
        )}
      </div>
    )
  }

  return (
    <section className="tp-col" aria-label={title}>
      <h3 className="tp-title">{title}</h3>
      {groups.length === 0 ? (
        <p className="tp-empty">{empty}</p>
      ) : (
        <div role="radiogroup" aria-label={title}>
          {off && (
            <button type="button" role="radio" aria-checked={value < 0} className="tp-row" onClick={() => onPick(-1)}>
              <span className="tp-check">{value < 0 && <Icon name="check" size={18} />}</span>
              <span className="tp-name">{off}</span>
            </button>
          )}
          {main.map(row)}
          {folds && (
            <button type="button" className="tp-fold" aria-expanded={more} onClick={() => setMore((o) => !o)}>
              <Icon name="down" size={16} />
              {t('player.moreLangs')}
              <span className="tp-count">{rest.length}</span>
            </button>
          )}
          {(more || !folds) && (
            <>
              {groups.length >= SEARCH_FROM && (
                <label className="tp-search">
                  <Icon name="search" size={16} />
                  <input
                    type="text"
                    value={query}
                    onChange={(e) => setQuery(e.target.value)}
                    placeholder={t('player.findLang')}
                    aria-label={t('player.findLang')}
                    spellCheck={false}
                    autoComplete="off"
                  />
                </label>
              )}
              {found.map(row)}
              {q && found.length === 0 && <p className="tp-empty">{t('player.noLang')}</p>}
            </>
          )}
        </div>
      )}
    </section>
  )
}

/** "Ton und Untertitel": the bar button and its panel, sound on the left, subtitles on the right, file actions below. */
export default function TracksPanel({
  t,
  open,
  onToggle,
  audio,
  subs,
  menu,
}: {
  t: T
  open: boolean
  onToggle: (open: boolean) => void
  audio: Choice
  subs: Choice
  menu: SubMenu
}) {
  const trigger = useRef<HTMLButtonElement>(null)
  const panel = useRef<HTMLDivElement>(null)
  const file = useRef<HTMLInputElement>(null)
  const wasOpen = useRef(false)
  useEffect(() => {
    if (open) {
      const cols = panel.current?.querySelectorAll('.tp-col')
      const at = cols?.[1]?.querySelector<HTMLElement>('[aria-checked="true"]') ?? panel.current?.querySelector<HTMLElement>('button')
      at?.focus({ preventScroll: true })
    } else if (wasOpen.current && (document.activeElement === document.body || !document.activeElement)) {
      trigger.current?.focus()
    }
    wasOpen.current = open
  }, [open])

  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    const at = document.activeElement as HTMLElement | null
    if (e.key === 'Escape') {
      e.stopPropagation()
      onToggle(false)
      trigger.current?.focus()
      return
    }
    const typing = at instanceof HTMLInputElement
    const side = e.key === 'ArrowLeft' || e.key === 'ArrowRight'
    if ((side || e.key === 'Home' || e.key === 'End') && typing) return
    if (!side && !['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(e.key)) return
    e.preventDefault()
    e.stopPropagation()
    const parts = [...(panel.current?.querySelectorAll<HTMLElement>('.tp-col, .tp-foot') ?? [])]
    const here = parts.findIndex((x) => x.contains(at))
    const list = (x: HTMLElement | undefined, sel: string) => [...(x?.querySelectorAll<HTMLElement>(sel) ?? [])]
    if (side) {
      // on a language with versions: right goes to its toggle first, then to the other column
      const line = at?.closest('.tp-line')
      const next = line?.querySelector<HTMLElement>(e.key === 'ArrowRight' ? '.tp-more' : '.tp-row')
      if (next && next !== at) return next.focus()
      const col = parts[e.key === 'ArrowRight' ? 1 : 0]
      if (col && !col.contains(at)) (col.querySelector<HTMLElement>('[aria-checked="true"]') ?? col.querySelector<HTMLElement>('button'))?.focus()
      return
    }
    const items = list(parts[here], '.tp-row, .tp-fold, input[type="text"], .tp-act:not(:disabled)')
    const cur = items.indexOf((at?.closest('.tp-line')?.querySelector('.tp-row') as HTMLElement | null) ?? (at as HTMLElement))
    const to = e.key === 'Home' ? 0 : e.key === 'End' ? items.length - 1 : cur + (e.key === 'ArrowDown' ? 1 : -1)
    // past the end of a column: on to the file actions and back
    if (to >= items.length && here < parts.length - 1) list(parts[parts.length - 1], '.tp-act:not(:disabled)')[0]?.focus()
    else if (to < 0 && here === parts.length - 1) list(parts[1], '.tp-row, .tp-fold').at(-1)?.focus()
    else items[Math.max(0, Math.min(items.length - 1, to))]?.focus()
  }

  const label = t('m.tracks')
  const status = menu.error ?? (menu.busy ? (menu.busyText ?? t('m.subLoading')) : null)
  // a new key per opening: folded lists and the search start fresh
  const opening = useRef(0)
  useMemo(() => {
    if (open) opening.current += 1
  }, [open])
  return (
    <div className="vp-menu">
      <button
        ref={trigger}
        type="button"
        className="vp-btn"
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-label={label}
        title={`${label} (C: ${t('vp.keySubs')})`}
        onClick={() => onToggle(!open)}
      >
        <Icon name="subtitles" size={24} />
      </button>
      {open && (
        <div key={opening.current} className="vp-pop tp" role="dialog" aria-label={label} ref={panel} onKeyDown={onKeyDown}>
          <Column t={t} title={t('scan.audio')} choice={audio} empty={t('player.oneAudio')} foldFrom={6} />
          <Column t={t} title={t('scan.subs')} choice={subs} off={t('vp.off')} empty={t('vp.noSubs')} foldFrom={1} />
          <div className="tp-foot">
            {menu.onNext && (
              <button type="button" className="tp-act" onClick={menu.onNext}>
                <Icon name="refresh" size={16} />
                {t('player.subNext')}
              </button>
            )}
            {menu.translate && (
              <button type="button" className="tp-act" onClick={menu.translate.go}>
                <Icon name="globe" size={16} />
                {t('m.subTranslate', { lang: menu.translate.lang })}
              </button>
            )}
            {menu.onSetup && (
              <button type="button" className="tp-act" onClick={menu.onSetup}>
                <Icon name="subtitles" size={16} />
                {t('sub.liveSetup')}
              </button>
            )}
            <button type="button" className="tp-act" onClick={() => file.current?.click()} title={t('m.subFileHint')}>
              <Icon name="folder" size={16} />
              {t('player.subFile')}
            </button>
            <input
              ref={file}
              type="file"
              accept=".srt,.vtt,.ass,.ssa"
              hidden
              onChange={(e) => {
                const picked = e.target.files?.[0]
                e.target.value = ''
                if (picked) menu.onFile(picked)
              }}
            />
            {status && (
              <p className={`tp-status${menu.error ? ' is-warn' : ''}`} role="status">
                {status}
              </p>
            )}
          </div>
        </div>
      )}
    </div>
  )
}
