import { useQuery } from '@tanstack/react-query'
import { useEffect, useRef, useState } from 'react'
import { Link } from 'react-router'
import BrowseShelves from '../components/BrowseShelves'
import FilterBar from '../components/filters/FilterBar'
import FilterResults from '../components/filters/FilterResults'
import { useFilters, useGenreList, type FilterState } from '../components/filters/useFilters'
import { GenreTile, genreTint, useGenrePictures } from '../components/GenreTiles'
import Icon from '../components/Icon'
import { useFocusReturn } from '../components/PosterCard'
import Row from '../components/Row'
import SaveButton from '../components/SaveButton'
import { StageFacts, StageImg, StageTitle } from '../components/Stage'
import { useI18n } from '../i18n'
import { bindAmbient, imageColor, setAmbient } from '../lib/ambient'
import { api, playStartPath, titlePath, type Item, type MediaType } from '../lib/api'
import { useCoarse, useIsPhone } from '../lib/platform'
import { cardTilt } from '../lib/tilt'
import { PressArea } from '../phone/home-press'
import { useTitle } from '../lib/title'
import '../browse.css'

/** Filme and Serien: one title on a flat stage, the filters, then shelves, or the grid as soon as a filter is set. */
export default function Browse({ type }: { type: MediaType }) {
  const phone = useIsPhone()
  const touch = useCoarse()
  if (phone || !touch) return <BrowsePage type={type} />
  return (
    <PressArea className="press-area">
      <BrowsePage type={type} />
    </PressArea>
  )
}

function BrowsePage({ type }: { type: MediaType }) {
  const { t } = useI18n()
  const heading = t(type === 'movie' ? 'nav.movies' : 'nav.tv')
  useTitle(heading)
  useFocusReturn()
  const f = useFilters(type)
  const spot = useSpot(type)
  const backdrop = spot?.backdrop ?? null

  // the mood light of the page takes the colour of the stage picture (lib/ambient)
  useEffect(() => {
    if (!backdrop) return
    let on = true
    void imageColor(backdrop).then((c) => {
      if (on) setAmbient('hero', c)
    })
    return () => {
      on = false
    }
  }, [backdrop])
  useEffect(() => () => setAmbient('hero', null), [])

  return (
    <div className="home browse sb">
      <div className="home-ambient" aria-hidden="true" ref={bindAmbient}>
        <i />
        <i />
      </div>

      {!f.grid && (
        <section className="sb-hero" aria-label={spot?.title}>
          <div className="bw-stage" aria-hidden="true">
            {backdrop && <StageImg key={backdrop} src={backdrop} className="bw-img" eager />}
          </div>
          {spot && (
            <div className="sb-spot" key={spot.id}>
              <Link to={titlePath(spot)} className="sb-spot-title">
                <StageTitle item={spot} />
              </Link>
              <StageFacts item={spot} />
              <div className="actions stage-actions">
                <Link to={playStartPath(spot)} className="btn btn-primary btn-lg btn-play">
                  <Icon name="play" size={20} />
                  {t('common.play')}
                </Link>
                <SaveButton item={spot} variant="round" />
              </div>
            </div>
          )}
        </section>
      )}

      <div className={`shelves bw-shelves sb-body${f.grid ? ' is-grid' : ''}`} ref={cardTilt}>
        <FilterBar type={type} title={heading} f={f} />
        {f.grid ? (
          <FilterResults type={type} title={heading} f={f} />
        ) : (
          <>
            <Genres type={type} f={f} taken={backdrop} />
            <BrowseShelves type={type} spot={spot} />
          </>
        )}
      </div>
    </div>
  )
}

/** The title on stage: the first trending one of this type that has a logo, else the most popular one. */
function useSpot(type: MediaType): Item | null {
  const home = useQuery({ queryKey: ['home'], queryFn: api.home, staleTime: 5 * 60_000, networkMode: 'always' })
  const withLogo = home.data?.trending.find((i) => i.type === type && i.backdrop && i.logo_path) ?? null
  const popular = useQuery({
    queryKey: ['browse-hero', type],
    queryFn: () => api.list(type, 'popular', 1, null),
    staleTime: 10 * 60_000,
    networkMode: 'always',
    enabled: !home.isPending && !withLogo,
  })
  return withLogo ?? popular.data?.results.find((i) => i.backdrop) ?? null
}

function Genres({ type, f, taken }: { type: MediaType; f: FilterState; taken: string | null }) {
  const { t } = useI18n()
  const all = useGenreList(type).data ?? []
  const strip = useRef<HTMLDivElement>(null)
  // a genre tile asks for its picture when it comes into view, not all genres at once on opening
  const [reached, setReached] = useState(0)
  const pics = useGenrePictures(
    type,
    all.slice(0, reached).map((g) => g.id),
    true,
    [taken],
  )
  const count = all.length
  useEffect(() => {
    const tiles = Array.from(strip.current?.querySelectorAll('.gt-tile') ?? [])
    if (!tiles.length) return
    const io = new IntersectionObserver(
      (entries) => {
        const far = Math.max(-1, ...entries.filter((e) => e.isIntersecting).map((e) => tiles.indexOf(e.target)))
        if (far >= 0) setReached((r) => Math.max(r, far + 1))
      },
      { rootMargin: '200px 0px' },
    )
    tiles.forEach((el) => io.observe(el))
    return () => io.disconnect()
  }, [count])

  // the strip keeps its place while the genres load, so the shelves below do not jump
  return (
    <div className={`bw-genres${count ? '' : ' is-wait'}`} ref={strip}>
      {count > 0 && (
        <Row title={t('home.genres')} look="tiles">
          {all.map((g, n) => (
            <GenreTile key={g.id} to={`${f.base}?genre=${g.id}`} name={g.name} tint={genreTint(g.id)} hit={pics[n]} />
          ))}
        </Row>
      )}
    </div>
  )
}
