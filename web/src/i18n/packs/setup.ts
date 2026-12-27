import type { Pack } from './index'

/** First-run setup, sources step. */
export const setup = {
  'setup.navSources': {
    de: 'Quellen',
    en: 'Sources',
  },
  'setup.sourcesTitle': {
    de: 'Quellen hinzufügen',
    en: 'Add sources',
  },
  'setup.sourcesText': {
    de: 'Flimmer kommt leer. Füg den Link eines Marketplace ein und installier daraus, was du nutzen willst.',
    en: 'Flimmer comes empty. Paste the link of a marketplace and install what you want to use.',
  },
  'setup.sourcesLater': {
    de: 'Geht auch später in den Einstellungen unter „Quellen“. Ohne Quelle spielt Flimmer nichts ab.',
    en: 'You can also do this later in the settings under “Sources”. Without a source nothing plays.',
  },
  'setup.sourcesCount': {
    de: 'Installiert: {n}',
    en: 'Installed: {n}',
  },
} satisfies Pack
