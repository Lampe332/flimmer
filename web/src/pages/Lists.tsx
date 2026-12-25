import { useQuery, useQueryClient } from '@tanstack/react-query'
import { useEffect, useMemo, useState, type FormEvent } from 'react'
import { Link, useNavigate, useParams } from 'react-router'
import Icon from '../components/Icon'
import {
  ConfirmDialog,
  Fan,
  GridSkeleton,
  itemKey,
  LibraryPage,
  ListEmpty,
  ListPicker,
  MoreMenu,
  NewList,
  SearchField,
  ShuffleIcon,
  TitleCard,
  useGrowing,
  useLists,
} from '../components/ListKit'
import { useTrending } from '../components/ResultGrid'
import { ErrorState } from '../components/States'
import { showUndo } from '../components/Toasts'
import { useI18n } from '../i18n'
import { api, playStartPath, type Item } from '../lib/api'
import { extra, type ListFull } from '../lib/extra'
import { typeLabel } from '../lib/format'
import { ratio, useContinue, useNewEpisodes } from '../lib/progress'
import { cardTilt } from '../lib/tilt'
import { useTitle } from '../lib/title'

export default function Lists() {
  const { id } = useParams()
  const n = Number(id)
  return id && Number.isInteger(n) ? <OneList key={n} id={n} /> : <Overview />
}

/** All lists as fanned covers; the first tile makes a new one. */
function Overview() {
  const { t } = useI18n()
  const navigate = useNavigate()
  const { data, isPending, error, refetch } = useLists()
  const trending = useTrending()
  const [making, setMaking] = useState(false)
  useTitle(t('liste.tabLists'))

  let body
  if (error) body = <ErrorState error={error} onRetry={() => void refetch()} />
  else if (isPending) body = <div className="ml-lists is-loading" aria-hidden="true" />
  else if (data.length === 0)
    body = (
      <ListEmpty title={t('liste.listsEmptyTitle')} text={t('liste.listsEmptyText')} art={trending.flatMap((i) => i.poster ?? [])}>
        <NewList onDone={(l) => void navigate(`/listen/${l.id}`)} />
      </ListEmpty>
    )
  else
    body = (
      <ul className="ml-lists">
        <li>
          {making ? (
            <div className="ml-list is-new">
              <NewList onDone={(l) => void navigate(`/listen/${l.id}`)} onCancel={() => setMaking(false)} />
            </div>
          ) : (
            <button type="button" className="ml-list is-new" onClick={() => setMaking(true)}>
              <Icon name="plus" size={26} />
              {t('liste.newList')}
            </button>
          )}
        </li>
        {data.map((l) => (
          <li key={l.id}>
            <Link to={`/listen/${l.id}`} className="ml-list">
              {l.covers.length > 0 ? <Fan art={l.covers} small /> : <span className="ml-list-none">{t('liste.stillEmpty')}</span>}
              <span className="ml-list-name">{l.name}</span>
              <span className="ml-list-n">{t('liste.titles', { n: l.count })}</span>
            </Link>
          </li>
        ))}
      </ul>
    )
  return <LibraryPage title={t('liste.tabLists')} back={{ to: '/merkliste', label: t('liste.tabWatchlist') }}>{body}</LibraryPage>
}

function OneList({ id }: { id: number }) {
  const { t } = useI18n()
  const navigate = useNavigate()
  const qc = useQueryClient()
  const key = ['list', id]
  const { data, isPending, error, refetch } = useQuery({ queryKey: key, queryFn: () => extra.list(id), retry: false })
  const [naming, setNaming] = useState(false)
  const [asking, setAsking] = useState(false)
  const [failed, setFailed] = useState(false)
  const [picking, setPicking] = useState<Item | null>(null)
  const marks = useMarks()
  useTitle(data?.name ?? t('liste.tabLists'))
  const cards = useGrowing(data?.items.length ?? 0, String(id))

  if (error) {
    return (
      <LibraryPage title={t('liste.tabLists')} back={{ to: '/merkliste', label: t('liste.tabWatchlist') }}>
        <ErrorState error={error} onRetry={() => void refetch()} />
      </LibraryPage>
    )
  }
  if (isPending) {
    return (
      <LibraryPage title={t('liste.tabLists')} back={{ to: '/merkliste', label: t('liste.tabWatchlist') }}>
        <div className="ml-bar is-loading" />
        <GridSkeleton />
      </LibraryPage>
    )
  }

  /** Shows the change at once, sends it, and takes the server's state afterwards (also when it failed). */
  const change = async (next: (l: ListFull) => ListFull, send: () => Promise<void>) => {
    setFailed(false)
    await qc.cancelQueries({ queryKey: key })
    qc.setQueryData<ListFull>(key, (old) => old && next(old))
    try {
      await send()
    } catch {
      setFailed(true)
    }
    void qc.invalidateQueries({ queryKey: key })
    void qc.invalidateQueries({ queryKey: ['lists'] })
  }
  const without = (x: Item) => (l: ListFull) => ({ ...l, items: l.items.filter((i) => itemKey(i) !== itemKey(x)) })
  const add = (x: Item) => void change((l) => ({ ...l, items: [x, ...without(x)(l).items] }), () => extra.listAdd(id, x))
  const remove = (x: Item) => {
    void change(without(x), () => extra.listRemove(id, x.type, x.id))
    showUndo(t('wl.removed', { title: x.title }), () => add(x))
  }
  const drop = async () => {
    try {
      await extra.listDelete(id)
      void qc.invalidateQueries({ queryKey: ['lists'] })
      navigate('/listen', { replace: true })
    } catch {
      setFailed(true)
    }
  }
  const random = () => {
    const x = data.items[Math.floor(Math.random() * data.items.length)]
    if (x) navigate(playStartPath(x))
  }

  return (
    <LibraryPage>
      <div className="ml-bar">
        {naming ? (
          <Rename
            name={data.name}
            onDone={(name) => {
              setNaming(false)
              if (name && name !== data.name) void change((l) => ({ ...l, name }), () => extra.listRename(id, name))
            }}
          />
        ) : (
          <div className="ml-head">
            <Link to="/listen" className="ml-icon" aria-label={t('liste.allLists')} title={t('liste.allLists')}>
              <Icon name="arrowLeft" size={20} />
            </Link>
            <h1 className="ml-h1">{data.name}</h1>
            <span className="ml-count">{t('liste.titles', { n: data.items.length })}</span>
          </div>
        )}
        <div className="ml-bar-end">
          <AddSearch items={data.items} onAdd={add} onRemove={remove} />
          {data.items.length > 0 && (
            <button type="button" className="btn btn-primary btn-s" onClick={random}>
              <ShuffleIcon />
              {t('liste.randomPlay')}
            </button>
          )}
          <MoreMenu
            entries={[
              { label: t('liste.rename'), run: () => setNaming(true) },
              { label: t('liste.delete'), icon: <Icon name="trash" size={18} />, danger: true, run: () => setAsking(true) },
            ]}
          />
        </div>
      </div>
      {failed && (
        <p className="ml-error is-page" role="alert">
          {t('liste.failed')}
        </p>
      )}
      {data.items.length === 0 ? (
        <div className="ml-none">
          <p>{t('liste.listEmpty')}</p>
        </div>
      ) : (
        <div className="row-track ml-grid" ref={cardTilt}>
          {data.items.slice(0, cards).map((item) => (
            <TitleCard
              key={itemKey(item)}
              item={item}
              part={marks.part.get(itemKey(item))}
              fresh={marks.fresh.get(itemKey(item))}
              removeLabel={t('liste.takeOut')}
              onRemove={() => remove(item)}
              onList={() => setPicking(item)}
            />
          ))}
        </div>
      )}
      {asking && (
        <ConfirmDialog
          title={t('liste.deleteAsk', { name: data.name })}
          text={t('liste.deleteText')}
          yes={t('liste.delete')}
          onYes={() => void drop()}
          onClose={() => setAsking(false)}
        />
      )}
      {picking && <ListPicker item={picking} onClose={() => setPicking(null)} />}
    </LibraryPage>
  )
}

