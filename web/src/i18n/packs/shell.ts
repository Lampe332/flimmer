import type { Pack } from './index'

/** Texts of the 1.2 rework: Kopfleiste, Suche, Tab-Leiste. Keys start with `shell.`. */
export const shell = {
  'shell.discover': { de: 'Entdecken', en: 'Discover' },
  'shell.resultsFor': { de: 'Ergebnisse für „{q}“', en: 'Results for “{q}”' },
  'shell.hintClose': { de: 'Schließen', en: 'Close' },
  'shell.keys': { de: 'Tastenkürzel', en: 'Keyboard shortcuts' },
  'shell.keysApp': { de: 'Überall', en: 'Everywhere' },
  'shell.keysPlayer': { de: 'Im Player', en: 'In the player' },
  'shell.keyFindKeys': { de: '/ oder Strg + K', en: '/ or Ctrl + K' },
  'shell.keyFind': { de: 'Suche öffnen', en: 'Open search' },
} satisfies Pack
