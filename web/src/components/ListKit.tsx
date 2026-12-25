import { useQuery, useQueryClient } from '@tanstack/react-query'
import { startTransition, useEffect, useId, useLayoutEffect, useRef, useState, type CSSProperties, type FormEvent, type KeyboardEvent, type ReactNode } from 'react'
import { Link, useLocation, useNavigationType } from 'react-router'
import { useI18n } from '../i18n'
import { playStartPath, titlePath, type Item, type MediaType } from '../lib/api'
import { extra, type ListInfo } from '../lib/extra'
import { typeLabel } from '../lib/format'
import { useFinePointer } from '../lib/platform'
import Icon from './Icon'

/** Shared pieces of the lists, calendar, statistics and downloads pages. */

export const itemKey = (i: Pick<Item, 'type' | 'id'>) => `${i.type}-${i.id}`

/** The frame of lists, calendar and statistics: the heading, with a way back where no tab of the bar leads here. */
export function LibraryPage({ title, back, children }: { title?: string; back?: { to: string; label: string }; children: ReactNode }) {
  return (
    <div className="home pg ml">
      {title && (
        <div className="ml-head is-page">
          {back && (
            <Link to={back.to} className="ml-icon" aria-label={back.label} title={back.label}>
              <Icon name="arrowLeft" size={20} />
            </Link>
          )}
          <h1 className="ml-h1">{title}</h1>
        </div>
      )}
      {children}
    </div>
  )
}

/** Three dots, for the rare things. */
export function DotsIcon({ size = 20 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
      <circle cx="5" cy="12" r="1.9" />
      <circle cx="12" cy="12" r="1.9" />
      <circle cx="19" cy="12" r="1.9" />
    </svg>
  )
}

export function ShuffleIcon({ size = 18 }: { size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M3 7h3.5c2 0 3.2 1 4.3 2.6l2.9 4.8c1.1 1.6 2.3 2.6 4.3 2.6h3M3 17h3.5c1.5 0 2.6-.6 3.5-1.6M14 8.6c.9-1 2-1.6 4-1.6h3" />
      <path d="m18 4 3 3-3 3M18 14l3 3-3 3" />
    </svg>
  )
}

export type Kind = 'all' | MediaType

/** Last scroll position per history entry of a page with a growing list. */
const scrolls = new Map<string, number>()

/**
 * How many cards of a long list to render: the first `first` at once, the rest in small steps, one per painted frame
 * and as interruptible updates, so hundreds of cards never block the page in one long task. A new `reset` (filter,
 * sort) starts from the top again. Back/forward renders, before the first paint, only as many cards as the saved scroll
 * position needs (rendering all of them cost 0.6 s at 4x CPU even when the page was left at the top).
 */
export function useGrowing(total: number, reset: string, first = 24, step = 12): number {
  const { key } = useLocation()
  const pop = useNavigationType() === 'POP'
  const [s, setS] = useState(() => ({ reset, n: first }))
  let n = s.n
  if (s.reset !== reset) {
    n = first
    setS({ reset, n })
  }
  const shown = Math.min(n, total)

  useLayoutEffect(() => {
    const onScroll = () => scrolls.set(key, window.scrollY)
    window.addEventListener('scroll', onScroll, { passive: true })
    return () => window.removeEventListener('scroll', onScroll)
  }, [key])

  // back/forward: grow synchronously until the page is tall enough for the scroll restore (App), then grow as usual
  const target = useRef(pop ? (scrolls.get(key) ?? 0) : 0)
  useLayoutEffect(() => {
    const y = target.current
    if (!y || shown >= total) return
    if (document.documentElement.scrollHeight >= y + window.innerHeight * 2) {
      target.current = 0
      return
    }
    setS((p) => ({ ...p, n: p.n + step * 4 }))
  }, [shown, total, step])

  useEffect(() => {
    if (n >= total) return
    let id = 0
    // after the next paint: each step is its own short task, the frames in between stay free for scrolling and input
    const frame = requestAnimationFrame(() => {
      id = window.setTimeout(() => startTransition(() => setS((p) => ({ ...p, n: p.n + step }))), 0)
    })
    return () => {
      cancelAnimationFrame(frame)
      window.clearTimeout(id)
    }
  }, [n, total, step])
  return shown
}

