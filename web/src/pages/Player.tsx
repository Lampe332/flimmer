import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Link, useLocation, useNavigate, useParams, useSearchParams } from 'react-router'
import { useTorrentFilter } from '../components/TorrentFilters'
import EpisodeList from '../components/EpisodeList'
import NoSources from '../components/NoSources'
import Icon from '../components/Icon'
import PersonPanel, { initials, usePersonOpener } from '../components/PersonPanel'
import PosterCard from '../components/PosterCard'
import SourceCard from '../components/player/ScanPanel'
import type { SourceItem, TorrentGroup } from '../components/player/SourceList'
import { DeckContext, type Deck } from '../components/player/phone/deck'
import TorrentStage from '../components/player/TorrentStage'
import VideoPlayer from '../components/player/VideoPlayer'
import LikeButton from '../components/LikeButton'
import NowInfo, { RelatedList } from '../components/player/NowInfo'
import SaveButton from '../components/SaveButton'
import SeasonTabs from '../components/SeasonTabs'
import { ErrorState, Flicker, PageLoader } from '../components/States'
import {
  api,
  ApiError,
  playPath,
  titlePath,
  isMediaType,
  type Details,
  type MediaType,
  type Scan,
  type ScanResult,
  type Settings,
} from '../lib/api'
import { IS_ANDROID_APP } from '../lib/platform'
import { useI18n } from '../i18n'
import { useCoarse, usePhonePlayer } from '../lib/platform'
import { getPrefs } from '../lib/prefs'
import { formatDate, formatHeight, formatRating, formatRuntime, isUpcoming } from '../lib/format'
import { otherSources, startSpeed, torrentBeatsProvider } from '../lib/pick'
import { rankSources, useNoAds } from '../components/player/rank'
import {
  rankTorrents,
  refreshTorrents,
  searchInSteps,
  torrentApi,
  torrentHasLang,
  torrentPlayPath,
  useTorrents,
  type NextFile,
  type PlayInfo,
  type StartBody,
  type TorrentMedia,
  type TorrentResult,
} from '../lib/torrents'

/** Router state when "next episode" stays inside a season pack: play that file of that torrent. */
type PackState = { pack?: { hash: string; file: number; s: number; e: number } }
import { clearPlaying, reportPlaying } from '../lib/nowPlaying'
import { invalidateWatching, neighbour, resumeTarget, useProgress, type Ep } from '../lib/progress'
import { useTitle } from '../lib/title'
import NotFound from './NotFound'

const TrailerModal = lazy(() => import('../components/TrailerModal'))

/** Server defaults, used until the saved settings have loaded. */
const DEFAULTS: Settings = { filter: { min_height: 0, audio_lang: 'any', sort: 'quality' }, prefetch_minutes: 10, parallel: 10 }
const NO_SCAN: Scan = { state: 'unavailable', started_at: null, finished_at: null, results: [] }
/** The server checks every active provider within about this many seconds (scan.rs, SCAN_LIMIT); the pick follows. */
const SCAN_S = 20
/** Fallback should the scan state hang: playback starts with the best source found so far after this many seconds. */
const LATE_S = 25
/** Open player views per scan in this window: leaving one must not stop a scan another view of the same title shows. */
const viewers = new Map<string, number>()

/**
 * "Vollbild beim Abspielen": the browser only allows fullscreen shortly after a click, and the stream is often
 * ready later. So the page goes fullscreen right when the player opens (the click on "Abspielen") and leaves it
 * with the player.
 */
function useAutoFullscreen() {
  useEffect(() => {
    if (!getPrefs().autoFullscreen || document.fullscreenElement) return
    const html = document.documentElement
    let mine = false
    void html
      .requestFullscreen?.()
      .then(() => (mine = true))
      .catch(() => undefined)
    return () => {
      if (mine && document.fullscreenElement === html) void document.exitFullscreen().catch(() => undefined)
    }
  }, [])
}

export default function Player() {
  useAutoFullscreen()
  const { type, id: idRaw } = useParams()
  const [params] = useSearchParams()
  const id = Number(idRaw)
  if (!isMediaType(type) || !Number.isInteger(id) || id <= 0) return <NotFound />
  // Season 0 (specials) is a real season: only a missing or broken value falls back to 1.
  const sRaw = params.get('s')?.trim() ? Math.floor(Number(params.get('s'))) : NaN
  const s = Number.isFinite(sRaw) && sRaw >= 0 ? sRaw : 1
  const e = Math.max(1, Math.floor(Number(params.get('e'))) || 1)
  // The shell stays when the episode changes: it is what goes fullscreen, so fullscreen survives the switch.
  return (
    <div className="player-shell">
      {type === 'tv' && !params.has('s') ? <ResumeSeries id={id} /> : <PlayerView key={`${type}-${id}-${s}-${e}`} type={type} id={id} s={s} e={e} />}
    </div>
  )
}

/** "Play via torrent" in the stage card when no provider stream is there. */
function TorrentStart({ r, onPlay, quiet }: { r: TorrentResult; onPlay: () => void; quiet?: boolean }) {
  const { t } = useI18n()
  // No bare seeder count: the same words as in the torrent rows, nothing in between.
  const speed = startSpeed(r.seeders, r.seeders_unknown)
  return (
    <button type="button" className={quiet ? 'btn btn-glass' : 'btn btn-primary'} onClick={onPlay}>
      <Icon name="play" size={16} />
      {t('quelle.torrentStart')}
      <span className="btn-note">
        {[formatHeight(r.release.height), speed && t(speed === 'fast' ? 'tor.fastStart' : 'tor.slowStart')]
          .filter(Boolean)
          .join(' · ')}
      </span>
    </button>
  )
}

/** "Starts in n s": the countdown ticks in here, so the page around it is not drawn again every second. */
function FoundText({ since }: { since: number }) {
  const { t } = useI18n()
  const [, tick] = useState(0)
  useEffect(() => {
    const timer = setInterval(() => tick((n) => n + 1), 1000)
    return () => clearInterval(timer)
  }, [])
  return <>{t('player.foundText', { n: Math.max(1, SCAN_S - Math.floor((Date.now() - since) / 1000)) })}</>
}

