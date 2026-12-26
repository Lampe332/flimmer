import { useMemo } from 'react'
import { useQuery } from '@tanstack/react-query'
import { api } from './api'
import { tagKey } from './hentaiApi'
import { useHentaiPrefs } from './hentaiPrefs'
import { collectionOf, details, episodeArt, image, play, type Entry } from './localLibrary'
import { blockedTags, changeMarks, isDone, position, readMark, seenAt, useMarks } from './localMarks'

export type HistoryItem = {
  key: string
  title: string
  episode: number
  at: number
  time: number
  duration: number
  done: boolean
  preview?: string
  cover?: string
  play?: string
  details?: string
}

export function useHubHistory(items: Entry[]) {
  const { privateMode } = useHentaiPrefs()
  const revision = useMarks()
  const settings = useQuery({ queryKey: ['history', 'settings'], queryFn: api.historySettings, retry: false })
  const rows = useMemo(() => {
    const records: HistoryItem[] = []
    const blocked = new Set(blockedTags('hentais').map(tagKey))
    const hidden = (tags: string[]) => tags.some(t => blocked.has(tagKey(t)))
    for (const item of items) {
      if (collectionOf(item) !== 'hentais' || hidden(item.genres)) continue
      const at = seenAt(item)
      if (!Number.isFinite(at) || at <= 0 || at > 8.64e15) continue
      const time = position(item.id)
      records.push({
        key: 'seen.' + item.id, title: item.title, episode: item.episode, at,
        time, duration: item.duration, done: isDone(item.id) && !time,
        play: play(item), details: details(item), preview: image(item), cover: episodeArt(item),
      })
    }
    return records.sort((a, b) => b.at - a.at)
  }, [items, revision])
  return { rows, paused: settings.data?.paused === true, privateMode }
}

// Only remove timestamps/history records. Keep files, favourites and resume
// positions intact.
export function removeHistory(rows: HistoryItem[]) {
  const changes: Record<string, string | null> = {}
  for (const { key, at } of rows) {
    if (Number(readMark(key)) === at) changes[key] = null
  }
  return changeMarks(changes)
}
