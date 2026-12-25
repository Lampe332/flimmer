import type { Pack } from './index'

/** Texts of the 1.2 rework: Kopfleiste, Suche, Tab-Leiste. Keys start with `shell.`. */
export const shell = {
  'shell.discover': { de: 'Entdecken', en: 'Discover' },
  'shell.free': { de: 'Mediathek', en: 'Free films' },
  'shell.allFor': { de: 'Alle Ergebnisse für „{q}“', en: 'All results for “{q}”' },
  'shell.today': { de: 'Heute angesagt', en: 'Trending today' },
  'shell.hits': { de: '1 Treffer|{n} Treffer', en: '1 result|{n} results' },
  'shell.searching': { de: 'Suche läuft', en: 'Searching' },
  'shell.noneTip': { de: 'Prüf die Schreibweise oder versuch den Originaltitel.', en: 'Check the spelling or try the original title.' },
  'shell.failed': { de: 'Die Suche antwortet gerade nicht.', en: 'Search is not answering right now.' },
  'shell.resultsFor': { de: 'Ergebnisse für „{q}“', en: 'Results for “{q}”' },
  'shell.hintOpen': { de: 'Öffnen', en: 'Open' },
  'shell.hintPlay': { de: 'Abspielen', en: 'Play' },
  'shell.hintClose': { de: 'Schließen', en: 'Close' },
  'shell.shiftEnter': { de: 'Umschalt + Enter', en: 'Shift + Enter' },
  'shell.keys': { de: 'Tastenkürzel', en: 'Keyboard shortcuts' },
  'shell.keysApp': { de: 'Überall', en: 'Everywhere' },
  'shell.keysPlayer': { de: 'Im Player', en: 'In the player' },
  'shell.keyFindKeys': { de: '/ oder Strg + K', en: '/ or Ctrl + K' },
  'shell.keyFind': { de: 'Suche öffnen', en: 'Open search' },
  'shell.keyPick': { de: 'Treffer wählen', en: 'Choose a result' },
  'shell.keyOpen': { de: 'Treffer öffnen', en: 'Open the result' },
  'shell.keyPlay': { de: 'Treffer gleich abspielen', en: 'Play the result right away' },
} satisfies Pack