/** The heading as a field. Enter or leaving it saves, Escape keeps the old name. */
function Rename({ name, onDone }: { name: string; onDone: (name: string | null) => void }) {
  const { t } = useI18n()
  const [value, setValue] = useState(name)
  const save = (e: FormEvent) => {
    e.preventDefault()
    onDone(value.trim() || null)
  }
  return (
    <form className="ml-head" onSubmit={save}>
      <input
        className="ml-input is-title"
        value={value}
        maxLength={60}
        autoFocus
        aria-label={t('liste.listName')}
        onFocus={(e) => e.target.select()}
        onChange={(e) => setValue(e.target.value)}
        onBlur={() => onDone(value.trim() || null)}
        onKeyDown={(e) => {
          if (e.key === 'Escape') onDone(null)
        }}
      />
    </form>
  )
}

/** Finds a title and puts it into the list; the results hang under the field and stay open for the next one. */
function AddSearch({ items, onAdd, onRemove }: { items: Item[]; onAdd: (i: Item) => void; onRemove: (i: Item) => void }) {
  const { t } = useI18n()
  const [text, setText] = useState('')
  const [q, setQ] = useState('')
  useEffect(() => {
    const id = window.setTimeout(() => setQ(text.trim()), 250)
    return () => window.clearTimeout(id)
  }, [text])
  const on = q.length > 1 && text.trim().length > 1
  const { data, isFetching, error } = useQuery({ queryKey: ['search', 'list', q], queryFn: () => api.search(q, 1), enabled: on, staleTime: 300_000 })
  const have = useMemo(() => new Set(items.map(itemKey)), [items])
  const hits = data?.results.slice(0, 8) ?? []
  return (
    <SearchField value={text} onChange={setText} placeholder={t('liste.addTitle')}>
      {on && (
        <div className="ml-hits" aria-busy={isFetching}>
          {hits.map((x) => {
            const inside = have.has(itemKey(x))
            return (
              <button key={itemKey(x)} type="button" className="ml-hit" aria-pressed={inside} onClick={() => (inside ? onRemove(x) : onAdd(x))}>
                {x.poster ? <img src={x.poster} alt="" loading="lazy" decoding="async" /> : <span className="ml-hit-none" />}
                <span className="ml-hit-text">
                  <b>{x.title}</b>
                  <small>{[x.year, typeLabel(x.type)].filter(Boolean).join(', ')}</small>
                </span>
                <Icon name={inside ? 'check' : 'plus'} size={18} />
              </button>
            )
          })}
          {hits.length === 0 && (
            <p className="ml-hits-none">{t(error ? 'liste.failed' : isFetching || !data ? 'liste.searching' : 'liste.noHits')}</p>
          )}
        </div>
      )}
    </SearchField>
  )
}

/** What the covers show besides the picture: how far a title was watched, and how many new episodes wait. */
function useMarks() {
  const { data: going } = useContinue()
  const { data: fresh } = useNewEpisodes()
  return useMemo(
    () => ({
      part: new Map((going ?? []).filter((x) => !x.up_next).map((x) => [itemKey(x.item), ratio(x.position, x.duration)])),
      fresh: new Map((fresh ?? []).map((x) => [itemKey(x.item), x.count])),
    }),
    [going, fresh],
  )
}