export function countKinds(types: MediaType[]): Record<Kind, number> {
  const c: Record<Kind, number> = { all: types.length, movie: 0, tv: 0 }
  for (const k of types) c[k]++
  return c
}

/** A filter that points at an empty category (the last of its kind was just removed) falls back to "all". */
export function liveKind(kind: Kind, counts: Record<Kind, number>): Kind {
  return kind !== 'all' && counts[kind] === 0 ? 'all' : kind
}

type SegOption<T extends string> = { id: T; label: string; count?: number; disabled?: boolean }

/** One choice out of a few, side by side. */
export function Seg<T extends string>({
  value,
  options,
  label,
  onChange,
}: {
  value: T
  options: SegOption<T>[]
  label: string
  onChange: (id: T) => void
}) {
  return (
    <div className="ml-seg" role="group" aria-label={label}>
      {options.map((o) => (
        <button
          key={o.id}
          type="button"
          className="ml-seg-btn"
          aria-pressed={value === o.id}
          disabled={o.disabled}
          onClick={() => onChange(o.id)}
        >
          {o.label}
          {o.count !== undefined && <span className="ml-seg-n">{o.count}</span>}
        </button>
      ))}
    </div>
  )
}

/** All / Movies / TV shows with counts. */
export function KindFilter({ value, counts, onChange }: { value: Kind; counts: Record<Kind, number>; onChange: (k: Kind) => void }) {
  const { t } = useI18n()
  return (
    <Seg
      value={value}
      label={t('list.filter')}
      onChange={onChange}
      options={[
        { id: 'all', label: t('search.all'), count: counts.all },
        { id: 'movie', label: t('nav.movies'), count: counts.movie, disabled: counts.movie === 0 },
        { id: 'tv', label: t('nav.tv'), count: counts.tv, disabled: counts.tv === 0 },
      ]}
    />
  )
}

export function SelectBox<T extends string>({
  value,
  options,
  label,
  onChange,
}: {
  value: T
  options: { id: T; label: string }[]
  label: string
  onChange: (id: T) => void
}) {
  return (
    <span className="ml-select">
      <select value={value} aria-label={label} title={label} onChange={(e) => onChange(e.target.value as T)}>
        {options.map((o) => (
          <option key={o.id} value={o.id}>
            {o.label}
          </option>
        ))}
      </select>
      <Icon name="down" size={15} />
    </span>
  )
}

export function SearchField({
  value,
  onChange,
  placeholder,
  children,
}: {
  value: string
  onChange: (v: string) => void
  placeholder: string
  children?: ReactNode
}) {
  const { t } = useI18n()
  return (
    <div className="ml-search">
      <Icon name="search" size={17} />
      <input
        type="search"
        value={value}
        placeholder={placeholder}
        aria-label={placeholder}
        autoComplete="off"
        spellCheck={false}
        onChange={(e) => onChange(e.target.value)}
        onKeyDown={(e) => {
          if (e.key !== 'Escape' || !value) return
          e.preventDefault()
          onChange('')
        }}
      />
      {value && (
        <button type="button" className="ml-search-x" aria-label={t('liste.searchClear')} onClick={() => onChange('')}>
          <Icon name="close" size={15} />
        </button>
      )}
      {children}
    </div>
  )
}

export type MenuEntry = { label: string; icon?: ReactNode; danger?: boolean; run: () => void }

