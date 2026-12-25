import { useQuery } from '@tanstack/react-query'
import { Link } from 'react-router'
import { useI18n } from '../i18n'
import { extra, type FreeKind } from '../lib/extra'
import { mainVersions } from './free/channels'
import FreeCard from './free/FreeCard'
import Row from './Row'

/** Shelf "free in the media library" for other pages. Stays away without a word when there is nothing to show. */
export default function FreeRow({ kind = 'film', title }: { kind?: FreeKind; title?: string }) {
  const { t } = useI18n()
  const page = useQuery({ queryKey: ['free', 'shelf', kind], queryFn: () => extra.freeBrowse(kind), staleTime: 30 * 60_000, retry: false })
  const hits = mainVersions(page.data?.results ?? []).slice(0, 16)
  if (hits.length < 4) return null
  return (
    <Row
      title={title ?? t('frei.rowTitle')}
      look="wide"
      action={
        <Link to={kind === 'film' ? '/mediathek' : `/mediathek?art=${kind}`} className="fr-all">
          {t('frei.all')}
        </Link>
      }
    >
      {hits.map((h) => (
        <FreeCard key={h.id} hit={h} kind={kind} />
      ))}
    </Row>
  )
}
