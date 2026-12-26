import { useId, useLayoutEffect, useRef, useState } from 'react'
import { useI18n } from '../i18n'
import Icon from './Icon'
import './HentaiEpisodeText.css'

export default function HentaiEpisodeText({ text }: { text: string }) {
  const { t } = useI18n()
  const id = useId()
  const ref = useRef<HTMLParagraphElement>(null)
  const [open, setOpen] = useState(false)
  const [overflow, setOverflow] = useState(false)

  useLayoutEffect(() => {
    const el = ref.current
    if (!el || open) return
    const measure = () => setOverflow(el.scrollHeight > el.clientHeight + 1)
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(el)
    return () => observer.disconnect()
  }, [text, open])

  function toggle() {
    if (open) requestAnimationFrame(() => ref.current?.parentElement?.scrollIntoView({ block: 'nearest' }))
    setOpen(!open)
  }

  return <div className={'he-description' + (open ? ' is-open' : '')}>
    <p ref={ref} id={id}>{text}</p>
    {overflow && <button type="button" aria-controls={id} aria-expanded={open} onClick={toggle}>
      {open ? t('tf.less') : t('dl.showMore')}
      <Icon name="down" size={15} />
    </button>}
  </div>
}
