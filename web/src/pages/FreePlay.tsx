import { useQuery, useQueryClient } from '@tanstack/react-query'
import { useMemo, useRef, useState } from 'react'
import { Link, useLocation, useNavigate, useParams } from 'react-router'
import { channelName, mainVersions, versionKey } from '../components/free/channels'
import { forgetPosition, readPosition, savePosition } from '../components/free/positions'
import FreeCard, { episodeLabel, FreeFacts, freePath, siteOf, type FreeState } from '../components/free/FreeCard'
import Icon from '../components/Icon'
import VideoPlayer from '../components/player/VideoPlayer'
import Row from '../components/Row'
import { EmptyState, PageLoader } from '../components/States'
import { useI18n } from '../i18n'
import { api, ApiError, titlePath } from '../lib/api'
import { errorText } from '../lib/errors'
import { extra, type FreeHit, type FreeKind } from '../lib/extra'
import { formatDate } from '../lib/format'
import { invalidateWatching, useProgress } from '../lib/progress'
import { cardTilt } from '../lib/tilt'
import { useTitle } from '../lib/title'

const FRESH = 30 * 60_000

function Site({ hit, className }: { hit: FreeHit | undefined; className: string }) {
  const { t } = useI18n()
  const url = siteOf(hit)
  if (!url) return null
  return (
    <a className={className} href={url} target="_blank" rel="noreferrer noopener">
      <Icon name="globe" size={18} />
      {t('frei.site')}
    </a>
  )
}

/** Why it does not play, in one sentence, with the way to the broadcaster. */
function Failed({ error, hit, others, onOther, onRetry }: { error: unknown; hit?: FreeHit; others: FreeHit[]; onOther: (h: FreeHit) => void; onRetry: () => void }) {
  const { t } = useI18n()
  const status = error instanceof ApiError ? error.status : -1
  const gone = status === 404 || status === 410
  const blocked = status === 403 || status === 451 || (error instanceof ApiError && error.code === 'not_here')
  const [title, text] = gone
    ? [hit ? t('frei.goneNamed', { title: hit.title }) : t('frei.gone'), t('frei.goneText')]
    : blocked
      ? [hit ? t('frei.blockedNamed', { title: hit.title }) : t('frei.blocked'), t('frei.blockedText')]
      : [t(status === 0 ? 'frei.offline' : 'frei.failed'), errorText(error)]
  const site = siteOf(hit)
  return (
    <div className="fr-failed">
      <EmptyState title={title} text={text} icon="warn">
        <Site hit={hit} className="btn btn-primary btn-play" />
        {others.map((h) => (
          <button key={h.id} type="button" className="btn btn-glass" onClick={() => onOther(h)}>
            <Icon name="play" size={18} />
            {t('frei.other')}
            <span className="btn-note">{[channelName(h.channel), h.note && t(`frei.note.${h.note}`), h.age && t('frei.age', { age: h.age })].filter(Boolean).join(', ')}</span>
          </button>
        ))}
        {!gone && !blocked && (
          <button type="button" className={`btn ${site ? 'btn-glass' : 'btn-primary btn-play'}`} onClick={onRetry}>
            <Icon name="refresh" size={18} />
            {t('err.retry')}
          </button>
        )}
        <Link to="/mediathek" className="btn btn-glass">
          {t('frei.toLibrary')}
        </Link>
      </EmptyState>
    </div>
  )
}