/** `/play/tv/:id` without an episode: continue where you left off, else start with the first episode. */
function ResumeSeries({ id }: { id: number }) {
  const navigate = useNavigate()
  const details = useQuery({ queryKey: ['title', 'tv', id], queryFn: () => api.title('tv', id) })
  const progress = useProgress('tv', id)
  const ready = !!details.data && (progress.isFetched || progress.isError)
  useEffect(() => {
    if (!ready || !details.data) return
    const seasons = details.data.seasons
    const to = resumeTarget(progress.data ?? [], seasons)
    // Specials (season 0) are extras: a series starts with its first regular season.
    const first = seasons.find((x) => x.season_number >= 1) ?? seasons[0]
    void navigate(playPath('tv', id, to?.s ?? first?.season_number ?? 1, to?.e ?? 1), { replace: true })
  }, [ready, details.data, progress.data, id, navigate])
  if (details.error) return <ErrorState error={details.error} onRetry={() => void details.refetch()} />
  return <PageLoader />
}

function PlayerView({ type, id, s, e }: { type: MediaType; id: number; s: number; e: number }) {
  const qc = useQueryClient()
  const navigate = useNavigate()
  const isTv = type === 'tv'

  const [manual, setManual] = useState<string | null>(null)
  const [locked, setLocked] = useState<string | null>(null)
  const [dead, setDead] = useState<ReadonlySet<string>>(new Set())
  const [viewSeason, setViewSeason] = useState(s)
  const [trailer, setTrailer] = useState(false)
  const resume = useRef(0)
  /** Playback really ran (the clock moved): from then on the automatic choice no longer swaps the source. */
  const played = useRef(false)
  const firstT = useRef<number | null>(null)
  const onTime = (t: number) => {
    resume.current = t
    if (firstT.current === null) firstT.current = t
    else if (!played.current && Math.abs(t - firstT.current) > 0.5) {
      played.current = true
    }
  }
  /** The source on stage is gone: its successor has not played yet, so the automatic choice may upgrade again. */
  const unplayed = () => {
    played.current = false
    firstT.current = null
  }
  const [hintDone, setHintDone] = useState(false)
  // the stream on stage stalls: the source card says so and points at the other sources
  const [slow, setSlow] = useState(false)
  const retried = useRef(new Set<string>())
  // A hand-picked source whose link expired is checked again; it comes back on stage once a new link is there.
  const retryPick = useRef<{ key: string; old: string | null } | null>(null)
  // Name of a hand-picked source that failed for good: the card says so instead of switching silently.
  const [fellBack, setFellBack] = useState<string | null>(null)
  const { t } = useI18n()
  const openPerson = usePersonOpener()

  const details = useQuery({ queryKey: ['title', type, id], queryFn: () => api.title(type, id) })
  const season = useQuery({ queryKey: ['season', id, s], queryFn: () => api.season(id, s), enabled: isTv })
  const caps = useQuery({ queryKey: ['caps'], queryFn: api.caps, staleTime: 60_000, retry: false })
  const saved = useQuery({ queryKey: ['settings'], queryFn: api.settings, staleTime: Infinity, retry: false })
  const progress = useProgress(type, id)
  const sniffer = caps.data?.sniffer === true
  // A finished download of this title is the first way to watch, in the browser and in the app.
  const local = useQuery({
    queryKey: ['local-file', type, id, isTv ? s : undefined, isTv ? e : undefined],
    queryFn: () => torrentApi.local(type, id, s, e),
    enabled: caps.isFetched,
    retry: false,
  })
  const localFile = local.data?.completed ? local.data : undefined
  const localChecked = local.isFetched || local.isError
  const settings = saved.data ?? DEFAULTS

  // ---- scan: start it (app only), then poll while it runs ----
  const scanKey = useMemo(() => ['scan', type, id, s, e] as const, [type, id, s, e])
  const start = useMutation({
    // Always every active provider: the scan does not halt at a target height, the pick waits for all of them.
    mutationFn: (opts: { force?: boolean; provider?: string; watchlyServer?: string; all?: boolean }) =>
      api.scanStart(type, id, s, e, { force: opts.force, provider: opts.provider, watchlyServer: opts.watchlyServer }),
    onMutate: () => qc.cancelQueries({ queryKey: scanKey }),
    onSuccess: async (data) => {
      await qc.cancelQueries({ queryKey: scanKey })
      qc.setQueryData(scanKey, data)
    },
  })
  const startScan = start.mutate
  // "Alle anzeigen" on a halted or stopped scan: the providers left are checked too.
  const more = useMutation({
    mutationFn: () => api.scanMore(type, id, s, e, true),
    onSuccess: async (data) => {
      await qc.cancelQueries({ queryKey: scanKey })
      qc.setQueryData(scanKey, data)
    },
  })
  const scanAll = more.mutate
  useEffect(() => {
    if (sniffer) startScan({})
  }, [sniffer, startScan])

  const scanQ = useQuery({
    queryKey: scanKey,
    queryFn: () => api.scan(type, id, s, e),
    enabled: caps.isFetched && (!sniffer || start.isSuccess || start.isError),
    refetchInterval: (q) => (q.state.data?.state === 'running' ? 1000 : false),
    staleTime: 0,
    gcTime: 0,
    retry: false,
  })
  // A server without the scan API (older build) behaves like one without a sniffer.
  const scanMissing = scanQ.error instanceof ApiError && scanQ.error.status === 404
  const scan: Scan | undefined = scanQ.data ?? (scanMissing ? NO_SCAN : undefined)
  // Flimmer ships without sources: no stream extension means an empty scan; the card leads to the marketplace instead.
  const providers = useQuery({ queryKey: ['providers'], queryFn: api.providers, retry: false, staleTime: 60_000 })
  const noStream = !!scan?.no_sources || providers.data?.length === 0
  const scanError = scanQ.error && !scanMissing ? scanQ.error : start.error

  // "Neu suchen": a row checked before stays as it was until its provider is through again, so the list keeps its
  // rows and height while the new scan runs; each provider's new result replaces its row when it arrives.
  const lastDone = useRef<ReadonlyMap<string, ScanResult>>(new Map())
  const results: ScanResult[] = useMemo(() => {
    const now = scan?.results ?? []
    const open = (r: ScanResult) => r.status === 'pending' || r.status === 'running'
    const rescanning = scan?.state === 'running'
    if (!rescanning && now.length > 0) lastDone.current = new Map(now.map((r) => [r.provider_id, r]))
    return now.map((fresh) => {
      const before = rescanning && open(fresh) ? lastDone.current.get(fresh.provider_id) : undefined
      const r = before && !open(before) ? before : fresh
      return dead.has(r.provider_id) ? { ...r, status: 'error', error_code: 'expired', stream_id: null } : r
    })
  }, [scan, dead])
  const shownScan = useMemo(() => (scan ? { ...scan, results } : undefined), [scan, results])
  const noAds = useNoAds()
  const ranked = useMemo(() => rankSources(results, settings.filter, noAds), [results, settings.filter, noAds])
  const running = scan?.state === 'running' || start.isPending
  const settled = !!scan && !running

  // ---- a scan stops when the page is left ----
  const runningRef = useRef(running)
  runningRef.current = running
  useEffect(() => {
    // Only the app starts scans (a browser or a paired phone only reads them), so only the app stops them: a view
    // elsewhere cannot take the scan away. In this window the count of open views of the same scan decides, checked
    // a moment later, so a view that is built again right away (same title, same episode) keeps its scan.
    if (!sniffer) return
    const key = scanKey.join('/')
    viewers.set(key, (viewers.get(key) ?? 0) + 1)
    // A reload or a closed window runs no cleanup: without this the old scan keeps the sniffer busy for its full
    // time and the next title's scan waits behind it.
    const gone = (ev: PageTransitionEvent) => {
      if (!ev.persisted && runningRef.current) void api.scanCancel(type, id, s, e).catch(() => undefined)
    }
    window.addEventListener('pagehide', gone)
    return () => {
      window.removeEventListener('pagehide', gone)
      viewers.set(key, (viewers.get(key) ?? 1) - 1)
      if (!runningRef.current) return
      setTimeout(() => {
        if (!viewers.get(key)) void api.scanCancel(type, id, s, e).catch(() => undefined)
      }, 300)
    }
  }, [sniffer, scanKey, type, id, s, e])
  const best = ranked[0]
  const chosen = manual ?? locked
  const found = chosen ? results.find((r) => r.provider_id === chosen && r.status === 'ok' && r.stream_id) : undefined
  // Once the film runs, its source stays on stage as it is: a new scan or a changed setting does not rebuild the player.
  const held = useRef<ScanResult | null>(null)
  if (held.current && held.current.provider_id !== chosen) held.current = null
  const switching = retryPick.current?.key === 'watchly' && found?.provider_id === 'watchly' && found.stream_id !== retryPick.current.old
  if (found && (switching || !played.current || held.current?.provider_id !== found.provider_id)) held.current = found
  // A new scan re-checks the held provider (pending/running, no stream yet): keep its stream on stage meanwhile,
  // or the stage flips between card and video and the page jumps.
  const recheck = chosen ? results.find((r) => r.provider_id === chosen) : undefined
  const rechecks = !!recheck && (recheck.status === 'pending' || recheck.status === 'running')
  const active =
    chosen && held.current?.provider_id === chosen && (found || played.current || rechecks) ? held.current : undefined

  // ---- torrents: searched in parallel with the scan, a second group in the panel ----
  // The filter bar's choice (saved as the user's default) goes to the server, which counts the facets.
  const tf = useTorrentFilter()
  const tfKey = tf.params.toString()
  const torQ = useQuery({
    queryKey: ['torrents-for', type, id, s, e, tfKey],
    // First hits after about 3 s (the sources that answered), the rest replaces them when every source is through.
    queryFn: ({ queryKey }) =>
      searchInSteps(
        (p) => torrentApi.forTitle(type, id, s, e, p),
        new URLSearchParams(tfKey),
        (part) => qc.setQueryData(queryKey, part),
      ),
    staleTime: 5 * 60_000,
    retry: false,
    placeholderData: keepPreviousData,
  })
  const torList = useTorrents()
  const vpn = torList.data?.vpn
  const torrents = useMemo(
    () => rankTorrents(torQ.data?.results ?? [], settings.filter).filter((r) => !dead.has(`t:${r.infohash}`)),
    [torQ.data, settings.filter, dead],
  )
  const bestTorrent = torrents[0]
  // A playing torrent stays on stage even when a new filter hides it from the list.
  const pinned = useRef<TorrentResult | null>(null)
  const listedActive = chosen?.startsWith('t:') ? torrents.find((r) => `t:${r.infohash}` === chosen) : undefined
  if (listedActive) pinned.current = listedActive
  const activeTorrent = listedActive ?? (pinned.current && `t:${pinned.current.infohash}` === chosen ? pinned.current : undefined)
  // Next episode inside the season pack that plays now (from /playinfo), and a pack file handed over by that step.
  const location = useLocation()
  const packArrived = (location.state as PackState | null)?.pack
  const pack = packArrived && isTv && packArrived.s === s && packArrived.e === e && !manual ? packArrived : undefined
  const [packNext, setPackNext] = useState<{ hash: string; from: number; next: NextFile } | null>(null)
  const onPlayInfo = (hash: string) => (p: PlayInfo) =>
    setPackNext(p.next_file?.season && p.next_file.episode ? { hash, from: p.file, next: p.next_file } : null)
  const activeKey = active?.provider_id ?? (activeTorrent ? chosen : undefined)
  // The rule itself lives in lib/pick.ts (torrentBeatsProvider): providers first, a torrent only when it clearly wins.
  const torrentWins =
    vpn?.route !== 'none' &&
    torrentBeatsProvider(
      best,
      bestTorrent && {
        height: bestTorrent.release.height,
        seeders: bestTorrent.seeders,
        belowMin: bestTorrent.below_min,
        cam: bestTorrent.release.cam,
        hasLang: torrentHasLang(bestTorrent.release, settings.filter.audio_lang),
      },
      settings.filter,
    )
  // A torrent never starts on its own (it opens the VPN tunnel and writes to disk): it stays a button, also when it wins.
  const autoId = best?.provider_id
  /** What the callbacks handed to the card read when they are called (they keep their identity). */
  const live = useRef({ autoId, activeKey, state: scan?.state })
  live.current = { autoId, activeKey, state: scan?.state }

  // Automatic choice: once the scan is through (every active provider, about SCAN_S on the server) the best source by
  // real picture quality starts (components/player/rank.ts); LATE_S is only a fallback should the scan hang.
  // A better find while the scan still runs replaces it until the picture moves. Manual choice always wins.
  const [early, setEarly] = useState(false)
  const runSince = useRef(Date.now())
  useEffect(() => {
    setEarly(false)
    if (!running) return
    runSince.current = Date.now()
    const t = setTimeout(() => setEarly(true), LATE_S * 1000)
    return () => clearTimeout(t)
  }, [running, scanKey])
  useEffect(() => {
    if (manual?.startsWith('t:') && activeTorrent) return
    if (!settled && !early) return
    // In the app a finished download goes first: wait for that check before a stream is picked.
    if (sniffer && !chosen && (!localChecked || localFile)) return
    if (chosen && !activeKey) {
      setManual(null)
      setLocked(null)
    } else if (!chosen && autoId) {
      setLocked(autoId)
    } else if (!manual && running && autoId && locked && autoId !== locked && !played.current) {
      // once the picture runs, a better find no longer replaces it (that reloaded the player mid-film)
      setLocked(autoId)
    }
  }, [settled, early, running, chosen, activeKey, activeTorrent, autoId, manual, locked, sniffer, localChecked, localFile])

  // App, direct call of /play with a finished download: play the file on disk (as the title page does).
  const localTo = sniffer && localFile && !chosen && !pack ? torrentPlayPath(localFile.torrent_id, localFile.file) : undefined
  useEffect(() => {
    if (localTo) void navigate(localTo, { replace: true })
  }, [localTo, navigate])

  // Back to the automatic choice without an empty render in between: the same source keeps its player.
  const onAuto = useCallback(() => {
    retryPick.current = null
    setFellBack(null)
    setManual(null)
    setLocked(live.current.autoId ?? null)
  }, [])
  const onRescan = useCallback(() => {
    if (!(played.current && live.current.activeKey)) {
      setManual(null)
      setLocked(null)
    }
    startScan({ force: true })
  }, [startScan])
  // "Alle anzeigen": a halted or stopped scan goes on with the providers that are not through; what is checked stays.
  const onScanAll = useCallback(() => {
    if (live.current.state === 'paused' || live.current.state === 'cancelled') scanAll()
    else startScan({ all: true })
  }, [scanAll, startScan])

  const nameOf = (key: string) => scan?.results.find((x) => x.provider_id === key)?.name ?? key
  // The playing source broke for good: drop it, the automatic choice then takes the next best one.
  const onFailed = () => {
    const key = activeKey
    if (!key) return
    held.current = null
    unplayed()
    setDead((old) => new Set(old).add(key))
    if (manual) setFellBack(nameOf(key))
    retryPick.current = null
    setManual(null)
    setLocked(null)
  }
  const others = useMemo(
    () =>
      otherSources(
        ranked,
        torrents.map((r) => r.infohash),
        activeKey,
      ),
    [ranked, torrents, activeKey],
  )

  const media = (r: TorrentResult): TorrentMedia => ({
    type,
    id,
    title: d?.title ?? r.release.title,
    year: d?.year ?? undefined,
    season: isTv ? s : undefined,
    episode: isTv ? e : undefined,
  })
  const startBody = (r: TorrentResult, mode: 'stream' | 'download'): StartBody => ({
    magnet: r.magnet,
    trackers: r.trackers,
    name: r.name,
    mode,
    file_index: r.file_index ?? undefined,
    media: media(r),
  })
  const download = useMutation({
    mutationFn: (r: TorrentResult) => torrentApi.start(startBody(r, 'download')),
    onSuccess: () => refreshTorrents(qc),
  })
  const listed = useMemo(() => new Set(torList.data?.torrents.filter((x) => x.mode === 'download').map((x) => x.id) ?? []), [torList.data])
  const known = useMemo(() => new Map((torList.data?.torrents ?? []).map((x) => [x.id, x])), [torList.data])
  const fallback =
    others > 0
      ? { label: t('player.otherSource'), run: onFailed }
      : sniffer
        ? {
            label: t('player.rescan'),
            run: () => {
              held.current = null
              unplayed()
              setDead(new Set())
              setManual(null)
              setLocked(null)
              startScan({ force: true })
            },
          }
        : undefined

  const onExpired = () => {
    const provider = active?.provider_id
    if (!provider) return
    // Refused before the first picture: the link is no good for this title, so the next source starts at once
    // (a re-check of the same provider took seconds and failed the same way). Only a link that ran and then
    // expired mid-film is fetched again.
    const ran = played.current
    held.current = null
    unplayed()
    const picked = manual === provider
    setManual(null)
    setLocked(null)
    if (sniffer && ran && !retried.current.has(provider)) {
      retried.current.add(provider)
      retryPick.current = picked ? { key: provider, old: active?.stream_id ?? null } : null
      startScan({ force: true, provider })
    } else {
      retryPick.current = null
      if (picked) setFellBack(nameOf(provider))
      setDead((old) => new Set(old).add(provider))
    }
  }
  // The re-check of a hand-picked source: a fresh link puts it back on stage, a miss says so on the card.
  useEffect(() => {
    const want = retryPick.current
    const r = want && scan?.results.find((x) => x.provider_id === want.key)
    if (!want || !r) return
    if (r.error_code === 'watchly_unavailable' && r.status === 'ok') {
      retryPick.current = null
      return
    }
    if (r.status === 'ok' && r.stream_id && r.stream_id !== want.old) {
      retryPick.current = null
      if (want.key === 'watchly') unplayed()
      setManual(want.key)
    } else if (r.status !== 'ok' && !(['pending', 'running', 'queued'] as string[]).includes(r.status) && scan?.state !== 'running') {
      retryPick.current = null
      setFellBack(r.name)
    }
  }, [scan])
  const pick = useCallback((key: string) => {
    retryPick.current = null
    setFellBack(null)
    setManual(key)
  }, [])

  const d = details.data
  useTitle(d?.title)
  const episode = season.data?.episodes.find((x) => x.episode_number === e)
  const seasons = d?.seasons ?? []
  // Under the picture: phones keep their own short text; with a mouse the lists stand to the right of it.
  const phoneInfo = usePhonePlayer()
  const coarsePointer = useCoarse()
  const split = !phoneInfo && !coarsePointer
  const epsBox = useRef<HTMLDivElement>(null)
  const next = isTv ? neighbour(seasons, { s, e }, 1) : null
  const prev = isTv ? neighbour(seasons, { s, e }, -1) : null
  const nextSeason = useQuery({
    queryKey: ['season', id, next?.s],
    queryFn: () => api.season(id, next?.s ?? 1),
    enabled: isTv && !!next && next.s !== s,
  })
  const nextEp = next ? (next.s === s ? season.data : nextSeason.data)?.episodes.find((x) => x.episode_number === next.e) : undefined
  const nextPlayable = next && !isUpcoming(nextEp?.air_date ?? null) ? next : null

  // Resume from the saved position unless that movie/episode was finished; the setting starts it a little earlier.
  const epsReady = !!season.data && split
  useEffect(() => {
    const box = epsBox.current
    if (!box || !epsReady) return
    // Only the list's own box moves, never the page.
    const row = viewSeason === s ? box.querySelector<HTMLElement>('.is-current') : null
    box.scrollTop = row ? row.getBoundingClientRect().top - box.getBoundingClientRect().top + box.scrollTop - 90 : 0
  }, [epsReady, viewSeason, s, e])
  const savedPos = progress.data?.find((r) => (isTv ? r.season === s && r.episode === e : true))
  // "Hier weiterschauen" brings the other device's position; an old history entry does not count.
  const handoff = useMemo(() => {
    const st = location.state as { at?: number; ts?: number } | null
    return st?.at && st.ts && Date.now() - st.ts < 60_000 ? st.at : null
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [location.key])
  const savedStart = handoff !== null ? handoff : savedPos && !savedPos.finished && savedPos.position >= 5 ? Math.max(0, savedPos.position - getPrefs().resumeBack) : 0
  const progressReady = progress.isFetched || progress.isError
  // After the player's own last save, which runs while it closes.
  useEffect(() => () => void window.setTimeout(clearPlaying), [])
  const onSave = (position: number, duration: number, paused: boolean) => {
    if (!d) return
    reportPlaying({ type, id, season: s, episode: e, title: d.title, poster: d.poster, position, duration, paused })
    api
      .progressPut(type, id, s, e, { position, duration, item: d, episode_name: episode?.name ?? null, still: episode?.still ?? null })
      .then(() => invalidateWatching(qc, type, id))
      .catch(() => undefined)
  }
  const go = (to: Ep) => navigate(playPath('tv', id, to.s, to.e), { replace: true })

  // what the touch controls offer beyond the video itself: episodes, sources, and their place under the upright picture
  const coarse = useCoarse()
  const [slot, setSlot] = useState<HTMLElement | null>(null)
  const goRef = useRef(go)
  goRef.current = go
  const deck = useMemo<Deck>(
    () => ({
      show: isTv && seasons.length > 0 ? { id, seasons, s, e, go: (to) => void goRef.current(to) } : undefined,
      sources: ranked.filter((r) => r.stream_id).map((r) => ({ key: r.provider_id, label: r.name, hint: formatHeight(r.max_height) || undefined })),
      source: activeKey ?? undefined,
      manual: manual !== null,
      pickSource: pick,
      autoSource: onAuto,
      slot,
    }),
    [isTv, id, seasons, s, e, ranked, activeKey, manual, pick, onAuto, slot],
  )
  const epLabel = isTv ? t('player.episodeLabel', { s, e }) : undefined
  const checked = results.filter((r) => r.status !== 'pending' && r.status !== 'running').length

  // What the card "Quelle" names: the source on stage, with the key the choice is kept under.
  const playing = useMemo<SourceItem | null>(
    () =>
      active
        ? { key: active.provider_id, kind: 'stream', r: active }
        : activeTorrent
          ? { key: `t:${activeTorrent.infohash}`, kind: 'torrent', r: activeTorrent }
          : null,
    [active, activeTorrent],
  )
  // One object for the card, new only when a part of it changed: the card and its list skip the other renders.
  const downloadNow = download.mutate
  const downloading = download.isPending ? (download.variables?.infohash ?? null) : null
  const group = useMemo<TorrentGroup>(
    () => ({
      results: torrents,
      data: torQ.data,
      // sources that have not answered yet: hits are shown, the list still says that it searches
      loading: torQ.isPending || torQ.data?.complete === false,
      busy: torQ.isPlaceholderData,
      filter: tf.filter,
      mode: tf.mode,
      onFilter: tf.setFilter,
      onMode: tf.setMode,
      known,
      error: torQ.error,
      vpn,
      listed,
      onDownload: (r) => downloadNow(r),
      downloading,
      downloadError: download.error,
    }),
    [torrents, torQ.data, torQ.isPending, torQ.isPlaceholderData, torQ.error, tf.filter, tf.mode, tf.setFilter, tf.setMode, known, vpn, listed, downloadNow, downloading, download.error],
  )

  const nowButtons = (d: Details) => (
    <>
      <SaveButton item={d} />
      {!phoneInfo && <LikeButton item={d} />}
      {d.trailer_youtube_key && (
        <button type="button" className="btn btn-glass btn-lg" onClick={() => setTrailer(true)}>
          <Icon name="film" size={18} />
          {t('player.trailer')}
        </button>
      )}
      <Link to={titlePath({ type, id })} className="btn btn-glass btn-lg">
        <Icon name="info" size={18} />
        {t('player.details')}
      </Link>
    </>
  )

  const watchly = results.find((r) => r.provider_id === 'watchly')
  const changeServer = (watchlyServer: string) => {
    if (running || !watchly) return
    retryPick.current = { key: 'watchly', old: watchly.stream_id }
    setDead((old) => new Set([...old].filter((id) => id !== 'watchly')))
    startScan({ force: true, provider: 'watchly', watchlyServer })
  }
  const sourceCard = (
    <>
      {sniffer && watchly?.watchly_servers?.length ? (
        <label className="watchly-server">
          Watchly
          <select aria-label="Watchly Server" disabled={running} value={watchly.watchly_active}
            onChange={(event) => changeServer(event.target.value)}>
            {watchly.watchly_servers.map((server) => <option key={server}>{server}</option>)}
          </select>
        </label>
      ) : null}
      {!running && watchly?.error_code === 'watchly_unavailable' && (
        <p className="field-hint" role="status">{t('player.watchlyUnavailable')}</p>
      )}
      <SourceCard
        sniffer={sniffer}
        scan={shownScan}
        loading={!scan && !scanError}
        filter={settings.filter}
        playing={playing}
        manual={manual !== null}
        fellBack={fellBack}
        onPick={pick}
        slow={slow}
        onAuto={onAuto}
        onRescan={onRescan}
        onScanAll={onScanAll}
        torrents={group}
      />
    </>
  )
  const episodeList = isTv && d && seasons.length > 0 && (
    <section className="detail-section" aria-label={t('player.pickEpisode')}>
      <div className="section-head">
        <h2 className="row-title">{t('player.episodes')}</h2>
        <SeasonTabs seasons={seasons} value={viewSeason} onChange={setViewSeason} />
      </div>
      <div className="now-eps" ref={epsBox}>
        <EpisodeList tvId={id} season={viewSeason} current={viewSeason === s ? e : undefined} compact series={d} />
      </div>
    </section>
  )

  return (
    <DeckContext.Provider value={deck}>
    <div className={`player-page pdeck${isTv ? ' is-tv' : ''}${split ? ' is-split' : ''}`}>
      <div className="player-glow" aria-hidden="true">
        {d?.backdrop && <img src={d.backdrop} alt="" />}
      </div>
      <div className="player-top">
        <Link
          to={titlePath({ type, id })}
          className="back-link"
          aria-label={t('player.back')}
          title={t('player.back')}
          onClick={(ev) => {
            // Came here from inside Flimmer: go back to exactly that page (and its scroll position).
            if (((window.history.state as { idx?: number } | null)?.idx ?? 0) > 0) {
              ev.preventDefault()
              void navigate(-1)
            }
          }}
        >
          <Icon name="left" size={18} />
        </Link>
        <div className="player-heading">
          <h1 className="player-title">{d ? d.title : 'Flimmer'}</h1>
          {isTv && (
            <p className="player-ep">
              {epLabel}
              {episode?.name && <span className="player-ep-name">{episode.name}</span>}
            </p>
          )}
        </div>
      </div>

      <div className="player-layout">
        <div className="player-main">
          <div className={`stage${active || activeTorrent || pack ? ' has-video' : ''}`}>
            {(pack || activeTorrent) && progressReady ? (
              <TorrentStage
                media={isTv ? { type, id, s, e } : { type, id }}
                key={pack ? `${pack.hash}-${pack.file}` : activeTorrent?.infohash}
                hash={pack?.hash ?? activeTorrent?.infohash ?? ''}
                startBody={pack ? { infohash: pack.hash } : activeTorrent && startBody(activeTorrent, 'stream')}
                file={pack ? pack.file : (activeTorrent?.file_index ?? undefined)}
                title={d?.title ?? activeTorrent?.release.title ?? ''}
                backTo={`/titel/${type}/${id}`}
                subtitle={isTv ? [t('player.epShort', { s, e }), episode?.name].filter(Boolean).join(' · ') : undefined}
                startAt={resume.current || savedStart}
                onTime={onTime}
                onSave={onSave}
                onInfo={onPlayInfo(pack?.hash ?? activeTorrent?.infohash ?? '')}
                resumeHint={!hintDone && savedStart > 0 ? savedStart : undefined}
                onHintDone={() => setHintDone(true)}
                fallback={fallback}
                other={others > 0 ? { label: t('quelle.other'), run: onFailed } : undefined}
                onCancel={manual ? onAuto : () => void navigate(-1)}
                backdrop={d?.backdrop}
                episodes={isTv && seasons.length > 0 ? { tvId: id, seasons, s, e, onPick: (ps, pe) => go({ s: ps, e: pe }) } : undefined}
                next={
                  packNext?.next.season && packNext.next.episode
                    ? {
                        // Next episode from the same season pack: no new search, the file is already in the torrent.
                        label: t('player.episodeLabel', { s: packNext.next.season, e: packNext.next.episode }),
                        name: nextPlayable && packNext.next.season === nextPlayable.s && packNext.next.episode === nextPlayable.e ? nextEp?.name : undefined,
                        still: nextPlayable && packNext.next.season === nextPlayable.s && packNext.next.episode === nextPlayable.e ? nextEp?.still : undefined,
                        go: () => {
                          const { hash, from, next: n } = packNext
                          void torrentApi.next(hash, from).catch(() => undefined)
                          void navigate(playPath('tv', id, n.season ?? s, n.episode ?? e), {
                            replace: true,
                            state: { pack: { hash, file: n.file, s: n.season ?? s, e: n.episode ?? e } } satisfies PackState,
                          })
                        },
                      }
                    : nextPlayable
                      ? {
                          label: t('player.episodeLabel', { s: nextPlayable.s, e: nextPlayable.e }),
                          name: nextEp?.name,
                          still: nextEp?.still,
                          go: () => go(nextPlayable),
                        }
                      : undefined
                }
              />
            ) : active?.stream_id && progressReady ? (
              <VideoPlayer
                key={active.stream_id}
                media={isTv ? { type, id, s, e } : { type, id }}
                streamId={active.stream_id}
                sourceKey={active.provider_id}
                watchlyCaption={active.watchly_caption}
                kind={active.kind}
                variants={active.variants}
                title={d?.title ?? ''}
                artwork={d?.poster ?? d?.backdrop ?? null}
                backTo={`/titel/${type}/${id}`}
                episodes={isTv && seasons.length > 0 ? { tvId: id, seasons, s, e, onPick: (ps, pe) => go({ s: ps, e: pe }) } : undefined}
                subtitle={isTv ? [t('player.epShort', { s, e }), episode?.name].filter(Boolean).join(' · ') : undefined}
                startAt={resume.current || savedStart}
                onTime={onTime}
                onSeek={(at) => (resume.current = at)}
                onExpired={onExpired}
                onSlow={setSlow}
                onSave={onSave}
                resumeHint={!hintDone && savedStart > 0 ? savedStart : undefined}
                onHintDone={() => setHintDone(true)}
                fallback={fallback}
                next={
                  nextPlayable
                    ? {
                        label: t('player.episodeLabel', { s: nextPlayable.s, e: nextPlayable.e }),
                        name: nextEp?.name,
                        still: nextEp?.still,
                        go: () => go(nextPlayable),
                      }
                    : undefined
                }
              />
            ) : (
              <>
                {d?.backdrop && <img className="stage-backdrop" src={d.backdrop} alt="" />}
                <div className="stage-card" role="status">
                  {scanError ? (
                    <ErrorState error={scanError} sources onRetry={() => (sniffer ? startScan({}) : void scanQ.refetch())} />
                  ) : !scan || !caps.isFetched ? (
                    sniffer ? (
                      // the scan is being started: the card already says what happens, not just a bare spinner
                      <>
                        <Flicker size={52} />
                        <h2>{t('quelle.searching')}</h2>
                        <p>{t('player.loadingSources')}</p>
                      </>
                    ) : (
                      <Flicker size={52} label={t('player.loadingSources')} />
                    )
                  ) : running ? (
                    <>
                      <Flicker size={52} />
                      <h2>{t('quelle.searching')}</h2>
                      <p>
                        {best
                          ? <FoundText since={runSince.current} />
                          : early
                            ? t('player.earlyText')
                            : t('player.searchingText')}
                      </p>
                      {results.length > 0 && <p className="srcc-count">{t('quelle.checked', { n: checked, total: results.length })}</p>}
                      {results.length > 0 && (
                        <span
                          className="scan-meter"
                          role="progressbar"
                          aria-label={t('player.meter')}
                          aria-valuemin={0}
                          aria-valuemax={results.length}
                          aria-valuenow={checked}
                          aria-valuetext={t('quelle.checked', { n: checked, total: results.length })}
                        >
                          <span style={{ transform: `scaleX(${checked / results.length})` }} />
                        </span>
                      )}
                      {best && (
                        <button type="button" className="btn btn-primary" onClick={() => setLocked(best.provider_id)}>
                          <Icon name="play" size={16} />
                          {t('quelle.startNow')}
                          {formatHeight(best.max_height) && <span className="btn-note">{formatHeight(best.max_height)}</span>}
                        </button>
                      )}
                      {best && torrentWins && bestTorrent && (
                        <TorrentStart r={bestTorrent} quiet onPlay={() => setManual(`t:${bestTorrent.infohash}`)} />
                      )}
                    </>
                  ) : !sniffer ? (
                    <>
                      <h2>{localFile ? t('player.localTitle') : t('player.appOnly')}</h2>
                      <p>{localFile ? t('player.localText') : bestTorrent ? t('tor.browserText') : t('player.appOnlySave')}</p>
                      {localFile && (
                        <Link to={torrentPlayPath(localFile.torrent_id, localFile.file)} className="btn btn-primary">
                          <Icon name="play" size={16} />
                          {t('player.playDownloaded')}
                        </Link>
                      )}
                      {bestTorrent ? (
                        <TorrentStart r={bestTorrent} quiet={!!localFile} onPlay={() => setManual(`t:${bestTorrent.infohash}`)} />
                      ) : localFile ? null : (
                        <>
                        {d && <SaveButton item={d} />}
                        <Link to={titlePath({ type, id })} className="btn btn-glass">
                          <Icon name="left" size={16} />
                          {t('player.backToTitle')}
                        </Link>
                        </>
                      )}
                    </>
                  ) : !chosen && autoId ? (
                    // a source is found and picked in the next effect: no "none" card flash in between
                    <Flicker size={52} label={t('player.loadingSources')} />
                  ) : coarse && noStream && !bestTorrent ? (
                    <>
                      <h2>{t('hplayer.noSource')}</h2>
                      <p>{t('hplayer.noSourceText')}</p>
                      <Link to="/einstellungen/erweiterungen?tab=market" className="btn btn-primary">
                        {t('hplayer.noSourceGo')}
                      </Link>
                    </>
                  ) : noStream && !bestTorrent ? (
                    <>
                      <NoSources kind="stream" />
                      <Link to={titlePath({ type, id })} className="btn btn-glass">
                        <Icon name="left" size={16} />
                        {t('player.backToTitle')}
                      </Link>
                    </>
                  ) : (
                    <>
                      <h2>{bestTorrent ? t('quelle.noStream') : t('quelle.none')}</h2>
                      <p>{bestTorrent ? t('quelle.noStreamText') : coarse ? t('hplayer.noneText') : results.length > 0 ? t('player.noneShort') : t('player.noProviders')}</p>
                      {bestTorrent && <TorrentStart r={bestTorrent} onPlay={() => setManual(`t:${bestTorrent.infohash}`)} />}
                      <button
                        type="button"
                        className={`btn ${bestTorrent ? 'btn-glass' : 'btn-primary'}`}
                        onClick={() => startScan({ force: true })}
                      >
                        <Icon name="refresh" size={16} />
                        {t('quelle.again')}
                      </button>
                      {!bestTorrent && !coarse && (
                        <Link to={titlePath({ type, id })} className="btn btn-glass">
                          <Icon name="left" size={16} />
                          {t('player.backToTitle')}
                        </Link>
                      )}
                    </>
                  )}
                </div>
              </>
            )}
          </div>
          <div className="deck-actions" ref={setSlot} />

          {isTv && (
            <div className="ep-nav">
              <button type="button" className="btn btn-glass" disabled={!prev} onClick={() => prev && go(prev)}>
                <Icon name="left" size={16} />
                {t('player.prevEpisode')}
              </button>
              <button type="button" className="btn btn-glass" disabled={!nextPlayable} onClick={() => nextPlayable && go(nextPlayable)}>
                {t('player.nextEpisode')}
                <Icon name="right" size={16} />
              </button>
            </div>
          )}

          <section className="now-info">
            {/* only where it helps: a browser, and the source on stage has no working stand-in or stalls */}
            {caps.isFetched && !sniffer && !IS_ANDROID_APP && active && (slow || results.filter((r) => r.status === 'ok').length < 2) && (
              <p className="stage-note">{t('player.browserHint')}</p>
            )}
            {details.error ? null : d ? (
              <>
                {phoneInfo ? (
                  <>
                    {isTv && (
                      <h2 className="now-ep">
                        {episode ? `${e}. ${episode.name}` : t('player.episodeN', { e })}
                        {episode?.air_date && <span className="now-date">{formatDate(episode.air_date)}</span>}
                      </h2>
                    )}
                    {!isTv && <h2 className="now-ep">{d.title}</h2>}
                    {!isTv && d.tagline && <p className="now-tagline">{d.tagline}</p>}
                    <p className="now-overview">{(isTv && episode?.overview) || d.overview}</p>
                    {!isTv && (d.runtime || d.genres.length > 0) && (
                      <ul className="now-facts">
                        {d.year ? <li>{d.year}</li> : null}
                        {formatRating(d.rating) && (
                          <li className="now-rating">
                            <Icon name="star" size={13} />
                            {formatRating(d.rating)}
                          </li>
                        )}
                        {d.runtime ? <li>{formatRuntime(d.runtime)}</li> : null}
                        {d.genres.slice(0, 4).map((g) => (
                          <li key={g.id}>{g.name}</li>
                        ))}
                      </ul>
                    )}
                    {!isTv && d.facts?.directors?.length ? (
                      <p className="now-crew">
                        <span>{t('detail.crewDirector')}</span> {d.facts.directors.slice(0, 2).join(', ')}
                      </p>
                    ) : null}
                    <div className="now-actions">{nowButtons(d)}</div>
                  </>
                ) : (
                  <NowInfo
                    d={d}
                    ep={isTv ? { s, e, episode } : undefined}
                    actions={nowButtons(d)}
                  />
                )}
                {trailer && d.trailer_youtube_key && (
                  <Suspense fallback={null}>
                    <TrailerModal youtubeKey={d.trailer_youtube_key} title={d.title} onClose={() => setTrailer(false)} />
                  </Suspense>
                )}
              </>
            ) : (
              <>
                <div className="skel skel-title" />
                <div className="skel skel-line" />
              </>
            )}
          </section>

          {!isTv && d && (d.cast.length > 0 || (!split && d.recommendations.length > 0)) && (
            <section className="now-more">
              {d.cast.length > 0 && (
                <div className="now-block">
                  <h2 className="now-h">{t('detail.cast')}</h2>
                  <ul className="now-cast">
                    {d.cast.slice(0, 8).map((c) => {
                      const body = (
                        <>
                          {c.profile ? (
                            <img src={c.profile} alt="" loading="lazy" decoding="async" />
                          ) : (
                            <span className="now-cast-ph" aria-hidden="true">
                              {initials(c.name)}
                            </span>
                          )}
                          <span className="now-cast-name">{c.name}</span>
                          {c.character && <span className="now-cast-role">{c.character}</span>}
                        </>
                      )
                      return (
                        <li key={`${c.id ?? c.name}-${c.character}`}>
                          {c.id ? (
                            <button
                              type="button"
                              className="now-cast-btn"
                              aria-label={t('person.open', { name: c.name })}
                              onClick={(e) => openPerson(c.id!, e.currentTarget)}
                            >
                              {body}
                            </button>
                          ) : (
                            body
                          )}
                        </li>
                      )
                    })}
                  </ul>
                  <PersonPanel />
                </div>
              )}
              {!split && d.recommendations.length > 0 && (
                <div className="now-block">
                  <h2 className="now-h">{t('detail.recommendations')}</h2>
                  <div className="now-recs">
                    {d.recommendations.slice(0, 12).map((i) => (
                      <PosterCard key={`${i.type}-${i.id}`} item={i} />
                    ))}
                  </div>
                </div>
              )}
            </section>
          )}
        </div>

        {split ? (
          <aside className="now-side">
            {sourceCard}
            {!isTv && d && d.recommendations.length > 0 && (
              <section>
                <h2 className="now-h">{t('detail.recommendations')}</h2>
                <RelatedList items={d.recommendations.slice(0, 8)} />
              </section>
            )}
            {episodeList}
          </aside>
        ) : (
          sourceCard
        )}
      </div>

      {!split && episodeList}
    </div>
    </DeckContext.Provider>
  )
}
