import { useState } from 'react'
import { Link, useNavigate, useParams } from 'react-router'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import Icon from '../components/Icon'
import { useI18n } from '../i18n'
import { playStartPath, request, titlePath, type Item } from '../lib/api'
import { extra, type ListInfo } from '../lib/extra'
import { formatRating, typeLabel } from '../lib/format'
import { phoneImage } from '../lib/platform'
import { useTitle } from '../lib/title'
import { showUndo } from '../components/Toasts'
import { ConfirmSheet, Cover, Failed, ListFrame, MoreButton, NameSheet, RowSkeletons, useLateRemove, useLists } from './liste-kopf'
import { EmptyState, SwipeRow } from './ui'

const KEYS = [['lists']] as const

/** /listen and /listen/:id */
export default function PhoneLists() {
  const id = Number(useParams().id)
  return id > 0 ? <OneList key={id} id={id} /> : <AllLists />
}

function AllLists() {
  const { t } = useI18n()
  useTitle(t('liste.tabLists'))
  const navigate = useNavigate()
  const qc = useQueryClient()
  const lists = useLists()
  const [naming, setNaming] = useState(false)
  const create = async (name: string) => {
    const made = await extra.listCreate(name)
    void qc.invalidateQueries({ queryKey: ['lists'] })
    void navigate(`/listen/${made.id}`)
  }
  const add = (
    <button type="button" className="p-btn" onClick={() => setNaming(true)}>
      <Icon name="plus" size={20} />
      {t('hliste.newList')}
    </button>
  )
  return (
    <ListFrame
      view="lists"
      keys={KEYS}
      dock={
        !!lists.data?.length && (
          <button type="button" className="p-btn hl-dock hl-random" onClick={() => setNaming(true)}>
            <Icon name="plus" size={20} />
            {t('hliste.newList')}
          </button>
        )
      }
    >
      {lists.isPending ? (
        <RowSkeletons n={5} wide />
      ) : lists.isError && !lists.data ? (
        <Failed onRetry={() => void lists.refetch()} />
      ) : lists.data.length === 0 ? (
        <EmptyState icon="layers" title={t('hliste.listsEmpty')} text={t('hliste.listsEmptyText')}>
          {add}
        </EmptyState>
      ) : (
        <ul className="hl-lists">
          {lists.data.map((l) => (
            <li key={l.id}>
              <ListCard list={l} />
            </li>
          ))}
        </ul>
      )}
      <NameSheet open={naming} onClose={() => setNaming(false)} title={t('hliste.newList')} action={t('hliste.create')} onSave={create} />
    </ListFrame>
  )
}

function ListCard({ list }: { list: ListInfo }) {
  const { t } = useI18n()
  return (
    <Link to={`/listen/${list.id}`} className="hl-list">
      <span className="hl-fan" data-n={list.covers.length} aria-hidden="true">
        {list.covers.length === 0 && <i className="is-blank" />}
        {list.covers.slice(0, 4).map((src, i) => (
          <img key={src} src={phoneImage(src, 'poster')} alt="" loading="lazy" style={{ zIndex: 4 - i }} />
        ))}
      </span>
      <span className="p-row-text">
        <span className="hl-list-name">{list.name}</span>
        <span className="p-row-hint">{list.count ? t('hliste.titles', { n: list.count }) : t('hliste.noTitles')}</span>
      </span>
      <span className="p-row-arrow"><Icon name="right" size={18} /></span>
    </Link>
  )
}

const keyOf = (i: Item) => `${i.type}:${i.id}`

