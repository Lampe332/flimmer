import { useState } from 'react'
import { coverOf, episodeArt, image, type Entry } from '../lib/localLibrary'
import Icon from './Icon'

export function CatalogArt({ src, eager = false, fallback = [] }: { src?: string; eager?: boolean; fallback?: string[] }) {
  const [broken, setBroken] = useState<string[]>([])
  const url = [src, ...fallback].find(url => url && !broken.includes(url))
  return url
    ? <img src={url} loading={eager ? 'eager' : 'lazy'} alt="" decoding="async" referrerPolicy="no-referrer"
        onError={() => setBroken(prev => [...prev, url])} />
    : <span className="hc-placeholder" aria-hidden="true"><Icon name="layers" size={32} /></span>
}

/** Prefer the frame from this exact episode, then its own cover and finally the series artwork. */
export function ContinueArt({ item }: { item: Entry }) {
  return <CatalogArt src={image(item)} fallback={[episodeArt(item), coverOf(item)]} />
}
