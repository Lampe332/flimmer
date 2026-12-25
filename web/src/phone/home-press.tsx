import { createContext, useCallback, useContext, useEffect, useRef, useState, type FormEvent, type MouseEvent, type PointerEvent, type ReactNode } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { useNavigate } from 'react-router'
import Icon from '../components/Icon'
import Sheet from '../components/Sheet'
import { useI18n } from '../i18n'
import { playPath, playStartPath, titlePath, type ContinueEntry, type Item } from '../lib/api'
import { useDismissActions } from '../lib/dismiss'
import { extra } from '../lib/extra'
import { typeLabel } from '../lib/format'
import { useToggleLike } from '../lib/likes'
import { useHideContinue, useMarkEpisode, useMarkTitle } from '../lib/progress'
import { useWatchToggle } from '../lib/watchlist'

/** the typeface sets a plain space next to the dot almost to nothing */
export const DOT = '\u2004·\u2004'

/** Titles drawn by the phone rows, so a held cover (any card that links to a title page) finds its title again. */
const drawn = new Map<string, Item>()
export function know(items: Item[]) {
  for (const i of items) drawn.set(`${i.type}/${i.id}`, i)
}

const HOLD_MS = 420
const SLOP = 10

/** Runs once the sheet's own history entry is gone: navigating earlier would be undone by that step back. */
export function afterSheet(run: () => void) {
  let done = false
  const go = () => {
    if (done) return
    done = true
    window.removeEventListener('popstate', go)
    window.clearTimeout(timer)
    window.setTimeout(run, 0)
  }
  const timer = window.setTimeout(go, 300)
  window.addEventListener('popstate', go)
}

type Target = { item: Item; entry?: ContinueEntry }
const Open = createContext<(t: Target) => void>(() => {})
/** Opens the sheet of a "continue watching" card from its own button, for hands that cannot hold. */
export const useOpenSheet = () => useContext(Open)

/**
 * Holding a cover opens its sheet. One set of listeners on the page instead of handlers per card: a press that moves
 * (a swipe or a scroll) is dropped, and the tap that follows a hold never reaches the link under the finger.
 */
export function PressArea({ entries, className, children }: { entries?: ContinueEntry[]; className: string; children: ReactNode }) {
  const [target, setTarget] = useState<Target | null>(null)
  const [open, setOpen] = useState(false)
  const press = useRef<{ x: number; y: number; timer: number } | null>(null)

  const show = useCallback((t: Target) => {
    setTarget(t)
    setOpen(true)
  }, [])

  const drop = useCallback(() => {
    if (press.current) window.clearTimeout(press.current.timer)
    press.current = null
  }, [])

  useEffect(() => {
    window.addEventListener('scroll', drop, { capture: true, passive: true })
    return () => {
      window.removeEventListener('scroll', drop, { capture: true })
      drop()
    }
  }, [drop])

  const find = (el: EventTarget): Target | null => {
    const a = (el as Element).closest?.('[data-entry], a[href^="/titel/"]')
    if (!a) return null
    const key = a.getAttribute('data-entry')
    if (key) {
      const entry = entries?.find((e) => `${e.item.type}/${e.item.id}` === key)
      return entry ? { item: entry.item, entry } : null
    }
    const m = /^\/titel\/((?:movie|tv)\/\d+)/.exec(a.getAttribute('href') ?? '')
    const item = m?.[1] ? drawn.get(m[1]) : undefined
    return item ? { item } : null
  }

  const fire = (t: Target) => {
    drop()
    navigator.vibrate?.(10)
    // the finger is still down: its release must not count as a tap on the cover or on the new sheet
    const swallow = (e: Event) => {
      e.preventDefault()
      e.stopPropagation()
    }
    const free = () => {
      document.removeEventListener('click', swallow, true)
      document.removeEventListener('pointerdown', free, true)
    }
    document.addEventListener('click', swallow, true)
    document.addEventListener('pointerdown', free, true)
    show(t)
  }

  const onPointerDown = (e: PointerEvent) => {
    drop()
    if (e.pointerType === 'mouse' || !e.isPrimary) return
    const t = find(e.target)
    if (t) press.current = { x: e.clientX, y: e.clientY, timer: window.setTimeout(() => fire(t), HOLD_MS) }
  }
  const onPointerMove = (e: PointerEvent) => {
    const p = press.current
    if (p && Math.hypot(e.clientX - p.x, e.clientY - p.y) > SLOP) drop()
  }
  const onContextMenu = (e: MouseEvent) => {
    const t = find(e.target)
    if (!t) return
    // Android's own link menu (and a mouse's right click) gives way to the sheet
    e.preventDefault()
    if (!open) fire(t)
  }

  return (
    <Open.Provider value={show}>
      <div
        className={className}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={drop}
        onPointerCancel={drop}
        onContextMenu={onContextMenu}
        onDragStart={(e) => e.preventDefault()}
      >
        {children}
      </div>
      {target &&
        (target.entry ? (
          <EntrySheet key={`e${target.item.type}${target.item.id}`} entry={target.entry} open={open} onClose={() => setOpen(false)} />
        ) : (
          <TitleSheet key={`${target.item.type}${target.item.id}`} item={target.item} open={open} onClose={() => setOpen(false)} />
        ))}
    </Open.Provider>
  )
}

