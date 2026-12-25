import { useRef, useState, type FormEvent } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import Icon from '../components/Icon'
import Sheet from '../components/Sheet'
import { showAction } from '../components/Toasts'
import { useI18n } from '../i18n'
import type { Details } from '../lib/api'
import { useToggleDismiss } from '../lib/dismiss'
import { extra, type ListInfo } from '../lib/extra'
import { useToggleLike } from '../lib/likes'
import { useWatchToggle } from '../lib/watchlist'
import { ListRow } from './ui'

/** A closing sheet drops its history entry a moment later; whatever navigates or opens a dialog waits for that. */
export const afterSheet = (run: () => void) => void window.setTimeout(run, 260)

const Glyph = ({ d, solid }: { d: string; solid?: boolean }) => (
  <svg width={24} height={24} viewBox="0 0 24 24" fill={solid ? 'currentColor' : 'none'} stroke="currentColor" strokeWidth={1.9} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d={d} />
  </svg>
)
const HEART = 'M12 20.2s-7.4-4.5-9-9.3C2 7.6 4.1 4.3 7.5 4.3c2 0 3.5 1.1 4.5 2.7 1-1.6 2.5-2.7 4.5-2.7 3.4 0 5.5 3.3 4.5 6.6-1.6 4.8-9 9.3-9 9.3Z'
const SHARE = 'M12 15V4m0 0L8 8m4-4 4 4M6 12H5v8h14v-8h-1'
export const Dots = () => (
  <svg width={24} height={24} viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
    <circle cx="5.5" cy="12" r="1.8" />
    <circle cx="12" cy="12" r="1.8" />
    <circle cx="18.5" cy="12" r="1.8" />
  </svg>
)

type Props = {
  d: Details
  seen: boolean
  onSeen: () => void
  onTrailer: () => void
  onDownload: () => void
  /** What a download fetches: the film, or this season. */
  season?: number
}

/** Four equal actions below the play button; everything rarer is in the "Mehr" sheet. */
export default function Actions({ d, seen, onSeen, onTrailer, onDownload, season }: Props) {
  const { t } = useI18n()
  const save = useWatchToggle(d)
  const like = useToggleLike(d)
  const dismiss = useToggleDismiss(d)
  const [open, setOpen] = useState(false)
  const [view, setView] = useState<'more' | 'lists'>('more')
  const lists = useQuery({
    queryKey: ['lists', 'has', d.type, d.id],
    queryFn: () => extra.lists({ type: d.type, id: d.id }),
    enabled: open,
    retry: false,
  })
  const trailer = !!d.trailer_youtube_key
  const inLists = (lists.data ?? []).filter((l) => l.has).map((l) => l.name)
  const close = () => setOpen(false)
  const run = (fn: () => void) => () => {
    close()
    afterSheet(fn)
  }
  const share = async () => {
    try {
      await navigator.share({ title: d.title, url: `https://www.themoviedb.org/${d.type}/${d.id}` })
    } catch {
      // the user closed the share window
    }
  }

  return (
    <>
      <div className="pd-actions">
        <button type="button" className="pd-act" aria-pressed={save.saved} aria-label={t(save.saved ? 'save.removeLabel' : 'save.addLabel', { title: d.title })} onClick={() => save.toggle()}>
          <Icon name="bookmark" size={24} solid={save.saved} />
          <span>{t(save.saved ? 'save.saved' : 'save.save')}</span>
        </button>
        <button type="button" className="pd-act" aria-pressed={like.liked} aria-label={t(like.liked ? 'like.removeLabel' : 'like.addLabel', { title: d.title })} onClick={() => like.toggle()}>
          <Glyph d={HEART} solid={like.liked} />
          <span>{t(like.liked ? 'like.liked' : 'like.like')}</span>
        </button>
        {trailer ? (
          <button type="button" className="pd-act" onClick={onTrailer}>
            <Icon name="film" size={24} />
            <span>{t('detail.trailer')}</span>
          </button>
        ) : (
          <button type="button" className="pd-act" aria-pressed={seen} onClick={onSeen}>
            <Icon name="check" size={24} stroke={seen ? 3 : 1.9} />
            <span>{t('ep.seen')}</span>
          </button>
        )}
        <button
          type="button"
          className="pd-act"
          aria-haspopup="dialog"
          onClick={() => {
            setView('more')
            setOpen(true)
          }}
        >
          <Dots />
          <span>{t('htitel.more')}</span>
        </button>
      </div>

      <Sheet open={open} onClose={close} title={view === 'more' ? d.title : t('htitel.toList')} className="pd-sheet">
        {view === 'more' ? (
          <>
            {lists.data && <ListRow icon="layers" title={t('htitel.toList')} hint={inLists.length > 0 ? t('htitel.inLists', { names: inLists.join(', ') }) : undefined} popup onClick={() => setView('lists')} />}
            {trailer && <ListRow icon="check" title={t(seen ? 'mark.unwatched' : 'mark.watched')} onClick={run(onSeen)} />}
            <ListRow icon="download" title={d.type === 'tv' && season !== undefined ? t('dl.seasonLoad', { n: season }) : t('tor.download')} onClick={run(onDownload)} />
            <ListRow icon="eyeOff" title={t(dismiss.dismissed ? 'dismiss.undo' : 'dismiss.hide')} onClick={run(() => dismiss.toggle())} />
            {typeof navigator.share === 'function' && <ListRow media={<Glyph d={SHARE} />} title={t('htitel.share')} onClick={() => (close(), void share())} />}
          </>
        ) : (
          <Lists d={d} lists={lists.data ?? []} />
        )}
      </Sheet>
    </>
  )
}

