import type { Pack } from './index'

/** Texts of the 1.2 rework: Titelseite. Keys start with `titel.`. */
export const titel = {
  'titel.addToList': { de: 'Zu Liste hinzufügen', en: 'Add to list' },
  'titel.where': { de: 'Wo läuft’s', en: 'Where to watch' },
  'titel.whereOwn': { de: 'Läuft in deinem Abo bei {names}', en: 'Included in your {names} subscription' },
  'titel.whereNotOwn': { de: 'Bei keinem deiner Dienste im Abo', en: 'Not included with any of your services' },
  'titel.abo': { de: 'Im Abo', en: 'Subscription' },
  'titel.gratis': { de: 'Kostenlos', en: 'Free' },
  'titel.rent': { de: 'Leihen oder kaufen', en: 'Rent or buy' },
  'titel.own': { de: 'dein Dienst', en: 'your service' },
  'titel.source': { de: 'Daten: JustWatch', en: 'Data: JustWatch' },
  'titel.opens': { de: 'öffnet im Browser', en: 'opens in the browser' },
  'titel.sortYear': { de: 'Nach Jahr', en: 'By year' },
  'titel.lists': { de: 'Listen', en: 'Lists' },
  'titel.listsEmpty': { de: 'Noch keine Liste. Leg unten die erste an.', en: 'No list yet. Create the first one below.' },
  'titel.listsError': { de: 'Die Listen konnten nicht geladen werden.', en: 'The lists could not be loaded.' },
  'titel.listFail': { de: 'Das hat nicht geklappt. Versuch es noch einmal.', en: 'That did not work. Please try again.' },
  'titel.listNew': { de: 'Neue Liste', en: 'New list' },
  'titel.listName': { de: 'Name der neuen Liste', en: 'Name of the new list' },
  'titel.listCreate': { de: 'Anlegen', en: 'Create' },
  'titel.listCount': { de: '1 Titel|{n} Titel', en: '1 title|{n} titles' },
  'titel.retry': { de: 'Erneut versuchen', en: 'Try again' },
} satisfies Pack