type IconName = Parameters<typeof Icon>[0]['name']
function Act({ icon, label, onClick, on }: { icon: IconName; label: string; onClick: () => void; on?: boolean }) {
  return (
    <button type="button" className={`p-row pst-act${on ? ' is-on' : ''}`} onClick={onClick}>
      <Icon name={icon} size={22} />
      <span>{label}</span>
    </button>
  )
}

/** Like has no glyph in the shared icon set. */
function Heart({ on }: { on: boolean }) {
  return (
    <svg width="22" height="22" viewBox="0 0 24 24" fill={on ? 'currentColor' : 'none'} stroke="currentColor" strokeWidth="2" strokeLinejoin="round" aria-hidden="true">
      <path d="M12 20.5S3.5 15.6 3.5 9.4A4.7 4.7 0 0 1 12 6.7a4.7 4.7 0 0 1 8.5 2.7c0 6.2-8.5 11.1-8.5 11.1Z" />
    </svg>
  )
}

type SheetProps = { open: boolean; onClose: () => void }

function EntrySheet({ entry, open, onClose }: SheetProps & { entry: ContinueEntry }) {
  const { t } = useI18n()
  const go = useNavigate()
  const { item } = entry
  const hide = useHideContinue()
  const title = useMarkTitle(item.type, item.id)
  const episode = useMarkEpisode(item.id)
  const leave = (to: string) => {
    afterSheet(() => go(to))
    onClose()
  }
  const seen = () => {
    const meta = { item, episode_name: entry.episode_name, still: entry.still }
    if (item.type === 'tv' && entry.season !== null && entry.episode !== null)
      episode.mutate({ s: entry.season, e: entry.episode, watched: true, meta })
    else title.mutate({ watched: true, meta })
    onClose()
  }
  return (
    <Sheet open={open} onClose={onClose} title={item.title} className="pst-sheet">
      <Act icon="play" label={t('common.play')} onClick={() => leave(playPath(item.type, item.id, entry.season ?? 1, entry.episode ?? 1))} />
      <Act icon="info" label={t('common.details')} onClick={() => leave(titlePath(item))} />
      <Act icon="check" label={t('hstart.markSeen')} onClick={seen} />
      <Act
        icon="close"
        label={t('hstart.remove')}
        onClick={() => {
          hide.mutate({ type: item.type, id: item.id })
          onClose()
        }}
      />
    </Sheet>
  )
}

