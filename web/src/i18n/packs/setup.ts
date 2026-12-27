import type { Pack } from './index'

/** First-run setup, keys, sources and the hint on the start page. */
export const setup = {
  'setup.navSources': {
    de: 'Quellen',
    en: 'Sources',
  },
  'setup.lead': {
    de: 'Flimmer ist am Anfang leer. Zwei Dinge, dann läuft es.',
    en: 'Flimmer starts empty. Two things and it runs.',
  },
  'setup.plan1': {
    de: 'Kostenlosen TMDB-Schlüssel holen',
    en: 'Get a free TMDB key',
  },
  'setup.plan1Text': {
    de: 'Bringt Titel, Bilder und Beschreibungen.',
    en: 'Brings titles, pictures and descriptions.',
  },
  'setup.plan2': {
    de: 'Quelle hinzufügen',
    en: 'Add a source',
  },
  'setup.plan2Text': {
    de: 'Sagt Flimmer, wo es Filme und Serien findet.',
    en: 'Tells Flimmer where to find movies and shows.',
  },
  'setup.pcText': {
    de: 'Am schnellsten geht es mit deinem PC: Dieses Gerät übernimmt Schlüssel, Listen und Quellen von dort.',
    en: 'The fastest way is your PC: this device takes the key, lists and sources from there.',
  },
  'setup.alone': {
    de: 'Ohne PC einrichten',
    en: 'Set up without a PC',
  },
  'setup.otherPc': {
    de: 'Flimmer läuft schon auf einem anderen PC',
    en: 'Flimmer already runs on another PC',
  },
  'setup.keyTitle': {
    de: 'TMDB-Schlüssel holen',
    en: 'Get your TMDB key',
  },
  'setup.key1': {
    de: 'Hast du ein Konto bei TMDB?',
    en: 'Do you have a TMDB account?',
  },
  'setup.haveAccount': {
    de: 'Ja, weiter',
    en: 'Yes, continue',
  },
  'setup.key2': {
    de: 'Schlüssel kopieren',
    en: 'Copy the key',
  },
  'setup.key2Text': {
    de: 'TMDB zeigt dir zwei Schlüssel. Kopier einen davon, egal welchen.',
    en: 'TMDB shows you two keys. Copy one of them, it does not matter which.',
  },
  'setup.form': {
    de: 'TMDB zeigt mir keinen Schlüssel',
    en: 'TMDB shows me no key',
  },
  'setup.formText': {
    de: 'Dann musst du ihn einmal anfordern: „Create“ und „Developer“ wählen, zustimmen, Formular ausfüllen. Diese Angaben kannst du kopieren:',
    en: 'Then request it once: choose “Create” and “Developer”, agree, fill in the form. You can copy these:',
  },
  'setup.copy': {
    de: 'Kopieren',
    en: 'Copy',
  },
  'setup.copied': {
    de: 'Kopiert',
    en: 'Copied',
  },
  'setup.watch': {
    de: 'Kopier ihn einfach. Flimmer erkennt ihn von selbst.',
    en: 'Just copy it. Flimmer notices by itself.',
  },
  'setup.watchHint': {
    de: 'Flimmer schaut nur hier und nur nach einem TMDB-Schlüssel in die Zwischenablage.',
    en: 'Flimmer looks at the clipboard only here, and only for a TMDB key.',
  },
  'setup.pasteOr': {
    de: 'Oder hier einfügen',
    en: 'Or paste it here',
  },
  'setup.pasteHere': {
    de: 'Schlüssel hier einfügen',
    en: 'Paste the key here',
  },
  'setup.sourcesTitle': {
    de: 'Füg eine Quelle hinzu',
    en: 'Add a source',
  },
  'setup.sourcesText': {
    de: 'Quellen kommen aus einem Marketplace, einer Liste mit Erweiterungen. Du brauchst nur seinen Link.',
    en: 'Sources come from a marketplace, a list of extensions. All you need is its link.',
  },
  'setup.watchLink': {
    de: 'Kopier den Link. Flimmer trägt ihn hier ein.',
    en: 'Copy the link. Flimmer puts it in here.',
  },
  'setup.fromClip': {
    de: 'Aus der Zwischenablage übernommen. Stimmt er, klick auf Hinzufügen.',
    en: 'Taken from the clipboard. If it is right, click Add.',
  },
  'setup.pick': {
    de: 'Was willst du nutzen?',
    en: 'What do you want to use?',
  },
  'setup.pickText': {
    de: 'Installier mindestens eine Erweiterung. Du kannst sie jederzeit ändern.',
    en: 'Install at least one extension. You can change this at any time.',
  },
  'setup.sourcesLater': {
    de: 'Geht auch später in den Einstellungen unter „Quellen“.',
    en: 'You can also do this later in the settings under “Sources”.',
  },
  'setup.sourcesCount': {
    de: 'Installiert: {n}',
    en: 'Installed: {n}',
  },
  'setup.doneText': {
    de: 'Such dir einen Film aus und klick auf Abspielen. Den Rest macht Flimmer.',
    en: 'Pick a movie and press Play. Flimmer does the rest.',
  },
  'setup.doneEmpty': {
    de: 'Stöbern und merken geht sofort. Zum Abspielen fehlt noch eine Quelle.',
    en: 'You can browse and save titles right away. To play them you still need a source.',
  },
  'setup.doneKey': {
    de: 'Titel, Bilder und Beschreibungen sind da.',
    en: 'Titles, pictures and descriptions are here.',
  },
  'setup.addNow': {
    de: 'Quelle hinzufügen',
    en: 'Add a source',
  },
  'setup.homeTitle': {
    de: 'Noch ein Schritt, dann kannst du schauen',
    en: 'One more step before you can watch',
  },
  'setup.homeText': {
    de: 'Flimmer hat noch keine Quelle und kann nichts abspielen.',
    en: 'Flimmer has no source yet and cannot play anything.',
  },
  'setup.addLink': {
    de: 'Weiteren Link hinzufügen',
    en: 'Add another link',
  },
  'setup.build': {
    de: 'Eigene Erweiterung bauen',
    en: 'Build your own extension',
  },
  'setup.about': {
    de: 'Version',
    en: 'Version',
  },
  'setup.torrentHint': {
    de: 'Torrents brauchen zusätzlich eine VPN-Datei. Die trägst du unter „Downloads“ ein.',
    en: 'Torrents also need a VPN file. You add it under “Downloads”.',
  },
} satisfies Pack
