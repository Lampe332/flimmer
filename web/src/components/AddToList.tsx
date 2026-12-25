import { useEffect, useRef, useState, type FormEvent } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useI18n } from '../i18n'
import { toItem, type Item } from '../lib/api'
import { extra, type ListInfo } from '../lib/extra'
import Icon from './Icon'

/** Small window: every list as a check, plus "new list" (created with the title already on it). */
export default function AddToList({ item, onClose }: { item: Item; onClose: () => void }) {
  const { t } = useI18n()
  const qc = useQueryClient()
  const box = useRef<HTMLDialogElement>(null)
  const [name, setName] = useState('')
  const key = ['lists', 'has', item.type, item.id]
  const q = useQuery({ queryKey: key, queryFn: () => extra.lists({ type: item.type, id: item.id }), retry: false })

  useEffect(() => {
    const d = box.current
    if (d && !d.open) d.showModal()
    return () => d?.close()
  }, [])

  const refresh = () => qc.invalidateQueries({ queryKey: ['lists'] })
  const toggle = useMutation({
    mutationFn: ({ list, on }: { list: ListInfo; on: boolean }) =>
      on ? extra.listAdd(list.id, toItem(item)) : extra.listRemove(list.id, item.type, item.id),
    onMutate: async ({ list, on }) => {
      await qc.cancelQueries({ queryKey: key })
      const prev = qc.getQueryData<ListInfo[]>(key)
      qc.setQueryData<ListInfo[]>(key, (old) =>
        old?.map((l) => (l.id === list.id ? { ...l, has: on, count: Math.max(0, l.count + (on ? 1 : -1)) } : l)),
      )
      return { prev }
    },
    onError: (_e, _v, ctx) => {
      if (ctx?.prev) qc.setQueryData(key, ctx.prev)
    },
    onSettled: refresh,
  })
  const create = useMutation({
    mutationFn: async (n: string) => {
      const made = await extra.listCreate(n)
      await extra.listAdd(made.id, toItem(item))
    },
    onSuccess: () => setName(''),
    onSettled: refresh,
  })
  const submit = (e: FormEvent) => {
    e.preventDefault()
    const n = name.trim()
    if (n && !create.isPending) create.mutate(n)
  }

  return (
    <dialog
      ref={box}
      className="modal modal-confirm atl"
      aria-labelledby="atl-h"
      onClose={onClose}
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose()
      }}
    >
      <div className="modal-box">
        <div className="modal-head">
          <h2 id="atl-h">{t('titel.addToList')}</h2>
          <button type="button" className="icon-btn" aria-label={t('person.close')} onClick={onClose}>
            <Icon name="close" size={20} />
          </button>
        </div>
        <p className="atl-title">{item.title}</p>
        {q.isPending ? (
          <div className="atl-list" aria-busy="true" aria-label={t('common.loading')}>
            <span className="skel atl-skel" />
            <span className="skel atl-skel" />
          </div>
        ) : q.isError ? (
          <div className="atl-note" role="alert">
            <p>{t('titel.listsError')}</p>
            <button type="button" className="btn btn-glass" onClick={() => void q.refetch()}>
              {t('titel.retry')}
            </button>
          </div>
        ) : q.data.length === 0 ? (
          <p className="atl-note">{t('titel.listsEmpty')}</p>
        ) : (
          <ul className="atl-list" aria-label={t('titel.lists')}>
            {q.data.map((l) => (
              <li key={l.id}>
                <label className="atl-row">
                  <input type="checkbox" checked={!!l.has} onChange={(e) => toggle.mutate({ list: l, on: e.target.checked })} />
                  <span className="atl-box" aria-hidden="true">
                    <Icon name="check" size={15} stroke={2.8} />
                  </span>
                  <span className="atl-name">{l.name}</span>
                  <span className="atl-count">{t('titel.listCount', { n: l.count })}</span>
                </label>
              </li>
            ))}
          </ul>
        )}
        {!q.isError && (
          <form className="atl-new" onSubmit={submit}>
            <input
              type="text"
              value={name}
              maxLength={60}
              placeholder={t('titel.listNew')}
              aria-label={t('titel.listName')}
              onChange={(e) => setName(e.target.value)}
            />
            <button type="submit" className="btn btn-glass" disabled={!name.trim() || create.isPending}>
              <Icon name="plus" size={17} />
              {t('titel.listCreate')}
            </button>
          </form>
        )}
        {(toggle.isError || create.isError) && (
          <p className="atl-note is-error" role="alert">
            {t('titel.listFail')}
          </p>
        )}
      </div>
    </dialog>
  )
}
