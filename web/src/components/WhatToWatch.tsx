import { useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { Link } from 'react-router'
import { useQuery, useQueryClient, type QueryClient } from '@tanstack/react-query'
import { useI18n } from '../i18n'
import { api, playStartPath, titlePath, type Details, type Item, type MediaType } from '../lib/api'
import { extra } from '../lib/extra'
import { formatRating, formatRuntime, isUpcoming, typeLabel } from '../lib/format'
import { useRecommendations } from '../lib/likes'
import { pushBack } from '../lib/platform'
import { useContinue } from '../lib/progress'
import { useWatchlist } from '../lib/watchlist'
import Icon from './Icon'
import SaveButton from './SaveButton'
import { StageImg } from './Stage'
import TrailerModal from './TrailerModal'

type Mood = 'light' | 'tense' | 'dark' | 'wonder' | 'any'
type Step = 'type' | 'time' | 'mood' | 'result'
type Why = 'list' | 'taste' | null
type Pick = { item: Item; details: Details; why: Why }

/** The genres behind a mood, in the numbers the server uses; films and series have different ones. */
const GENRES: Record<MediaType, Record<Exclude<Mood, 'any'>, number[]>> = {
  movie: { light: [35, 10751], tense: [53, 28, 80], dark: [27, 9648, 80], wonder: [878, 14, 12] },
  tv: { light: [35, 10751], tense: [10759, 80], dark: [9648, 80], wonder: [10765, 16] },
}
const MOODS: Mood[] = ['light', 'tense', 'dark', 'wonder', 'any']
/** Minutes; null is "any length". */
const TIMES = [90, 120, null] as const
/** Titles looked up at the same time, and how many of the viewer's own are tried before the big catalogue. */
const BATCH = 5
const OWN_MAX = 20
/** Pages of the catalogue tried before the answer is "nothing left". */
const PAGES = 3

const keyOf = (i: { type: MediaType; id: number }) => `${i.type}-${i.id}`

function shuffled<T>(list: T[]): T[] {
  const a = [...list]
  for (let n = a.length - 1; n > 0; n--) {
    const m = Math.floor(Math.random() * (n + 1))
    ;[a[n], a[m]] = [a[m]!, a[n]!]
  }
  return a
}

type Ask = { type: MediaType; max: number | null; mood: Mood }

/** First title of the list that fits the answers; its details say how long it is and what it is about. */
async function firstFit(qc: QueryClient, list: { item: Item; why: Why }[], ask: Ask): Promise<Pick | null> {
  const wanted = ask.mood === 'any' ? null : GENRES[ask.type][ask.mood]
  for (let n = 0; n < list.length; n += BATCH) {
    const batch = await Promise.all(
      list.slice(n, n + BATCH).map(async ({ item, why }) => {
        const details = await qc
          .fetchQuery({ queryKey: ['title', item.type, item.id], queryFn: () => api.title(item.type, item.id), staleTime: 10 * 60_000 })
          .catch(() => null)
        return details && { item, details, why }
      }),
    )
    const hit = batch.find((p) => {
      if (!p || isUpcoming(p.details.facts?.release_date ?? null)) return false
      if (ask.max !== null && !(p.details.runtime && p.details.runtime <= ask.max)) return false
      return !wanted || p.details.genres.some((g) => wanted.includes(g.id))
    })
    if (hit) return hit
  }
  return null
}

/** One page of the catalogue for the answers. An older server without the finder still has its plain lists. */
async function catalogue(ask: Ask): Promise<Item[]> {
  const genres = ask.mood === 'any' ? [] : GENRES[ask.type][ask.mood]
  const genre = genres[Math.floor(Math.random() * genres.length)]
  const page = 1 + Math.floor(Math.random() * 3)
  try {
    const q = { genres: genre ? [genre] : undefined, runtimeMax: ask.max ?? undefined, ratingMin: 6.5 }
    const r = await extra.discover(ask.type, { ...q, page })
    if (r.results.length > 0 || page === 1) return r.results
    return (await extra.discover(ask.type, { ...q, page: 1 })).results
  } catch {
    return (await api.list(ask.type, 'popular', page, genre ?? null)).results
  }
}

/** Where the suggestion comes from: the watchlist and the recommendations first, then the catalogue. */
function useSuggestion(ask: Ask | null, round: number) {
  const qc = useQueryClient()
  const reco = useRecommendations()
  const list = useWatchlist()
  const watching = useContinue()
  const history = useQuery({ queryKey: ['history', 'stats'], queryFn: () => api.historyStats(), staleTime: 10_000 })
  const shown = useRef(new Set<string>())
  const ready = !reco.isPending && !list.isPending && !watching.isPending && !history.isPending
  return useQuery({
    queryKey: ['what-to-watch', ask, round],
    enabled: !!ask && ready,
    staleTime: Infinity,
    gcTime: 0,
    retry: false,
    refetchOnWindowFocus: false,
    // "something else" keeps the title on show until the next one is there; new answers start empty
    placeholderData: (old, q) => (JSON.stringify(q?.queryKey[1]) === JSON.stringify(ask) ? old : undefined),
    queryFn: async (): Promise<Pick | null> => {
      if (!ask) return null
      const out = new Set(shown.current)
      history.data?.entries.forEach((e) => out.add(keyOf(e.item)))
      watching.data?.forEach((e) => out.add(keyOf(e.item)))
      const fresh = (i: Item) => {
        const k = keyOf(i)
        if (i.type !== ask.type || !i.backdrop || out.has(k)) return false
        out.add(k)
        return true
      }
      const own = shuffled([
        ...(list.data ?? []).filter(fresh).map((item) => ({ item, why: 'list' as const })),
        ...(reco.data?.rows.flatMap((r) => r.items) ?? []).filter(fresh).map((item) => ({ item, why: 'taste' as const })),
      ]).slice(0, OWN_MAX)
      let pick = await firstFit(qc, own, ask)
      for (let n = 0; !pick && n < PAGES; n++)
        pick = await firstFit(qc, shuffled((await catalogue(ask)).filter(fresh)).map((item) => ({ item, why: null })), ask)
      // everything that fits was shown already: the next try may start over
      if (pick) shown.current.add(keyOf(pick.item))
      else shown.current.clear()
      return pick
    },
  })
}

/** "What to watch?": up to three questions, then exactly one suggestion. A window on a PC, the whole screen on a phone. */
export default function WhatToWatch({ onClose, type: given }: { onClose: () => void; type?: MediaType }) {
  const { t } = useI18n()
  const ref = useRef<HTMLDialogElement>(null)
  const head = useRef<HTMLHeadingElement>(null)
  const closeRef = useRef(onClose)
  closeRef.current = onClose
  const [type, setType] = useState<MediaType | null>(given ?? null)
  const [max, setMax] = useState<number | null>(null)
  const [mood, setMood] = useState<Mood | null>(null)
  const after = (ty: MediaType): Step => (ty === 'movie' ? 'time' : 'mood')
  const [step, setStep] = useState<Step>(given ? after(given) : 'type')
  const [round, setRound] = useState(0)
  const [trailer, setTrailer] = useState<{ key: string; title: string } | null>(null)

  useEffect(() => {
    const d = ref.current
    if (!d) return
    d.showModal()
    const release = pushBack(() => closeRef.current())
    return () => {
      release()
      d.close()
    }
  }, [])
  useEffect(() => head.current?.focus(), [step])

  const ask = step === 'result' && type && mood ? { type, max: type === 'movie' ? max : null, mood } : null
  const found = useSuggestion(ask, round)

  // series have no reliable episode length: they get two questions instead of three
  const steps: Step[] = type === 'tv' ? ['type', 'mood'] : ['type', 'time', 'mood']
  const at = steps.indexOf(step)
  const back = () => setStep(step === 'result' ? 'mood' : (steps[at - 1] ?? 'type'))
  const timeLabel = (m: number | null) => (m === null ? t('start.timeAny') : m === 90 ? t('start.time90') : t('start.time120'))
  const moodLabel = (m: Mood) => t(`start.mood.${m}`)
  const heading = step === 'type' ? t('start.askType') : step === 'time' ? t('start.askTime') : step === 'mood' ? t('start.askMood') : t('start.pick')
  const pick = found.data
  const waiting = found.isPending || found.isPlaceholderData

  return createPortal(
    <>
      <dialog
        ref={ref}
        className={`wtw${step === 'result' ? ' is-result' : ''}`}
        aria-labelledby="wtw-title"
        onClose={() => closeRef.current()}
        onClick={(e) => {
          if (e.target === e.currentTarget) onClose()
        }}
      >
        <div className="wtw-box">
          <header className="wtw-head">
            {step !== 'type' && (
              <button type="button" className="icon-btn" onClick={back} aria-label={t('start.back')} title={t('start.back')}>
                <Icon name="left" size={20} />
              </button>
            )}
            <p className="wtw-at">
              {step === 'result' && type && mood
                ? [typeLabel(type), type === 'movie' && max !== null ? timeLabel(max) : null, mood === 'any' ? null : moodLabel(mood)].filter(Boolean).join(' · ')
                : t('start.question', { n: at + 1, all: steps.length })}
            </p>
            <button type="button" className="icon-btn wtw-close" onClick={onClose} aria-label={t('start.close')} title={t('start.close')}>
              <Icon name="close" size={20} />
            </button>
          </header>

          {step !== 'result' && (
            <div className="wtw-ask" key={step}>
              <h2 id="wtw-title" ref={head} tabIndex={-1}>
                {heading}
              </h2>
              <div className={`wtw-tiles is-${step}`}>
                {step === 'type' &&
                  (['movie', 'tv'] as const).map((ty) => (
                    <button
                      key={ty}
                      type="button"
                      className={`wtw-tile${type === ty ? ' is-on' : ''}`}
                      onClick={() => {
                        setType(ty)
                        setStep(after(ty))
                      }}
                    >
                      <Icon name={ty === 'movie' ? 'film' : 'tv'} size={30} />
                      <b>{typeLabel(ty)}</b>
                    </button>
                  ))}
                {step === 'time' &&
                  TIMES.map((m) => (
                    <button
                      key={String(m)}
                      type="button"
                      className="wtw-tile"
                      onClick={() => {
                        setMax(m)
                        setStep('mood')
                      }}
                    >
                      <b>{timeLabel(m)}</b>
                    </button>
                  ))}
                {step === 'mood' &&
                  MOODS.map((m) => (
                    <button
                      key={m}
                      type="button"
                      className={`wtw-tile${mood === m ? ' is-on' : ''}`}
                      onClick={() => {
                        setMood(m)
                        setRound((r) => r + 1)
                        setStep('result')
                      }}
                    >
                      <b>{moodLabel(m)}</b>
                      <span>{t(`start.moodHint.${m}`)}</span>
                    </button>
                  ))}
              </div>
            </div>
          )}

          {step === 'result' && (
            <div className="wtw-result" aria-live="polite" aria-busy={waiting}>
              {pick ? (
                <>
                  <div className="wtw-art" key={keyOf(pick.item)}>
                    {pick.item.backdrop && <StageImg src={pick.item.backdrop} eager />}
                  </div>
                  <div className="wtw-info">
                    {pick.why && <p className="wtw-why">{t(pick.why === 'list' ? 'start.whyList' : 'start.whyTaste')}</p>}
                    <h2 id="wtw-title" ref={head} tabIndex={-1}>
                      <Link to={titlePath(pick.item)} onClick={onClose}>
                        {pick.item.title}
                      </Link>
                    </h2>
                    <p className="wtw-facts">
                      {pick.item.year && <span>{pick.item.year}</span>}
                      {pick.details.runtime ? <span>{formatRuntime(pick.details.runtime)}</span> : null}
                      {formatRating(pick.item.rating) && (
                        <span className="wtw-star">
                          <Icon name="star" size={14} solid />
                          {formatRating(pick.item.rating)}
                        </span>
                      )}
                      <span>{pick.details.genres.slice(0, 2).map((g) => g.name).join(', ')}</span>
                    </p>
                    <p className="wtw-text">{pick.details.overview || pick.item.overview}</p>
                    <div className="wtw-acts">
                      <Link to={playStartPath(pick.item)} className="btn btn-primary btn-lg" onClick={onClose}>
                        <Icon name="play" size={18} />
                        {t('common.play')}
                      </Link>
                      {pick.details.trailer_youtube_key && (
                        <button
                          type="button"
                          className="btn btn-glass btn-lg"
                          onClick={() => setTrailer({ key: pick.details.trailer_youtube_key!, title: pick.item.title })}
                        >
                          <Icon name="film" size={18} />
                          {t('detail.trailer')}
                        </button>
                      )}
                      <SaveButton key={keyOf(pick.item)} item={pick.item} />
                      <button type="button" className="btn btn-glass btn-lg wtw-next" disabled={waiting} onClick={() => setRound((r) => r + 1)}>
                        <Icon name="refresh" size={18} />
                        {t('start.other')}
                      </button>
                    </div>
                  </div>
                </>
              ) : (
                <div className="wtw-note">
                  <h2 id="wtw-title" ref={head} tabIndex={-1}>
                    {waiting ? t('start.searching') : found.isError ? t('start.failed') : t('start.nothing')}
                  </h2>
                  {!waiting && (
                    <>
                      <p>{found.isError ? t('start.failedHint') : t('start.nothingHint')}</p>
                      <div className="wtw-acts">
                        <button type="button" className="btn btn-primary btn-lg" onClick={() => (found.isError ? setRound((r) => r + 1) : setStep('type'))}>
                          {found.isError ? t('start.again') : t('start.change')}
                        </button>
                      </div>
                    </>
                  )}
                </div>
              )}
            </div>
          )}
        </div>
      </dialog>
      {trailer && <TrailerModal youtubeKey={trailer.key} title={trailer.title} onClose={() => setTrailer(null)} />}
    </>,
    document.body,
  )
}

/** The way in from the head of a row. */
export function WhatToWatchButton() {
  const { t } = useI18n()
  const [open, setOpen] = useState(false)
  return (
    <>
      <button type="button" className="wtw-open" onClick={() => setOpen(true)} aria-haspopup="dialog">
        {t('start.what')}
      </button>
      {open && <WhatToWatch onClose={() => setOpen(false)} />}
    </>
  )
}

/** The way in further down the page: a band that already asks the first question. */
export function WhatToWatchStrip() {
  const { t } = useI18n()
  const [open, setOpen] = useState<MediaType | null>(null)
  return (
    <section className="wtw-strip" aria-label={t('start.what')}>
      <div>
        <h2 className="row-title">{t('start.what')}</h2>
        <p>{t('start.whatLine')}</p>
      </div>
      <div className="wtw-strip-acts">
        {(['movie', 'tv'] as const).map((ty) => (
          <button key={ty} type="button" className="btn btn-glass btn-lg" onClick={() => setOpen(ty)} aria-haspopup="dialog">
            <Icon name={ty === 'movie' ? 'film' : 'tv'} size={18} />
            {typeLabel(ty)}
          </button>
        ))}
      </div>
      {open && <WhatToWatch type={open} onClose={() => setOpen(null)} />}
    </section>
  )
}
