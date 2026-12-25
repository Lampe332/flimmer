/**
 * What the player page knows and the touch controls show: the show's seasons and episodes, the sources to choose
 * from and the place under the picture for the actions. Missing around the player of a downloaded file.
 */
import { createContext, useContext } from 'react'
import type { Season } from '../../../lib/api'

export type DeckSource = { key: string; label: string; hint?: string }
export type Deck = {
  /** only for a series */
  show?: { id: number; seasons: Season[]; s: number; e: number; go: (to: { s: number; e: number }) => void }
  sources: DeckSource[]
  source?: string
  /** the viewer picked the source by hand */
  manual: boolean
  pickSource: (key: string) => void
  autoSource: () => void
  /** upright page: the actions stand here, under the picture */
  slot: HTMLElement | null
}

export const DeckContext = createContext<Deck | null>(null)
export const useDeck = () => useContext(DeckContext)