/** The three-dot button with its small menu. Arrow keys move, Escape and a click elsewhere close it. */
export function MoreMenu({ entries, label, className = '' }: { entries: MenuEntry[]; label?: string; className?: string }) {
  const { t } = useI18n()
  const [open, setOpen] = useState(false)
  const box = useRef<HTMLDivElement>(null)
  const id = useId()

  useEffect(() => {
    if (!open) return
    box.current?.querySelector<HTMLElement>('[role=menuitem]')?.focus()
    const away = (e: PointerEvent) => {
      if (!box.current?.contains(e.target as Node)) setOpen(false)
    }
    document.addEventListener('pointerdown', away)
    return () => document.removeEventListener('pointerdown', away)
  }, [open])

  const close = () => {
    setOpen(false)
    box.current?.querySelector('button')?.focus()
  }
  const onKey = (e: KeyboardEvent) => {
    if (!open) return
    if (e.key === 'Escape') {
      e.preventDefault()
      e.stopPropagation()
      close()
      return
    }
    if (e.key === 'Tab') setOpen(false)
    if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return
    e.preventDefault()
    const all = [...(box.current?.querySelectorAll<HTMLElement>('[role=menuitem]') ?? [])]
    const at = all.indexOf(document.activeElement as HTMLElement)
    all[(at + (e.key === 'ArrowDown' ? 1 : -1) + all.length) % all.length]?.focus()
  }

  return (
    <div className={`ml-more ${className}${open ? ' is-open' : ''}`} ref={box} onKeyDown={onKey}>
      <button
        type="button"
        className="ml-icon"
        aria-label={label ?? t('liste.more')}
        title={label ? undefined : t('liste.more')}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? id : undefined}
        onClick={() => setOpen(!open)}
      >
        <DotsIcon />
      </button>
      {open && (
        <div className="ml-menu" role="menu" id={id}>
          {entries.map((x) => (
            <button
              key={x.label}
              type="button"
              role="menuitem"
              tabIndex={-1}
              className={x.danger ? 'is-danger' : undefined}
              onClick={() => {
                close()
                x.run()
              }}
            >
              {x.icon}
              {x.label}
            </button>
          ))}
        </div>
      )}
    </div>
  )
}

/** A native dialog that opens with its component. A click next to it closes it. */
export function Dialog({ label, onClose, className = '', children }: { label: string; onClose: () => void; className?: string; children: ReactNode }) {
  const ref = useRef<HTMLDialogElement>(null)
  useEffect(() => {
    const d = ref.current
    if (d && !d.open) d.showModal()
    return () => d?.close()
  }, [])
  return (
    <dialog
      ref={ref}
      className={`ml-dialog ${className}`}
      aria-label={label}
      onCancel={(e) => {
        e.preventDefault()
        onClose()
      }}
      onClick={(e) => {
        if (e.target === ref.current) onClose()
      }}
    >
      <div className="ml-dialog-in">{children}</div>
    </dialog>
  )
}

/** Question before something is gone for good. */
export function ConfirmDialog({
  title,
  text,
  yes,
  onYes,
  onClose,
}: {
  title: string
  text: string
  yes: string
  onYes: () => void
  onClose: () => void
}) {
  const { t } = useI18n()
  return (
    <Dialog label={title} onClose={onClose}>
      <h2 className="ml-dialog-title">{title}</h2>
      <p className="ml-dialog-text">{text}</p>
      <div className="ml-dialog-acts">
        <button type="button" className="btn btn-glass" onClick={onClose} autoFocus>
          {t('common.cancel')}
        </button>
        <button
          type="button"
          className="btn btn-danger"
          onClick={() => {
            onClose()
            onYes()
          }}
        >
          {yes}
        </button>
      </div>
    </Dialog>
  )
}

/** The viewer's own lists. A server without them answers with an error: everything about lists stays away then. */
export function useLists() {
  return useQuery({ queryKey: ['lists'], queryFn: () => extra.lists(), staleTime: 30_000, retry: false })
}

