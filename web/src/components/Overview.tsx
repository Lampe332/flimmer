import { useLayoutEffect, useRef, useState } from 'react'
import { useI18n } from '../i18n'

/** The description. Phones clamp it to four lines (CSS); "more" only shows when something is cut off. */
export default function Overview({ text }: { text: string }) {
  const { t } = useI18n()
  const ref = useRef<HTMLParagraphElement>(null)
  const [open, setOpen] = useState(false)
  const [long, setLong] = useState(false)
  useLayoutEffect(() => {
    const el = ref.current
    if (!el || open) return
    const check = () => setLong(el.scrollHeight > el.clientHeight + 1)
    check()
    const ro = new ResizeObserver(check)
    ro.observe(el)
    return () => ro.disconnect()
  }, [text, open])
  return (
    <>
      <p ref={ref} className={`detail-overview dt-overview${open ? '' : ' is-clamped'}`}>
        {text}
      </p>
      {long && (
        <button type="button" className="detail-more" aria-expanded={open} onClick={() => setOpen((o) => !o)}>
          {open ? t('detail.less') : t('detail.more')}
        </button>
      )}
    </>
  )
}
