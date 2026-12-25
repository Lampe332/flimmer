import type { Pack } from './index'

/** Texts of the 1.2 rework: Downloads. Keys start with `laden.`. */
export const laden = {
  'laden.waiting': { de: '1 wartet|{n} warten', en: '1 waiting|{n} waiting' },
  'laden.paused': { de: 'Angehalten', en: 'Stopped' },
  'laden.done': { de: 'Fertig', en: 'Finished' },
  'laden.cancel': { de: 'Abbrechen', en: 'Cancel' },
  'laden.atOnce': { de: '{n} gleichzeitig', en: '{n} at once' },
  'laden.sources': { de: '1 Quelle|{n} Quellen', en: '1 peer|{n} peers' },
  'laden.up': { de: '{speed} Upload', en: '{speed} upload' },
  'laden.files': { de: '1 Folge|{n} Folgen', en: '1 episode|{n} episodes' },
  'laden.videos': { de: '1 Datei|{n} Dateien', en: '1 file|{n} files' },
  'laden.open': { de: 'Folgen von {title} zeigen', en: 'Show episodes of {title}' },
  'laden.play': { de: '{title} abspielen', en: 'Play {title}' },
  'laden.space': { de: 'Speicherplatz', en: 'Storage' },
  'laden.spaceUsed': { de: '{size} belegt', en: '{size} used' },
  'laden.spaceOther': { de: 'Sonstiges', en: 'Other' },
  'laden.spaceOpen': { de: 'Noch nicht fertig', en: 'Not finished' },
  'laden.episode': { de: 'Staffel {s}, Folge {e}', en: 'Season {s}, episode {e}' },
  'laden.close': { de: 'Schließen', en: 'Close' },
} satisfies Pack
