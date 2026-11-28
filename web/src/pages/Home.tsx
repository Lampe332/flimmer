import { useQuery } from '@tanstack/react-query'
import { Link } from 'react-router'
import Icon from '../components/Icon'
import Hero, { HeroSkeleton } from '../components/Hero'
import PosterCard, { RankCard, RankSkeletons, WideCard, WideSkeletons } from '../components/PosterCard'
import Row from '../components/Row'
import { CardSkeletons, ErrorState } from '../components/States'
import { ContinueCard, NewEpisodeCard } from '../components/WatchCards'
import { useI18n, type Key } from '../i18n'
import { bindAmbient } from '../lib/ambient'
import { api, type Home as HomeData, type Item } from '../lib/api'
import { useContinue, useHideContinue, useNewEpisodes } from '../lib/progress'
import { cardTilt } from '../lib/tilt'

/** Row look: the day's top ten with big numerals, landscape backdrops or posters, mixed so the page has rhythm. */
type Look = 'rank' | 'wide' | 'poster'
const ROWS: { key: keyof HomeData; title: Key; look: Look; more?: string }[] = [
  { key: 'trending', title: 'home.top10', look: 'rank' },
  { key: 'popular_movies', title: 'home.popularMovies', look: 'wide', more: '/filme' },
  { key: 'popular_tv', title: 'home.popularTv', look: 'poster', more: '/serien' },
  { key: 'top_rated_movies', title: 'home.topMovies', look: 'poster', more: '/filme?liste=top_rated' },
  { key: 'top_rated_tv', title: 'home.topTv', look: 'wide', more: '/serien?liste=top_rated' },
]

function shelf(look: Look, items: Item[]) {
  if (look === 'rank') return items.slice(0, 10).map((item, i) => <RankCard key={`${item.type}-${item.id}`} item={item} rank={i + 1} />)
  if (look === 'wide')
    return items.filter((item) => item.backdrop).map((item) => <WideCard key={`${item.type}-${item.id}`} item={item} />)
  return items.map((item) => <PosterCard key={`${item.type}-${item.id}`} item={item} />)
}

const skeleton = (look: Look) =>
  look === 'rank' ? <RankSkeletons /> : look === 'wide' ? <WideSkeletons /> : <CardSkeletons count={8} />

export default function Home() {
  const { t } = useI18n()
  const { data, isPending, error, refetch } = useQuery({ queryKey: ['home'], queryFn: api.home })
  const watching = useContinue()
  const fresh = useNewEpisodes()
  const hide = useHideContinue()

  if (error) return <ErrorState error={error} onRetry={() => void refetch()} />

  return (
    <div className="home">
      {/* mood light: takes the colour of the hero title or of the card under the mouse (lib/ambient) */}
      <div className="home-ambient" aria-hidden="true" ref={bindAmbient}>
        <i />
        <i />
      </div>
      {isPending ? <HeroSkeleton /> : <Hero items={data.trending} />}
      <div className="shelves" ref={cardTilt}>
        {watching.data && watching.data.length > 0 && (
          <Row title={t('home.continue')}>
            {watching.data.map((c) => (
              <ContinueCard
                key={`${c.item.type}-${c.item.id}`}
                entry={c}
                onRemove={() => hide.mutate({ type: c.item.type, id: c.item.id })}
              />
            ))}
          </Row>
        )}
        {fresh.data && fresh.data.length > 0 && (
          <Row title={t('home.newEpisodes')}>
            {fresh.data.map((n) => (
              <NewEpisodeCard key={n.item.id} ep={n} />
            ))}
          </Row>
        )}
        {ROWS.map((r) => (
          <Row
            key={r.key}
            title={t(r.title)}
            look={r.look}
            action={
              r.more ? (
                <Link to={r.more} className="row-more">
                  {t('home.all')}
                  <Icon name="right" size={14} />
                </Link>
              ) : undefined
            }
          >
            {isPending ? skeleton(r.look) : shelf(r.look, data[r.key] as Item[])}
          </Row>
        ))}
      </div>
    </div>
  )
}
