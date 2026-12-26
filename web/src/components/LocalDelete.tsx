import { useEffect, useRef, useState } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { useNavigate } from 'react-router'
import { useI18n } from '../i18n'
import { collectionOf, titleId, type Entry } from '../lib/localLibrary'
import { forgetFiles } from '../lib/localMarks'
import Icon from './Icon'

async function remove(ids: string[], series: boolean, confirm: boolean) {
  const response = await fetch('/api/local-delete', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ids, series, confirm }),
  })
  if (!response.ok) throw new Error(String(response.status))
  return response.json()
}

export default function LocalDelete({ items, label }: { items: Entry[]; label?: string }) {
  const { lang, t } = useI18n()
  const de = lang === 'de'
  const first = items[0]!
  const series = label === undefined
  const text = series ? (de ? 'Serie löschen' : 'Delete series')
    : (de ? label + ' löschen' : 'Delete ' + label)
  const [open, setOpen] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState(false)
  const [bytes, setBytes] = useState<number>()
  const dialog = useRef<HTMLDialogElement>(null)
  const cache = useQueryClient()
  const navigate = useNavigate()
  const selection = items.map(x => x.id).join(',')
  useEffect(() => {
    if (!open) return
    const el = dialog.current!
    el.showModal()
    let active = true
    remove(selection.split(','), series, false)
      .then(data => { if (active) setBytes(data.bytes) })
      .catch(() => { if (active) setError(true) })
    return () => { active = false; el.close() }
  }, [open, selection, series])
  if (collectionOf(first) !== 'hentais') return null

  async function commit() {
    if (busy || bytes === undefined) return
    setBusy(true)
    try {
      const result: { entries: Entry[]; cleanup: boolean } = await remove(selection.split(','), series, true)
      const gone = !result.entries.some(x => titleId(x) === titleId(first))
      await cache.cancelQueries({ queryKey: ['local-library'] })
      forgetFiles(items, gone)
      setOpen(false)
      if (gone) void navigate('/hentais/local', { replace: true })
      cache.setQueryData(['local-library'], result.entries)
      if (!result.cleanup) window.alert(de ? 'Einige Dateien konnten nicht endgültig gelöscht werden.' : 'Some files could not be permanently deleted.')
    } catch {
      setError(true)
    } finally { setBusy(false) }
  }
  return <>
    <button type="button" className={series ? 'btn-round local-delete' : 'local-delete local-delete-ep'}
      aria-label={text} title={text} onClick={() => { setBytes(undefined); setError(false); setOpen(true) }}>
      <Icon name="trash" size={series ? 20 : 17} />
    </button>
    {open && <dialog className="local-delete-dialog" ref={dialog} aria-label={text}
      onCancel={event => { event.preventDefault(); if (!busy) setOpen(false) }}>
      <h2>{text}?</h2>
      <strong>{first.title}</strong>
      <p>{series ? items.length + (de ? (items.length === 1 ? ' Folge' : ' Folgen') : (items.length === 1 ? ' episode' : ' episodes')) : label}
        {bytes !== undefined && ' · ' + (bytes / 1e6).toLocaleString(lang, { maximumFractionDigits: 1 }) + ' MB'}</p>
      <p>{de ? 'Videos, Untertitel und zugehörige Bilder werden endgültig von diesem PC gelöscht. Sie landen nicht im Papierkorb.'
        : 'Videos, subtitles and associated images will be permanently deleted from this PC. They won’t go to the Recycle Bin.'}</p>
      {error && <p role="alert">{de ? 'Löschen fehlgeschlagen. Schließe laufende Wiedergaben und lade die Bibliothek neu.' : 'Deletion failed. Close active players and reload the library.'}</p>}
      <div className="actions">
        <button type="button" className="btn btn-glass" autoFocus disabled={busy} onClick={() => setOpen(false)}>{t('common.cancel')}</button>
        <button type="button" className="btn local-danger" disabled={busy || error || bytes === undefined} onClick={() => void commit()}>
          {busy ? '…' : de ? 'Endgültig löschen' : 'Delete permanently'}
        </button>
      </div>
    </dialog>}
  </>
}
