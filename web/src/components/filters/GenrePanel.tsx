import type { CSSProperties } from 'react'
import { useI18n } from '../../i18n'
import { genreTint } from '../GenreTiles'
import Icon from '../Icon'
import { Segments } from './PanelParts'
import { cycleGenre, type Filters } from './useFilters'

type Value = Pick<Filters, 'genres' | 'without' | 'anyGenre'>
type Props = {
  genres: { id: number; name: string }[]
  value: Value
  /** The server can leave genres out and take one of several (see useCanDiscover). */
  full: boolean
  onChange: (patch: Partial<Value>) => void
}

/** Genres in their colours: one press takes a genre in, the next leaves it out, the third frees it again. */
export default function GenrePanel({ genres, value, full, onChange }: Props) {
  const { t } = useI18n()
  return (
    <div className="sb-ui">
      {full && (
        <Segments
          label={t('stoebern.genreMode')}
          value={value.anyGenre}
          options={[
            { value: false, label: t('stoebern.genreAll') },
            { value: true, label: t('stoebern.genreAny') },
          ]}
          onPick={(anyGenre) => onChange({ anyGenre })}
        />
      )}
      <div className="sb-genres">
        {genres.map((g) => {
          const state = value.genres.includes(g.id) ? 'in' : value.without.includes(g.id) ? 'out' : undefined
          return (
            <button
              key={g.id}
              type="button"
              data-opt
              data-state={state}
              className="sb-genre"
              style={{ '--tint': genreTint(g.id) } as CSSProperties}
              aria-label={state ? t(state === 'in' ? 'stoebern.genreIn' : 'stoebern.genreOut', { name: g.name }) : g.name}
              onClick={() => onChange(cycleGenre(value, g.id, full))}
            >
              <i aria-hidden="true">{state && <Icon name={state === 'in' ? 'check' : 'close'} size={16} />}</i>
              <span>{g.name}</span>
            </button>
          )
        })}
      </div>
      {full && <p className="sb-note">{t('stoebern.genreHint')}</p>}
    </div>
  )
}
