import { useState, type ReactNode } from 'react'
import { useI18n } from '../../i18n'
import type { Row } from './titles'

/** A ranked list with a bar per row; longer lists open with "Show all". */
export default function BarList({
  label,
  rows,
  name = (r) => r.name,
  value,
  shown = 5,
  id,
  accent = false,
}: {
  label: ReactNode
  rows: Row[]
  name?: (r: Row) => string
  value: (r: Row) => string
  shown?: number
  id: string
  accent?: boolean
}) {
  const { t } = useI18n()
  const [open, setOpen] = useState(false)
  const peak = Math.max(...rows.map((r) => r.n), 1)
  const list = open ? rows : rows.slice(0, shown)
  return (
    <div className={`hs-bars${accent ? ' hs-bars-accent' : ''}`} data-list={id}>
      <p className="hs-bars-head">{label}</p>
      {rows.length === 0 ? (
        <p className="hs-bars-none">–</p>
      ) : (
        <ul>
          {list.map((r) => (
            <li key={r.key} data-k={r.key} data-n={r.n}>
              <span className="hs-bars-name">{name(r)}</span>
              <span className="hs-bars-val">{value(r)}</span>
              <span className="hs-meter" aria-hidden="true">
                <span style={{ width: `${(r.n / peak) * 100}%` }} />
              </span>
            </li>
          ))}
        </ul>
      )}
      {rows.length > shown && (
        <button type="button" className="hs-more" aria-expanded={open} onClick={() => setOpen(!open)}>
          {open ? t('hstat.showLess') : t('hstat.showAll', { n: rows.length })}
        </button>
      )}
    </div>
  )
}
