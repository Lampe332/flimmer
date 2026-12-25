import type { Pack } from './index'

/** Age rating, people in the search and free space on the drive. */
export const extra = {
  'extra.age': { de: 'ab {n}', en: '{n}+' },
  'extra.ageLabel': { de: 'Altersfreigabe', en: 'Age rating' },
  'extra.people': { de: 'Personen', en: 'People' },
  'extra.free': { de: '{free} von {total} frei', en: '{free} of {total} free' },
  'extra.freeShort': { de: 'Frei', en: 'Free' },
} satisfies Pack
