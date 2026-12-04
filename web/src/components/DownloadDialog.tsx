import { useEffect, useId, useRef, useState } from 'react'
import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Link } from 'react-router'
import { useI18n } from '../i18n'
import { api, type Details } from '../lib/api'
import { formatHeight } from '../lib/format'
import { useIsPhone } from '../lib/platform'
import { audioChips, formatBytes, rankTorrents, refreshTorrents, torrentApi, useTorrents, type TorrentResult } from '../lib/torrents'
import Icon from './Icon'
import NoSources from './NoSources'
import { startSpeed } from '../lib/pick'
import Sheet from './Sheet'
import { activeCount, FilterBar, FilterEmpty, useTorrentFilter } from './TorrentFilters'
import { VpnNotice } from './Torrents'

const DEFAULT_FILTER = { min_height: 0, audio_lang: 'any', sort: 'quality' } as const
const PAGE = 12

type Props = { d: Details; season?: number; onClose: () => void }

/** "Herunterladen" on the title page: torrents of the movie, or season packs of the chosen season. */
export default function DownloadDialog({ d, season, onClose }: Props) {
  const { t } = useI18n()
  const phone = useIsPhone()
  const tv = d.type === 'tv'
  const s = season ?? 1
  const title = tv ? t('dl.dialogSeason', { title: d.title, n: s }) : t('dl.dialogMovie', { title: d.title })
  const body = <Versions d={d} s={s} />
  return phone ? (
    <PhoneSheet title={title} onClose={onClose}>
      {body}
    </PhoneSheet>
  ) : (
    <DesktopDialog title={title} onClose={onClose}>
      {body}
    </DesktopDialog>
  )
}

type FrameProps = { title: string; onClose: () => void; children: React.ReactNode }

function DesktopDialog({ title, onClose, children }: FrameProps) {
  const { t } = useI18n()
  const ref = useRef<HTMLDialogElement>(null)
  // No close() on cleanup: StrictMode runs effect, cleanup, effect, and a close in between fires `onClose`
  // and takes the dialog away again. Unmounting removes the element from the top layer anyway.
  useEffect(() => {
    const el = ref.current
    if (el && !el.open) el.showModal()
  }, [])
  return (
    <dialog
      ref={ref}
      className="modal modal-files"
      aria-labelledby="dl-dialog-title"
      onClose={onClose}
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose()
      }}
    >
      <div className="modal-head">
        <h2 id="dl-dialog-title">{title}</h2>
        <button type="button" className="icon-btn" onClick={onClose} aria-label={t('lan.pairClose')}>
          <Icon name="close" size={18} />
        </button>
      </div>
      {children}
    </dialog>
  )
}

function PhoneSheet({ title, onClose, children }: FrameProps) {
  const [open, setOpen] = useState(true)
  const timer = useRef(0)
  useEffect(() => () => window.clearTimeout(timer.current), [])
  // The sheet slides out first, then the parent drops it.
  const close = () => {
    setOpen(false)
    timer.current = window.setTimeout(onClose, 220)
  }
  return (
    <Sheet open={open} onClose={close} title={title} className="dl-sheet">
      {children}
    </Sheet>
  )
}

const cleanName = (name: string) => name.replace(/[._]+/g, ' ').trim()

function Facts({ r }: { r: TorrentResult }) {
  const { t } = useI18n()
  const chips = audioChips(r.release)
  const speed = startSpeed(r.seeders, r.seeders_unknown)
  return (
    <span className="dl-facts">
      <span className="dl-facts-top">
        <span className="fact fact-quality">{formatHeight(r.release.height) ?? t('scan.unknownQuality')}</span>
        <span className="trow-num">{formatBytes(r.size)}</span>
        {speed && <span className={'trow-speed is-' + speed}>{t(speed === 'fast' ? 'tor.fastStart' : 'tor.slowStart')}</span>}
        {chips.map((c) => (
          <span key={c.label} className={`chip-s${c.strong ? ' is-lang' : ''}`}>
            {c.label}
          </span>
        ))}
      </span>
      <span className="dl-facts-name">{cleanName(r.name)}</span>
    </span>
  )
}

