import { useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useI18n } from '../i18n'
import { ApiError } from '../lib/api'
import { callAttention } from '../lib/clip'
import { IS_ANDROID_APP } from '../lib/platform'
import { lanApi, useRole, type LanRequest } from '../lib/session'

/** The buttons wait this long, so a click meant for something else cannot let a device in. */
const GUARD_MS = 700

function Request({ r }: { r: LanRequest }) {
  const { t } = useI18n()
  const qc = useQueryClient()
  const box = useRef<HTMLDialogElement>(null)
  const title = useRef<HTMLHeadingElement>(null)
  const [ready, setReady] = useState(false)
  // The browser's top layer: above the full-screen player too, where the video keeps running.
  useEffect(() => {
    const dialog = box.current
    dialog?.showModal()
    title.current?.focus()
    callAttention()
    const timer = window.setTimeout(() => setReady(true), GUARD_MS)
    return () => {
      window.clearTimeout(timer)
      dialog?.close()
    }
  }, [])
  const answer = useMutation({
    mutationFn: (allow: boolean) => lanApi.answer(r.id, allow),
    onSuccess: async (next) => {
      await qc.cancelQueries({ queryKey: ['lan'] })
      qc.setQueryData(['lan'], next)
    },
    onError: () => qc.invalidateQueries({ queryKey: ['lan'] }),
  })
  const off = !ready || answer.isPending
  // 404: it ran out or was cancelled on the device; the window closes by itself with the next answer.
  const failed = answer.isError && !(answer.error instanceof ApiError && answer.error.status === 404)
  return (
    <dialog ref={box} className="lan-request" aria-labelledby="lan-request" onCancel={(e) => e.preventDefault()}>
      <h2 id="lan-request" ref={title} tabIndex={-1}>
        {t('lan.reqTitle', { name: r.name })}
      </h2>
      <p className="lan-code">{r.code}</p>
      <p className="lan-request-hint">{t('lan.reqHint')}</p>
      {failed && (
        <p className="field-error" role="alert">
          {t('pref.failed')}
        </p>
      )}
      <div className="connect-ask-actions">
        <button type="button" className="btn btn-glass" disabled={off} onClick={() => answer.mutate(false)}>
          {t('lan.deny')}
        </button>
        <button type="button" className="btn btn-primary" disabled={off} onClick={() => answer.mutate(true)}>
          {t('lan.allow')}
        </button>
      </div>
    </dialog>
  )
}

/** On the PC, on every page: a phone or tablet wants to connect. One after the other. */
export default function ConnectRequest() {
  const on = useRole() === 'pc' && !IS_ANDROID_APP
  const lan = useQuery({
    queryKey: ['lan'],
    queryFn: lanApi.get,
    enabled: on,
    retry: false,
    // The server says when one arrives; while one is open, look whether it ran out.
    refetchInterval: (q) => (q.state.data?.requests?.length ? 2000 : false),
    refetchIntervalInBackground: true,
  })
  const r = on ? lan.data?.requests?.[0] : undefined
  return r ? createPortal(<Request key={r.id} r={r} />, document.body) : null
}
