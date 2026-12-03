import { useEffect, useRef, type ReactNode } from 'react'
import { useSeen } from '../lib/seen'

/** Height of each shelf on the last visit: a shelf that is not built yet holds exactly that room, so "back" lands. */
const slotHeights = new Map<string, number>()
/**
 * A shelf (start page, Filme, Serien) that builds its cards only when it comes within about two screens of the window. A page holds
 * up to 20 shelves of cards; building all of them on every visit cost the page switch several hundred ms on a phone.
 */
export default function LazySlot({ id, eager, children }: { id: string; eager: boolean; children: ReactNode }) {
  const [ref, near] = useSeen<HTMLDivElement>('1600px 0px')
  const built = eager || near
  const box = useRef<HTMLDivElement | null>(null)
  useEffect(() => {
    const el = box.current
    if (!built || !el) return
    const ro = new ResizeObserver(([e]) => {
      if (e && e.contentRect.height > 0) slotHeights.set(id, e.contentRect.height)
    })
    ro.observe(el)
    return () => ro.disconnect()
  }, [built, id])
  return (
    <div
      ref={(el) => {
        ref.current = el
        box.current = el
      }}
      className={`lazy-slot${built ? '' : ' is-wait'}`}
      style={built ? undefined : { minHeight: slotHeights.get(id) ?? undefined }}
    >
      {built ? children : null}
    </div>
  )
}