/** Name field that makes a new list where it stands. */
export function NewList({ onDone, onCancel }: { onDone: (l: ListInfo) => void; onCancel?: () => void }) {
  const { t } = useI18n()
  const qc = useQueryClient()
  const [name, setName] = useState('')
  const [state, setState] = useState<'idle' | 'busy' | 'failed'>('idle')
  const send = async (e: FormEvent) => {
    e.preventDefault()
    const n = name.trim()
    if (!n || state === 'busy') return
    setState('busy')
    try {
      const made = await extra.listCreate(n)
      setName('')
      setState('idle')
      void qc.invalidateQueries({ queryKey: ['lists'] })
      onDone(made)
    } catch {
      setState('failed')
    }
  }
  return (
    <form className="ml-newlist" onSubmit={(e) => void send(e)}>
      <input
        className="ml-input"
        value={name}
        maxLength={60}
        autoFocus={!!onCancel}
        placeholder={t('liste.listName')}
        aria-label={t('liste.listName')}
        onChange={(e) => setName(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Escape' && onCancel) {
            e.preventDefault()
            e.stopPropagation()
            onCancel()
          }
        }}
      />
      <button type="submit" className="btn btn-primary btn-s" disabled={!name.trim() || state === 'busy'}>
        {t('liste.create')}
      </button>
      {state === 'failed' && (
        <p className="ml-error" role="alert">
          {t('liste.failed')}
        </p>
      )}
    </form>
  )
}

/** Puts one title into lists or takes it out again; a new list can be made right here. */
export function ListPicker({ item, onClose }: { item: Item; onClose: () => void }) {
  const { t } = useI18n()
  const qc = useQueryClient()
  const key = ['lists', item.type, item.id]
  const { data, isPending, error } = useQuery({ queryKey: key, queryFn: () => extra.lists({ type: item.type, id: item.id }), retry: false })
  const [failed, setFailed] = useState(false)

  const flip = async (l: ListInfo) => {
    setFailed(false)
    const set = (has: boolean) =>
      qc.setQueryData<ListInfo[]>(key, (old) => old?.map((x) => (x.id === l.id ? { ...x, has, count: Math.max(0, x.count + (has ? 1 : -1)) } : x)))
    set(!l.has)
    try {
      await (l.has ? extra.listRemove(l.id, item.type, item.id) : extra.listAdd(l.id, item))
    } catch {
      set(!!l.has)
      setFailed(true)
    }
    void qc.invalidateQueries({ queryKey: ['lists'] })
    void qc.invalidateQueries({ queryKey: ['list', l.id] })
  }

  return (
    <Dialog label={t('liste.intoList')} onClose={onClose}>
      <h2 className="ml-dialog-title">{t('liste.intoList')}</h2>
      <p className="ml-dialog-text">{item.title}</p>
      {error ? (
        <p className="ml-error" role="alert">
          {t('liste.failed')}
        </p>
      ) : isPending ? (
        <div className="ml-pick-wait" aria-hidden="true" />
      ) : (
        <div className="ml-picks">
          {data.map((l) => (
            <button key={l.id} type="button" role="checkbox" aria-checked={!!l.has} className="ml-pick" onClick={() => void flip(l)}>
              <span className="ml-tick">{l.has && <Icon name="check" size={16} />}</span>
              <span className="ml-pick-name">{l.name}</span>
              <span className="ml-pick-n">{t('liste.titles', { n: l.count })}</span>
            </button>
          ))}
        </div>
      )}
      {failed && (
        <p className="ml-error" role="alert">
          {t('liste.failed')}
        </p>
      )}
      <NewList onDone={(l) => void flip({ ...l, has: false })} />
      <div className="ml-dialog-acts">
        <button type="button" className="btn btn-glass" onClick={onClose}>
          {t('liste.done')}
        </button>
      </div>
    </Dialog>
  )
}

/**
 * A cover of a saved title. With a mouse its actions come up over the picture; a finger gets one button with a menu.
 * `part` is the watched share, `fresh` the number of new episodes.
 */