function TitleSheet({ item, open, onClose }: SheetProps & { item: Item }) {
  const { t } = useI18n()
  const go = useNavigate()
  const { saved, toggle: save } = useWatchToggle(item)
  const { liked, toggle: like } = useToggleLike(item)
  const { dismiss } = useDismissActions()
  const [lists, setLists] = useState(false)
  // a server without lists answers with an error: the entry stays away
  const known = useQuery({ queryKey: ['lists', 'has', item.type, item.id], queryFn: () => extra.lists(item), enabled: open, retry: false })
  useEffect(() => {
    if (open) setLists(false)
  }, [open])
  const leave = (to: string) => {
    afterSheet(() => go(to))
    onClose()
  }
  const then = (run: () => void) => () => {
    run()
    onClose()
  }
  const sub = [typeLabel(item.type), item.year].filter(Boolean).join(DOT)
  return (
    <Sheet open={open} onClose={onClose} title={lists ? t('hstart.lists') : item.title} className="pst-sheet">
      {lists ? (
        <ListPick item={item} known={known.data ?? []} />
      ) : (
        <>
          <p className="pst-sheet-sub">{sub}</p>
          <Act icon="play" label={t('common.play')} onClick={() => leave(playStartPath(item))} />
          <Act icon="info" label={t('common.details')} onClick={() => leave(titlePath(item))} />
          <Act icon="bookmark" label={saved ? t('hstart.unsave') : t('save.save')} on={saved} onClick={then(save)} />
          <button type="button" className={`p-row pst-act${liked ? ' is-on' : ''}`} onClick={then(like)}>
            <Heart on={liked} />
            <span>{liked ? t('hstart.unlike') : t('like.like')}</span>
          </button>
          {known.isSuccess && <Act icon="plus" label={t('hstart.toList')} onClick={() => setLists(true)} />}
          <Act icon="eyeOff" label={t('dismiss.hide')} onClick={then(() => dismiss(item))} />
        </>
      )}
    </Sheet>
  )
}

function ListPick({ item, known }: { item: Item; known: { id: number; name: string; has?: boolean }[] }) {
  const { t } = useI18n()
  const qc = useQueryClient()
  const [name, setName] = useState('')
  const [busy, setBusy] = useState(false)
  const [failed, setFailed] = useState(false)
  const run = async (work: () => Promise<unknown>) => {
    setBusy(true)
    setFailed(false)
    try {
      await work()
      await qc.invalidateQueries({ queryKey: ['lists'] })
      return true
    } catch {
      setFailed(true)
      return false
    } finally {
      setBusy(false)
    }
  }
  const create = async (e: FormEvent) => {
    e.preventDefault()
    const text = name.trim()
    if (!text || busy) return
    if (await run(async () => extra.listAdd((await extra.listCreate(text)).id, item))) setName('')
  }
  return (
    <>
      {known.length === 0 && <p className="pst-sheet-sub">{t('hstart.noLists')}</p>}
      {known.map((l) => (
        <button
          key={l.id}
          type="button"
          role="checkbox"
          aria-checked={!!l.has}
          disabled={busy}
          className={`p-row pst-act${l.has ? ' is-on' : ''}`}
          onClick={() => void run(() => (l.has ? extra.listRemove(l.id, item.type, item.id) : extra.listAdd(l.id, item)))}
        >
          <Icon name={l.has ? 'check' : 'plus'} size={22} />
          <span>{l.name}</span>
        </button>
      ))}
      <form className="pst-newlist" onSubmit={(e) => void create(e)}>
        <input value={name} onChange={(e) => setName(e.target.value)} placeholder={t('hstart.newList')} aria-label={t('hstart.newList')} maxLength={80} enterKeyHint="done" />
        <button type="submit" disabled={busy || !name.trim()}>
          {t('hstart.create')}
        </button>
      </form>
      {failed && (
        <p className="pst-sheet-sub" role="alert">
          {t('hstart.listFailed')}
        </p>
      )}
    </>
  )
}
