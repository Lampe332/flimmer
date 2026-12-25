import { useEffect, useRef, useState } from 'react'
import { useI18n } from '../../i18n'
import type { FreeKind } from '../../lib/extra'
import { useIsPhone } from '../../lib/platform'
import Icon from '../Icon'
import Sheet, { SheetOption } from '../Sheet'
import { CHANNELS, channelName } from './channels'

export const KINDS: FreeKind[] = ['film', 'serie', 'doku', 'kinder', 'klassiker']

/** Search inside the media library: reports what was typed after a short pause. */
export function FreeSearch({ value, onChange }: { value: string; onChange: (q: string) => void }) {
  const { t } = useI18n()
  const [text, setText] = useState(value)
  const sent = useRef(value)
  const input = useRef<HTMLInputElement>(null)
  const report = useRef(onChange)
  report.current = onChange

  // a change from outside (back button, reset) wins over the field
  useEffect(() => {
    if (value === sent.current) return
    sent.current = value
    setText(value)
  }, [value])

  useEffect(() => {
    const q = text.trim()
    if (q === sent.current) return
    const id = setTimeout(() => {
      sent.current = q
      report.current(q)
    }, 300)
    return () => clearTimeout(id)
  }, [text])

  return (
    <form
      className="fr-search"
      role="search"
      onSubmit={(e) => {
        e.preventDefault()
        sent.current = text.trim()
        report.current(text.trim())
        input.current?.blur()
      }}
    >
      <Icon name="search" size={18} />
      <input
        ref={input}
        type="search"
        enterKeyHint="search"
        value={text}
        onChange={(e) => setText(e.target.value)}
        placeholder={t('frei.search')}
        aria-label={t('frei.search')}
        autoComplete="off"
        spellCheck={false}
      />
      {text && (
        <button
          type="button"
          className="fr-search-x"
          aria-label={t('frei.searchClear')}
          onClick={() => {
            setText('')
            sent.current = ''
            report.current('')
            input.current?.focus()
          }}
        >
          <Icon name="close" size={16} />
        </button>
      )}
    </form>
  )
}

/** Films, series, documentaries, kids, classics: one is always chosen. */
export function FreeKinds({ value, onChange }: { value: FreeKind; onChange: (k: FreeKind) => void }) {
  const { t } = useI18n()
  const box = useRef<HTMLDivElement>(null)
  // on a narrow phone the bar scrolls: the chosen one stays in sight
  useEffect(() => {
    const el = box.current
    const on = el?.querySelector<HTMLElement>('[aria-pressed="true"]')
    if (el && on) el.scrollLeft = on.offsetLeft - (el.clientWidth - on.offsetWidth) / 2
  }, [value])
  return (
    <div className="fr-kinds" role="group" aria-label={t('frei.kind')} ref={box}>
      {KINDS.map((k) => (
        <button key={k} type="button" aria-pressed={k === value} onClick={() => onChange(k)}>
          {t(`frei.kind.${k}`)}
        </button>
      ))}
    </div>
  )
}

/** Broadcasters by name: a quiet line on wide screens, a chip with a sheet on the phone. */
export function FreeSenders({ value, onChange }: { value: string; onChange: (id: string) => void }) {
  const { t } = useI18n()
  const phone = useIsPhone()
  const [open, setOpen] = useState(false)
  const all = [{ id: '', name: t('frei.senderAll') }, ...CHANNELS]
  if (!phone)
    return (
      <div className="fr-senders" role="group" aria-label={t('frei.sender')}>
        {all.map((c) => (
          <button key={c.id} type="button" aria-pressed={c.id === value} onClick={() => onChange(c.id)}>
            {c.name}
          </button>
        ))}
      </div>
    )
  return (
    <>
      <button type="button" className={`fr-sender-chip${value ? ' is-on' : ''}`} aria-haspopup="dialog" aria-expanded={open} onClick={() => setOpen(true)}>
        {value ? channelName(value) : t('frei.sender')}
        <Icon name="down" size={16} />
      </button>
      <Sheet open={open} onClose={() => setOpen(false)} title={t('frei.sender')}>
        <div className="fr-sheet">
          {all.map((c) => (
            <SheetOption
              key={c.id}
              checked={c.id === value}
              label={c.name}
              onPick={() => {
                onChange(c.id)
                setOpen(false)
              }}
            />
          ))}
        </div>
      </Sheet>
    </>
  )
}