export function TitleCard({
  item,
  part,
  fresh,
  removeLabel,
  onRemove,
  onList,
}: {
  item: Item
  part?: number
  fresh?: number
  removeLabel: string
  onRemove: () => void
  onList?: () => void
}) {
  const { t } = useI18n()
  const fine = useFinePointer()
  return (
    <article className="card ml-card">
      <Link to={titlePath(item)} className="card-link">
        <div className="card-poster">
          {item.poster ? (
            <img src={item.poster} alt="" loading="lazy" decoding="async" />
          ) : (
            <div className="card-noposter" aria-hidden="true">
              <Icon name="film" size={28} />
            </div>
          )}
          {!!fresh && <span className="ml-fresh">{t('liste.fresh', { n: fresh })}</span>}
          {!!part && (
            <div className="card-progress">
              <span style={{ width: `${Math.round(part * 100)}%` }} />
            </div>
          )}
        </div>
        <h3 className="ml-card-title">{item.title}</h3>
        <p className="ml-card-meta">
          {item.year && <span>{item.year}</span>}
          <span>{typeLabel(item.type)}</span>
        </p>
      </Link>
      {fine ? (
        <div className="ml-acts">
          <Link to={playStartPath(item)} className="ml-act is-play" aria-label={`${t('common.play')}: ${item.title}`} title={t('common.play')}>
            <Icon name="play" size={18} />
          </Link>
          {onList && (
            <button type="button" className="ml-act" aria-label={`${t('liste.intoList')}: ${item.title}`} title={t('liste.intoList')} onClick={onList}>
              <Icon name="plus" size={18} />
            </button>
          )}
          <button type="button" className="ml-act" aria-label={`${removeLabel}: ${item.title}`} title={removeLabel} onClick={onRemove}>
            <Icon name="close" size={18} />
          </button>
        </div>
      ) : (
        <CardMenu item={item} removeLabel={removeLabel} onRemove={onRemove} onList={onList} />
      )}
    </article>
  )
}

function CardMenu({ item, removeLabel, onRemove, onList }: { item: Item; removeLabel: string; onRemove: () => void; onList?: () => void }) {
  const { t } = useI18n()
  const go = useRef<HTMLAnchorElement>(null)
  return (
    <>
      <Link ref={go} to={playStartPath(item)} hidden tabIndex={-1} aria-hidden="true" />
      <MoreMenu
        className="ml-card-more"
        label={`${t('liste.more')}: ${item.title}`}
        entries={[
          { label: t('common.play'), icon: <Icon name="play" size={18} />, run: () => go.current?.click() },
          ...(onList ? [{ label: t('liste.intoList'), icon: <Icon name="plus" size={18} />, run: onList }] : []),
          { label: removeLabel, icon: <Icon name="close" size={18} />, run: onRemove },
        ]}
      />
    </>
  )
}

/** Placeholder covers in the page's own grid. */
export function GridSkeleton({ count = 14 }: { count?: number }) {
  return (
    <div className="ml-grid" aria-hidden="true">
      {Array.from({ length: count }, (_, i) => (
        <div key={i} className="card ml-card card-skel">
          <div className="card-poster skel" />
        </div>
      ))}
    </div>
  )
}

type EmptyProps = {
  title: string
  text: string
  /** two or three covers fanned out on the right */
  art: string[]
  children?: ReactNode
}

/** Empty page: one sentence what belongs here, the way there, and a fan of covers from what is trending. */
export function ListEmpty({ title, text, art, children }: EmptyProps) {
  return (
    <section className="ml-empty">
      <div className="ml-empty-text">
        <h2 className="ml-empty-title">{title}</h2>
        <p className="ml-empty-sub">{text}</p>
        {children && <div className="ml-empty-acts">{children}</div>}
      </div>
      {art.length > 0 && <Fan art={art} />}
    </section>
  )
}

export function Fan({ art, small }: { art: string[]; small?: boolean }) {
  return (
    <div className={`ml-fan${small ? ' is-small' : ''}`} data-n={Math.min(art.length, small ? 4 : 3)} aria-hidden="true">
      {art.slice(0, small ? 4 : 3).map((src, i) => (
        <img key={src} src={src} style={{ '--i': i } as CSSProperties} alt="" loading="lazy" decoding="async" />
      ))}
    </div>
  )
}
