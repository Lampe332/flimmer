import { useI18n } from '../i18n'
import { setAniListLinked, setHentaisTab } from '../lib/localTab'
import AniListGuide from './AniListGuide'

/** Settings > General: the "Hentais" tab appears once the user connected an own AniList access. */
export default function HentaiUnlock({ onDone }: { onDone: () => void }) {
  const de = useI18n().lang === 'de'
  return (
    <div className="einst-sub is-block hentai-unlock">
      <p className="field-hint">
        {de ? 'Nur für Erwachsene. Verbinde einmal dein kostenloses AniList-Konto, dann erscheint der Tab und bleibt.' : 'Adults only. Connect your free AniList account once, then the tab appears and stays.'}
      </p>
      <AniListGuide
        onDone={() => {
          setAniListLinked(true)
          setHentaisTab(true)
          onDone()
        }}
      />
    </div>
  )
}
