import { useRef, useState } from 'react'
import { catalogImage, mediaCover, type Media } from '../lib/hentaiApi'
import { useHentaiPrefs } from '../lib/hentaiPrefs'
import { coverOf, episodeArt, image, type Entry } from '../lib/localLibrary'
import '../hub-artwork.css'

/** Pictures for a title, best first: frames of local files, then the catalogue banner and covers. */
export function useArtwork() {
  const { online } = useHentaiPrefs()
  return (media?: Media, entry?: Entry) => {
    const available = online ? media : undefined
    const sources = [
      entry && image(entry),
      available && catalogImage(available.bannerImage),
      entry && episodeArt(entry),
      entry && coverOf(entry),
      available && mediaCover(available),
    ]
    return [...new Set(sources.filter((src): src is string => !!src))]
  }
}

type ArtProps = { src: string; className?: string; eager?: boolean; onError?: () => void }

export function FittedArt({ src, className, eager, onError }: ArtProps) {
  const wash = useRef<HTMLCanvasElement>(null)
  const [ratio, setRatio] = useState(16 / 9)
  const shape = ratio > 2 ? 'banner' : ratio < 1 ? 'portrait' : ratio < 1.65 ? 'classic' : 'wide'
  return <span className={`hub-art is-${shape} ${className ?? ''}`}>
    <canvas ref={wash} width={24} height={14} aria-hidden="true" />
    <img src={src} alt="" decoding="async" loading={eager ? 'eager' : 'lazy'} referrerPolicy="no-referrer"
      style={{ width: `min(100%, ${ratio * 100}cqh)` }}
      onError={onError}
      onLoad={({ currentTarget: img }) => {
        setRatio(img.naturalWidth / img.naturalHeight)
        // Blur a tiny colour sample, never a second full-size image or request.
        const ctx = wash.current?.getContext('2d')
        if (!ctx) return
        ctx.clearRect(0, 0, 24, 14)
        ctx.filter = 'blur(3px)'
        ctx.drawImage(img, -4, -3, 32, 20)
      }} />
  </span>
}