function OneList({ id }: { id: number }) {
  const { t } = useI18n()
  const navigate = useNavigate()
  const qc = useQueryClient()
  const list = useQuery({ queryKey: ['lists', id], queryFn: () => extra.list(id), staleTime: 30_000, retry: 1 })
  const { hidden, drop, undo } = useLateRemove()
  const [naming, setNaming] = useState(false)
  const [asking, setAsking] = useState(false)
  const [failed, setFailed] = useState(false)
  const name = list.data?.name ?? ''
  useTitle(name || t('liste.tabLists'))
  const items = (list.data?.items ?? []).filter((i) => !hidden.has(keyOf(i)))

  const remove = (i: Item) =>
    drop([keyOf(i)], async () => {
      await request<void>(`/lists/${id}/items/${i.type}/${i.id}`, { method: 'DELETE', keepalive: true })
      await qc.invalidateQueries({ queryKey: ['lists'] })
    })
  const actions = [
    { id: 'rename', label: t('hliste.rename'), icon: 'subtitles' as const, onPick: () => setNaming(true) },
    { id: 'delete', label: t('hliste.deleteList'), icon: 'trash' as const, danger: true, onPick: () => (setFailed(false), setAsking(true)) },
  ]
  return (
    <ListFrame view="lists" keys={KEYS}>
      <div className="hl-listhead">
        <Link to="/listen" className="p-icon-btn" aria-label={t('hliste.backToLists')}>
          <Icon name="arrowLeft" size={22} />
        </Link>
        <div>
          <h2>{name || ' '}</h2>
          {list.data && <p>{t('hliste.titles', { n: items.length })}</p>}
        </div>
        {list.data && <MoreButton title={name} actions={actions} />}
      </div>
      {list.isPending ? (
        <RowSkeletons />
      ) : !list.data ? (
        <Failed onRetry={() => void list.refetch()} />
      ) : items.length === 0 ? (
        <EmptyState icon="layers" title={t('hliste.listEmpty')} text={t('hliste.listEmptyText')}>
          <Link className="p-btn" to="/merkliste">
            {t('hliste.toWatchlist')}
          </Link>
        </EmptyState>
      ) : (
        <ul className="hl-rows">
          {items.map((i) => (
            <li key={keyOf(i)}>
              <SwipeRow name={i.title} onRemove={() => remove(i)} onUndo={undo}>
                <div className="hl-row">
                  <Link to={titlePath(i)} className="hl-row-main">
                    <Cover item={i} className="is-small" />
                    <span className="p-row-text">
                      <span className="hl-row-title">{i.title}</span>
                      <span className="p-row-hint">{[typeLabel(i.type), i.year, formatRating(i.rating)].filter(Boolean).join(' · ')}</span>
                    </span>
                  </Link>
                  <MoreButton
                    title={i.title}
                    label={t('hliste.menuFor', { title: i.title })}
                    actions={[
                      { id: 'play', label: t('common.play'), icon: 'play', onPick: () => void navigate(playStartPath(i)) },
                      {
                        id: 'remove',
                        label: t('handy.remove'),
                        icon: 'trash',
                        danger: true,
                        onPick: () => {
                          remove(i)
                          showUndo(t('handy.removed', { name: i.title }), undo)
                        },
                      },
                    ]}
                  />
                </div>
              </SwipeRow>
            </li>
          ))}
        </ul>
      )}
      <NameSheet
        open={naming}
        onClose={() => setNaming(false)}
        title={t('hliste.rename')}
        value={name}
        action={t('hliste.save')}
        onSave={async (next) => {
          await extra.listRename(id, next)
          await qc.invalidateQueries({ queryKey: ['lists'] })
        }}
      />
      <ConfirmSheet open={asking} onClose={() => setAsking(false)} title={t('hliste.deleteTitle', { name })} text={t('hliste.deleteText')}>
        {failed && <p className="hl-error" role="alert">{t('hliste.failed')}</p>}
        <button
          type="button"
          className="p-btn is-danger"
          onClick={() =>
            void extra.listDelete(id).then(
              () => {
                setAsking(false)
                qc.removeQueries({ queryKey: ['lists', id] })
                void qc.invalidateQueries({ queryKey: ['lists'], exact: true })
                void navigate('/listen', { replace: true })
              },
              () => setFailed(true),
            )
          }
        >
          {t('hliste.deleteList')}
        </button>
      </ConfirmSheet>
    </ListFrame>
  )
}