function Play({ id }: { id: string }) {
  const { t } = useI18n()
  const qc = useQueryClient()
  const navigate = useNavigate()
  const from = (useLocation().state ?? {}) as FreeState
  const open = useQuery({
    queryKey: ['free', 'open', id],
    queryFn: () => extra.freeOpen(id),
    staleTime: Infinity,
    gcTime: 0,
    retry: false,
    refetchOnWindowFocus: false,
  })
  const hit = open.data?.hit ?? from.hit
  // right after a start the PC may not know yet which title this is; the page before often did
  const item = hit?.item ?? from.hit?.item ?? null
  const isTv = item?.type === 'tv'
  const s = hit?.season ?? 0
  const e = hit?.episode ?? 0
  const kind: FreeKind = from.kind ?? (isTv ? 'serie' : 'film')
  useTitle(hit?.title ?? t('frei.title'))

  const progress = useProgress(item?.type ?? 'movie', item?.id ?? 0, item !== null)
  const row = progress.data?.find((r) => (isTv ? r.season === s && r.episode === e : true))
  // the PC keeps the progress of known titles, this device that of all others
  const synced = item !== null && (!isTv || e > 0)
  const [local] = useState(() => readPosition(id))
  // watched here before the title was known: that spot is the newer one
  const savedStart = local || (synced && row && !row.finished && row.position >= 5 ? row.position : 0)
  const resumed = useRef<number | null>(null)
  const at = useRef(from.at ?? 0)
  const [hintDone, setHintDone] = useState(false)

  // the address of a stream may run out during a long pause: ask once more, but not in a loop
  const renewed = useRef(0)
  const [lost, setLost] = useState(false)
  const renew = () => {
    if (Date.now() - renewed.current < 60_000) return setLost(true)
    renewed.current = Date.now()
    void open.refetch()
  }

  // everything else is looked up only once the film runs, or when it does not: then another version may
  const ready = open.isSuccess || open.isError
  const twins = useQuery({
    queryKey: ['free', 'browse-one', kind, hit?.title],
    queryFn: () => extra.freeBrowse(kind, { q: hit?.title }),
    enabled: ready && !!hit?.title,
    staleTime: FRESH,
    retry: false,
  })
  const known = useQuery({
    queryKey: ['free', 'title', item?.type, item?.id, s, e],
    queryFn: () => extra.free(item?.type ?? 'movie', item?.id ?? 0, isTv ? s : undefined, isTv ? e : undefined),
    enabled: ready && item !== null && (!isTv || e > 0),
    staleTime: FRESH,
    retry: false,
  })
  const series = useQuery({
    queryKey: ['free', 'browse-one', kind, hit?.topic],
    queryFn: () => extra.freeBrowse(kind, { q: hit?.topic }),
    enabled: ready && !!hit?.topic,
    staleTime: FRESH,
    retry: false,
  })

  const versions = useMemo(() => {
    if (!hit) return []
    const key = versionKey(hit)
    const seen = new Set<string>()
    return [hit, ...(known.data?.results ?? []), ...(twins.data?.results ?? [])]
      .filter((h) => h.id === hit.id || (h.channel === hit.channel && versionKey(h) === key))
      .filter((h) => {
        const k = h.note ?? 'normal'
        return seen.has(k) ? false : !!seen.add(k)
      })
      .sort((a, b) => Number(a.note !== null) - Number(b.note !== null))
  }, [hit, known.data, twins.data])

  /** The same film at another broadcaster or in another version, those without an age limit first. */
  const others = useMemo(() => {
    if (!hit) return []
    const key = versionKey(hit)
    const seen = new Set([hit.id])
    return [...(known.data?.results ?? []), ...(twins.data?.results ?? []).filter((h) => versionKey(h) === key || (item !== null && h.item?.id === item.id && h.season === hit.season && h.episode === hit.episode))]
      .filter((h) => !seen.has(h.id) && !!seen.add(h.id))
      .sort((a, b) => (a.age ?? 0) - (b.age ?? 0) || Number(a.note !== null) - Number(b.note !== null))
      .slice(0, 2)
  }, [hit, item, known.data, twins.data])

  const more = useMemo(() => {
    if (!hit) return []
    const key = versionKey(hit)
    const same = mainVersions(series.data?.results ?? []).filter((h) => h.topic === hit.topic && versionKey(h) !== key)
    // episodes in their order, starting after this one
    if (hit.season === null || hit.episode === null) return same.slice(0, 16)
    const pos = (h: FreeHit) => (h.season ?? 0) * 1000 + (h.episode ?? 0)
    const here = pos(hit)
    same.sort((a, b) => pos(a) - pos(b))
    return [...same.filter((h) => pos(h) > here), ...same.filter((h) => pos(h) < here)].slice(0, 16)
  }, [hit, series.data])
  const following = more.find((h) => hit?.episode != null && h.season === hit.season && h.episode === hit.episode + 1)

  const failed = open.isError ? open.error : lost ? new ApiError(410, '') : null
  if (failed)
    return (
      <Failed
        error={failed}
        hit={hit}
        others={others}
        onOther={(h) => void navigate(freePath(h.id), { replace: true, state: { hit: h, kind, at: at.current } satisfies FreeState })}
        onRetry={() => {
          setLost(false)
          void open.refetch()
        }}
      />
    )
  if (!open.data || !hit || (item !== null && !progress.isFetched && !progress.isError)) return <PageLoader />

  const ep = episodeLabel(hit, t)
  const show = ep && hit.topic ? hit.topic : null
  const date = formatDate(hit.date)
  const text = hit.description || item?.overview
  const site = siteOf(hit)
  const start = at.current || savedStart
  resumed.current ??= at.current > 0 ? 0 : savedStart
  const onSave =
    item && synced
      ? (position: number, duration: number) => {
          api
            .progressPut(item.type, item.id, s, e, { position, duration, item })
            .then(() => {
              forgetPosition(id)
              return invalidateWatching(qc, item.type, item.id)
            })
            .catch(() => undefined)
        }
      : (position: number, duration: number) => savePosition(id, position, duration)

  return (
    <div className="player-page fr-play">
      <div className="player-top">
        <Link
          to="/mediathek"
          className="back-link"
          aria-label={t('player.back')}
          title={t('player.back')}
          onClick={(ev) => {
            if (((window.history.state as { idx?: number } | null)?.idx ?? 0) > 0) {
              ev.preventDefault()
              void navigate(-1)
            }
          }}
        >
          <Icon name="left" size={18} />
        </Link>
        <div className="player-heading">
          <h1 className="player-title">{show ?? hit.title}</h1>
          {ep && <p className="player-ep">{show ? `${ep}: ${hit.title}` : ep}</p>}
        </div>
      </div>
      <div className="stage has-video">
        <VideoPlayer
          key={open.data.stream_id}
          streamId={open.data.stream_id}
          kind={open.data.kind}
          variants={[]}
          title={show ?? hit.title}
          subtitle={ep ? (show ? `${ep}: ${hit.title}` : ep) : channelName(hit.channel)}
          artwork={item?.backdrop ?? item?.poster}
          startAt={start}
          onTime={(x) => (at.current = x)}
          onSeek={(x) => (at.current = x)}
          onExpired={renew}
          backTo="/mediathek"
          onSave={onSave}
          resumeHint={(!hintDone && resumed.current) || undefined}
          onHintDone={() => setHintDone(true)}
          captions={open.data.subtitle_url ? { url: open.data.subtitle_url, lang: 'de' } : undefined}
          media={item && synced ? (isTv ? { type: 'tv', id: item.id, s, e } : { type: 'movie', id: item.id }) : undefined}
          fallback={site ? { label: t('frei.site'), run: () => window.open(site, '_blank', 'noopener,noreferrer') } : undefined}
          next={
            following && {
              label: episodeLabel(following, t) ?? following.title,
              name: following.title,
              still: following.item?.backdrop,
              go: () => void navigate(freePath(following.id), { replace: true, state: { hit: following, kind } satisfies FreeState }),
            }
          }
        />
      </div>

      <div className="fr-about">
        <div className="fr-about-main">
          <FreeFacts hit={hit} rating />
          {text && <p className="fr-about-text">{text}</p>}
          {date && <p className="fr-about-date">{t(hit.source === 'archive' ? 'frei.published' : 'frei.aired', { date })}</p>}
        </div>
        <div className="fr-about-side">
          {versions.length > 1 && (
            <div className="fr-versions" role="group" aria-label={t('frei.versions')}>
              <h2 className="fr-about-sub">{t('frei.versions')}</h2>
              {versions.map((v) => (
                <button
                  key={v.id}
                  type="button"
                  aria-pressed={v.id === hit.id}
                  onClick={() => {
                    if (v.id !== hit.id) void navigate(freePath(v.id), { replace: true, state: { hit: v, kind, at: at.current } satisfies FreeState })
                  }}
                >
                  {v.note ? t(`frei.note.${v.note}`) : t('frei.normal')}
                  {v.id === hit.id && <Icon name="check" size={18} />}
                </button>
              ))}
            </div>
          )}
          <Site hit={hit} className="fr-link" />
          {item && (
            <Link to={titlePath(item)} className="fr-link">
              <Icon name="info" size={18} />
              {t('common.details')}
            </Link>
          )}
        </div>
      </div>

      {more.length > 0 && (
        <div className="shelves fr-more" ref={cardTilt}>
          <Row title={t('frei.moreOf', { topic: hit.topic })} look="wide">
            {more.map((h) => (
              <FreeCard key={h.id} hit={h} kind={kind} inShow />
            ))}
          </Row>
        </div>
      )}
    </div>
  )
}

/** Plays one entry of the media library at once: no source search, the broadcaster's own stream. */
export default function FreePlay() {
  const { id = '' } = useParams()
  return <Play key={id} id={id} />
}
