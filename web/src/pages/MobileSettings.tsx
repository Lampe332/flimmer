import { useState, type ReactNode } from 'react'
import Icon from '../components/Icon'
import SyncBadge from '../components/SyncBadge'
import { UpdateDot } from '../components/UpdateWindow'
import Sheet, { SheetOption } from '../components/Sheet'
import { LANGUAGES, useI18n } from '../i18n'
import { useUpdate } from '../lib/update'
import { ListGroup, ListRow, PageTitle } from '../phone/ui'
import { onceTo, type SectionDef } from './Settings'

/**
 * Settings on a phone: a grouped list like the system settings, with the search on top. The language is one row that
 * opens a picker sheet; every other area opens as its own page (/einstellungen/wiedergabe), so Back returns to the
 * list. Title and back arrow are in the shell's top bar.
 */
export default function MobileSettings({
  sections,
  open,
  body,
  search,
  results,
}: {
  sections: SectionDef[]
  open: SectionDef | null
  body: ReactNode
  search: ReactNode
  results: ReactNode
}) {
  const { t } = useI18n()
  const update = useUpdate()
  if (open)
    return (
      <div className="msettings msettings-sub">
        <PageTitle title={t(open.label)} />
        {body}
      </div>
    )
  return (
    <div className="msettings">
      <PageTitle title={t('settings.title')} />
      <SyncBadge />
      <div className="msettings-search">{search}</div>
      {results ?? (
        <>
          <ListGroup>
            <LanguageRow />
          </ListGroup>
          <ListGroup>
            {sections.map((s) => (
              <ListRow
                key={s.id}
                to={`/einstellungen/${s.id}`}
                onClick={onceTo(`/einstellungen/${s.id}`)}
                icon={s.icon}
                title={t(s.label)}
                hint={s.id === 'daten' && update?.version ? t('update.has', { v: update.version }) : t(s.summary)}
                end={
                  s.id === 'daten' && update?.version ? (
                    <>
                      <UpdateDot />
                      <span className="p-row-arrow">
                        <Icon name="right" size={18} />
                      </span>
                    </>
                  ) : undefined
                }
              />
            ))}
          </ListGroup>
          <ListGroup>
            <ListRow to="/geschmack" icon="star" title={t('taste.adjust')} hint={t('taste.note')} />
            <ListRow to="/hilfe" onClick={onceTo('/hilfe')} icon="help" title={t('help.title')} hint={t('m.helpSummary')} />
          </ListGroup>
        </>
      )}
    </div>
  )
}

function LanguageRow() {
  const { t, lang, setLang } = useI18n()
  const [open, setOpen] = useState(false)
  const current = LANGUAGES.find((l) => l.id === lang) ?? LANGUAGES[0]
  return (
    <>
      <ListRow icon="globe" title={t('settings.language')} hint={current.name} popup onClick={() => setOpen(true)} />
      <Sheet open={open} onClose={() => setOpen(false)} title={t('settings.language')}>
        <p className="sheet-hint">{t('settings.languageHint')}</p>
        <div role="menu" aria-label={t('settings.language')}>
          {LANGUAGES.map((l) => (
            <SheetOption
              key={l.id}
              checked={l.id === lang}
              label={l.name}
              lang={l.locale}
              onPick={() => {
                setLang(l.id)
                setOpen(false)
              }}
            />
          ))}
        </div>
      </Sheet>
    </>
  )
}
