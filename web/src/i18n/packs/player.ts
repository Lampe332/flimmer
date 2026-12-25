import type { Pack } from './index'

/** Texts of the 1.2 rework: Player. Keys start with `player.`. */
export const player = {
  'player.keyEpisodes': { de: 'Folgen ein- und ausblenden', en: 'Show or hide the episodes' },
  'player.episodesClose': { de: 'Folgen schließen', en: 'Close episodes' },
  'player.playingNow': { de: 'Läuft gerade', en: 'Playing now' },
  'player.pip': { de: 'Bild-im-Bild', en: 'Picture in picture' },
  'player.sleepLeft': { de: 'noch {n} Min.', en: '{n} min left' },
  'player.subSample': { de: 'So sehen deine Untertitel aus.', en: 'This is how your subtitles look.' },
  'player.freeTitle': { de: 'Kostenlos in der Mediathek', en: 'Free to watch, legally' },
  'player.freeStart': { de: '{name} kostenlos abspielen', en: 'Play free on {name}' },
  'player.appOnlySave': {
    de: 'Neue Quellen sucht nur die Flimmer-App auf deinem PC. Merk dir den Titel und starte ihn dort.',
    en: 'Only the Flimmer app on your PC looks for new sources. Save the title and start it there.',
  },
  'player.noneShort': { de: 'Gerade liefert kein Anbieter diesen Titel. In ein paar Minuten klappt es oft.', en: 'No provider has this title right now. It often works a few minutes later.' },
  'player.details': { de: 'Alle Details', en: 'All details' },
  'player.trailer': { de: 'Trailer', en: 'Trailer' },
  'player.sourceHide': { de: 'Quellen schließen', en: 'Close sources' },
} satisfies Pack