function Versions({ d, s }: { d: Details; s: number }) {
  const { t } = useI18n()
  const qc = useQueryClient()
  const listId = useId()
  const tv = d.type === 'tv'
  const tf = useTorrentFilter()
  const key = tf.params.toString()
  const found = useQuery({
    queryKey: ['torrents-for', d.type, d.id, s, 1, key],
    queryFn: () => torrentApi.forTitle(d.type, d.id, s, 1, new URLSearchParams(key)),
    staleTime: 5 * 60_000,
    retry: false,
    placeholderData: keepPreviousData,
  })
  const settings = useQuery({ queryKey: ['settings'], queryFn: api.settings, staleTime: Infinity, retry: false })
  const filter = settings.data?.filter ?? DEFAULT_FILTER
  const list = useTorrents()
  const [sent, setSent] = useState<string[]>([])
  const [others, setOthers] = useState(false)
  const [limit, setLimit] = useState(PAGE)
  const results = rankTorrents(found.data?.results ?? [], filter).filter((r) => !tv || r.release.pack)
  const best = results[0]
  const rest = results.slice(1)
  const start = useMutation({
    mutationFn: (r: TorrentResult) =>
      torrentApi.start({
        magnet: r.magnet,
        trackers: r.trackers,
        name: r.name,
        mode: 'download',
        // A pack without an episode in `media`: the server takes every video of the season.
        media: { type: d.type, id: d.id, title: d.title, year: d.year ?? undefined, season: tv ? s : undefined },
      }),
    onSuccess: (_res, r) => {
      setSent((x) => [...x, r.infohash])
      refreshTorrents(qc)
    },
  })
  const stateOf = (r: TorrentResult): 'done' | 'loading' | null => {
    const hit = list.data?.torrents.find((x) => x.id === r.infohash)
    if (hit) return hit.state === 'completed' ? 'done' : 'loading'
    if (sent.includes(r.infohash) || (start.isPending && start.variables?.infohash === r.infohash)) return 'loading'
    return null
  }
  const status = (state: 'done' | 'loading') => (
    <span className="dl-state" role="status">
      <Icon name={state === 'done' ? 'check' : 'download'} size={15} stroke={2.2} />
      {state === 'done' ? t('detail.loaded') : t('dl.loading')}
      <Link to="/downloads" className="tgroup-link">
        {t('tor.toDownloads')}
      </Link>
    </span>
  )
  const filtered = activeCount(tf.filter) > 0
  const bar = (
    <FilterBar
      data={found.data}
      busy={found.isFetching}
      filter={tf.filter}
      mode={tf.mode}
      onFilter={tf.setFilter}
      onMode={tf.setMode}
      compact
    />
  )
  const bestState = best ? stateOf(best) : null

  return (
    <div className="dl-dialog">
      {tv && <p className="field-hint">{t('dl.dialogTvHint')}</p>}
      <VpnNotice vpn={list.data?.vpn} compact />
      {found.isPending ? (
        <p className="ts-wait" role="status">
          <span className="bars" aria-hidden="true" />
          {t('tor.searching')}
        </p>
      ) : found.error ? (
        <p className="scan-empty">{t('tor.searchFailed')}</p>
      ) : found.data.no_sources ? (
        <NoSources kind="torrent" compact />
      ) : !best ? (
        <>
          {filtered && bar}
          {filtered && found.data.results.length === 0 ? (
            <FilterEmpty data={found.data} filter={tf.filter} onFilter={tf.setFilter} />
          ) : (
            <p className="scan-empty">{tv ? t('dl.noPack') : t('tor.none')}</p>
          )}
        </>
      ) : (
        <>
          <section className="dl-best" aria-labelledby={`${listId}-best`}>
            <h3 id={`${listId}-best`} className="dl-label">
              {t('dl.recommended')}
            </h3>
            <div className="dl-best-card">
              <Facts r={best} />
              {bestState ? (
                status(bestState)
              ) : (
                <button type="button" className="btn btn-primary btn-lg dl-go" disabled={start.isPending} onClick={() => start.mutate(best)}>
                  <Icon name="download" size={18} />
                  {t('tor.download')}
                </button>
              )}
            </div>
          </section>
          {start.isError && (
            <p className="field-error" role="alert">
              {t('tor.downloadFailed')}
            </p>
          )}
          {(rest.length > 0 || filtered) && (
            <section className="dl-others">
              <button
                type="button"
                className="dl-toggle"
                aria-expanded={others}
                aria-controls={listId}
                onClick={() => setOthers((o) => !o)}
              >
                {t('dl.others')}
                <span className="tab-count">{rest.length}</span>
              </button>
              {others && (
                <div id={listId} className="dl-others-body">
                  {bar}
                  <ol className="dl-list">
                    {rest.slice(0, limit).map((r) => {
                      const st = stateOf(r)
                      return (
                        <li key={r.infohash}>
                          {st ? (
                            <div className="dl-row is-started">
                              <Facts r={r} />
                              {status(st)}
                            </div>
                          ) : (
                            <button
                              type="button"
                              className="dl-row"
                              aria-label={t('tor.downloadLabel', { name: cleanName(r.name) })}
                              disabled={start.isPending}
                              onClick={() => start.mutate(r)}
                            >
                              <Facts r={r} />
                              <span className="dl-row-go" aria-hidden="true">
                                <Icon name="download" size={18} />
                              </span>
                            </button>
                          )}
                        </li>
                      )
                    })}
                  </ol>
                  {rest.length > limit && (
                    <button type="button" className="btn btn-glass dl-more" onClick={() => setLimit((n) => n + PAGE)}>
                      {t('dl.showMore')}
                    </button>
                  )}
                </div>
              )}
            </section>
          )}
        </>
      )}
    </div>
  )
}