/** The user's lists as checks: a tap adds or removes the title. A new list takes the title at once. */
function Lists({ d, lists }: { d: Details; lists: ListInfo[] }) {
  const { t } = useI18n()
  const qc = useQueryClient()
  const [name, setName] = useState('')
  const [adding, setAdding] = useState(false)
  const [busy, setBusy] = useState(false)
  const input = useRef<HTMLInputElement>(null)
  const work = async (fn: () => Promise<unknown>) => {
    if (busy) return
    setBusy(true)
    try {
      await fn()
      setAdding(false)
      setName('')
    } catch {
      showAction('htitel-list', t('htitel.listFail'), t('htitel.retry'), () => void work(fn))
    }
    await qc.invalidateQueries({ queryKey: ['lists'] })
    setBusy(false)
  }
  // only the item's own fields: the list stores what it gets
  const item = { id: d.id, type: d.type, title: d.title, year: d.year, poster: d.poster, backdrop: d.backdrop, rating: d.rating, overview: d.overview }
  const create = (e: FormEvent) => {
    e.preventDefault()
    const n = name.trim()
    if (!n) return input.current?.focus()
    void work(async () => {
      const made = await extra.listCreate(n)
      await extra.listAdd(made.id, item)
    })
  }
  return (
    <div aria-busy={busy}>
      {lists.length === 0 && !adding && <p className="pd-sheet-note">{t('htitel.noLists')}</p>}
      {lists.map((l) => (
        <button key={l.id} type="button" role="checkbox" aria-checked={!!l.has} className="p-row" onClick={() => void work(() => (l.has ? extra.listRemove(l.id, d.type, d.id) : extra.listAdd(l.id, item)))}>
          <span className={`pd-box${l.has ? ' is-on' : ''}`}>{l.has && <Icon name="check" size={16} stroke={3} />}</span>
          <span className="p-row-text">
            <span className="p-row-title">{l.name}</span>
          </span>
          <span className="pd-count">{l.count}</span>
        </button>
      ))}
      {adding ? (
        <form className="pd-newlist" onSubmit={create}>
          <input ref={input} autoFocus value={name} maxLength={60} placeholder={t('htitel.listName')} aria-label={t('htitel.listName')} enterKeyHint="done" onChange={(e) => setName(e.target.value)} />
          <button type="submit" className="p-btn" disabled={busy}>
            {t('htitel.create')}
          </button>
        </form>
      ) : (
        <ListRow icon="plus" title={t('htitel.newList')} onClick={() => setAdding(true)} />
      )}
    </div>
  )
}
