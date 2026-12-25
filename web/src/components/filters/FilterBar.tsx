import { useI18n } from '../../i18n'
import type { MediaType } from '../../lib/api'
import Icon from '../Icon'
import FilterButton, { Choice } from './FilterButton'
import GenrePanel from './GenrePanel'
import { Hits, PanelFoot } from './PanelParts'
import RatingPanel from './RatingPanel'
import ServicePanel from './ServicePanel'
import { languageName, LANGUAGES, ratingLabel, RUNTIMES, SORTS, useGenreList, votesLabel, yearLabel, type FilterState } from './useFilters'
import YearPanel from './YearPanel'

/** Page name and filters in one line that stays under the header; below it what is set right now. */
export default function FilterBar({ type, title, f }: { type: MediaType; title: string; f: FilterState }) {
  const { t } = useI18n()
  const { filters: v, set } = f
  const genres = useGenreList(type).data ?? []
  const sort = SORTS.find((s) => s.id === (v.sort ?? 'popular'))!
  const seenLabel = t(type === 'movie' ? 'stoebern.hideSeen' : 'stoebern.hideStarted')
  const picked = v.genres.length + v.without.length
  const any = { value: null, label: t('stoebern.any') }

  return (
    <div className="sb-bar" ref={f.bar}>
      <div className="sb-line">
        <h1 className="sb-title">{title}</h1>
        <div className="sb-buttons" role="group" aria-label={t('stoebern.filters')}>
          <FilterButton label={t('stoebern.sort')} value={t(sort.label)} on={v.sort !== null} onOpen={f.dock}>
            {(close) => (
              <Choice
                value={v.sort ?? 'popular'}
                options={SORTS.map((s) => ({ value: s.id, label: t(s.label) }))}
                onPick={(s) => {
                  close()
                  set({ sort: s })
                }}
              />
            )}
          </FilterButton>
          <FilterButton
            label={t('stoebern.genre')}
            value={picked > 1 ? `${t('stoebern.genre')} (${picked})` : f.marks.find((m) => /^(genre|without):/.test(m.id))?.label}
            on={picked > 0}
            size="xl"
            onOpen={f.dock}
          >
            {() => (
              <>
                <GenrePanel genres={genres} value={v} full={f.can} onChange={(patch) => set(patch)} />
                <PanelFoot type={type} f={f} set={v.genres.length + v.without.length > 0} onReset={() => set({ genres: [], without: [], anyGenre: false })} />
              </>
            )}
          </FilterButton>
          <FilterButton label={t('stoebern.year')} value={v.yearFrom || v.yearTo ? yearLabel(v, t) : null} on={!!(v.yearFrom || v.yearTo)} size="l" onOpen={f.dock}>
            {() => <YearPanel yearFrom={v.yearFrom} yearTo={v.yearTo} onChange={(span, replace) => set(span, replace)} />}
          </FilterButton>
          <FilterButton
            label={t('stoebern.rating')}
            value={v.ratingMin || v.ratingMax ? ratingLabel(v, t) : v.votesMin ? votesLabel(v.votesMin, t) : null}
            icon={v.ratingMin || v.ratingMax ? <Icon name="star" size={16} /> : null}
            on={!!(v.ratingMin || v.ratingMax || v.votesMin)}
            locked={!f.can}
            size="l"
            onOpen={f.dock}
          >
            {() => (
              <>
                <RatingPanel value={v} onChange={set} />
                <PanelFoot
                  type={type}
                  f={f}
                  set={!!(v.ratingMin || v.ratingMax || v.votesMin)}
                  onReset={() => set({ ratingMin: null, ratingMax: null, votesMin: null })}
                />
              </>
            )}
          </FilterButton>
          {type === 'movie' && (
            <FilterButton
              label={t('stoebern.runtime')}
              value={v.runtimeMax ? t('stoebern.runtimeTo', { n: v.runtimeMax }) : null}
              on={!!v.runtimeMax}
              locked={!f.can}
              onOpen={f.dock}
            >
              {(close) => (
                <Choice
                  value={v.runtimeMax}
                  options={[any, ...RUNTIMES.map((n) => ({ value: n, label: t('stoebern.runtimeTo', { n }) }))]}
                  onPick={(runtimeMax) => {
                    close()
                    set({ runtimeMax })
                  }}
                />
              )}
            </FilterButton>
          )}
          <FilterButton
            label={t('stoebern.original')}
            value={v.original ? languageName(v.original) : null}
            on={!!v.original}
            locked={!f.can}
            size="l"
            onOpen={f.dock}
          >
            {(close) => (
              <div className="is-genres">
                <Choice
                  value={v.original}
                  options={[any, ...LANGUAGES.map((c) => ({ value: c, label: languageName(c) }))]}
                  onPick={(original) => {
                    close()
                    set({ original })
                  }}
                />
              </div>
            )}
          </FilterButton>
          <FilterButton label={t('stoebern.services')} on={v.services.length > 0} locked={!f.can} size="l" onOpen={f.dock}>
            {() => <ServicePanel f={f} />}
          </FilterButton>
        </div>
      </div>
      {f.grid && (
        <div className="sb-line sb-set">
          <Hits type={type} f={f} />
          {v.anyGenre && v.genres.length > 1 && <span className="sb-oneof">{t('stoebern.oneOf')}</span>}
          {f.marks.map((m) => (
            <button key={m.id} type="button" className={`sb-mark${m.id.startsWith('without:') ? ' is-out' : ''}`} aria-label={t('stoebern.remove', { name: m.label })} onClick={() => f.remove(m.id)}>
              {m.id === 'rating' && <Icon name="star" size={14} />}
              {m.label}
              <Icon name="close" size={14} />
            </button>
          ))}
          <button type="button" className="sb-reset" onClick={f.reset}>
            {t('stoebern.reset')}
          </button>
          <label className="sb-switch sb-seen">
            <input type="checkbox" role="switch" checked={v.hideSeen} onChange={() => set({ hideSeen: !v.hideSeen })} />
            <span>{seenLabel}</span>
          </label>
        </div>
      )}
    </div>
  )
}
