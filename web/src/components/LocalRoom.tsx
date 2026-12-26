import { useEffect, useState, type CSSProperties, type ReactNode } from 'react'
import { bindAmbient, imageColor, setAmbient } from '../lib/ambient'

let lit = ''

/** The cover, stretched over the window and far out of focus, so its colours fall where they are on the cover. */
function Light({ art }: { art: string }) {
  const [failed, setFailed] = useState(false)
  // the light rises once; coming from another page of the same series it is already on
  const [dawn] = useState(() => lit !== art)
  useEffect(() => { lit = art }, [art])
  return (
    <div className="local-room" aria-hidden="true">
      {!failed && <img className={dawn ? 'is-dawn' : undefined} src={art} alt="" decoding="async" onError={() => setFailed(true)} />}
    </div>
  )
}

/** The app keeps the scroll position per address from scroll events. A filter makes a new address without one, so it gets told on leaving. */
export const keepScroll = () => window.dispatchEvent(new Event('scroll'))

/**
 * Frame of the pages Local and Hentais: a room lit by one cover. The light stays put while the page scrolls over it,
 * the hovered card adds its own colour (lib/ambient), and a fine grain on top keeps the dark gradients free of bands.
 */
export default function LocalRoom({ art, collection, className = '', children }: { art: string; collection: string; className?: string; children: ReactNode }) {
  const [glow, setGlow] = useState<string | null>(null)
  useEffect(() => {
    let on = true
    void imageColor(art).then((c) => {
      if (!on) return
      setGlow(c)
      setAmbient('hero', c)
    })
    return () => {
      on = false
      setAmbient('hero', null)
    }
  }, [art])
  return (
    <div
      className={`home browse pg dt local ${className}`}
      data-collection={collection}
      style={glow ? { '--glow': glow } as CSSProperties : undefined}
    onClickCapture={(e) => { if ((e.target as Element).closest('a')) keepScroll() }}
    >
      <Light key={art} art={art} />
      <div className="home-ambient" aria-hidden="true" ref={bindAmbient}><i /><i /></div>
      <div className="local-grain" aria-hidden="true" />
      {children}
    </div>
  )
}
