import { changeMark, keysOf, readMark } from './localMarks'
import { titleId, type Entry } from './localLibrary'
import { localAniId, type Media } from './hentaiApi'

// Keep AniList markup inert, including malformed tags. Only plain React text is rendered.
export function plain(text: string | null) {
  return (text ?? '').replace(/<br\s*\/?>/gi, '\n').replace(/<[^>]+>/g, '')
    .replace(/&quot;/g, '"').replace(/&#0*39;|&apos;/g, "'").replace(/&nbsp;/g, ' ')
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&').trim()
}
// Explicit actions stay on this device and never trigger playback tracking.
const toggle = (key: string) => changeMark(key, readMark(key) ? null : String(Date.now()))
function linkedLike(item: Entry) {
  const id = localAniId(item)
  return id && hasCatalogLike(id, item.episode) ? likeKey(id, item.episode) : null
}
export function likedAt(item: Entry) {
  const linked = linkedLike(item)
  if (linked) {
    try { return Number(JSON.parse(readMark(linked)!).at) || 0 } catch { return 0 }
  }
  return Number(readMark('like.' + item.id)) || 0
}
export function toggleLike(item: Entry) {
  const linked = linkedLike(item)
  return linked ? changeMark(linked, null) : toggle('like.' + item.id)
}
export const isOnlineDone = (id: number) => !!readMark('onlineDone.' + id)
export const toggleOnlineDone = (id: number) => toggle('onlineDone.' + id)
export const isStopped = (items: Entry[]) => !!readMark('stopped.' + titleId(items[0]!))
export const stopWatching = (items: Entry[]) => changeMark('stopped.' + titleId(items[0]!), '1')

export type CatalogLike = { media: Media; episode: number; at: number }
const likeKey = (id: number, episode: number) => 'catalogLike.' + id + '.' + episode
export const hasCatalogLike = (id: number, episode: number) => !!readMark(likeKey(id, episode))
export function toggleCatalogLike(media: Media, episode: number) {
  const key = likeKey(media.id, episode)
  const card = { ...media, description: media.description?.slice(0, 650) ?? null, characters: undefined, staff: undefined, relations: undefined, airingSchedule: undefined }
  return changeMark(key, readMark(key) ? null : JSON.stringify({ media: card, episode, at: Date.now() }))
}
export function catalogLikes(): CatalogLike[] {
  return keysOf('catalogLike').flatMap(key => {
    try {
      const like = JSON.parse(readMark(key) ?? 'null') as CatalogLike
      return like?.media?.isAdult && like.media.title && Number.isSafeInteger(like.media.id)
        && Number.isSafeInteger(like.episode) && like.episode > 0 && likeKey(like.media.id, like.episode) === key ? [like] : []
    } catch { return [] }
  })
}
