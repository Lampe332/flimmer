import { einst } from './einst'
import { ext } from './ext'
import { extra } from './extra'
import { frei } from './frei'
import { handy } from './handy'
import { hliste } from './hliste'
import { hplayer } from './hplayer'
import { hstart } from './hstart'
import { htitel } from './htitel'
import { laden } from './laden'
import { liste } from './liste'
import { player } from './player'
import { shell } from './shell'
import { start } from './start'
import { stoebern } from './stoebern'
import { sync } from './sync'
import { titel } from './titel'

/** One text in German and English at least; the other languages have it in their own dictionary (`../fr.ts` …). */
export type Pack = Record<string, { de: string; en: string }>

/** Texts added with 1.2, one file per part of the app (key prefix = file name). */
export const PACKS = {
  ...einst,
  ...ext,
  ...extra,
  ...frei,
  ...handy,
  ...hliste,
  ...hplayer,
  ...hstart,
  ...htitel,
  ...laden,
  ...liste,
  ...player,
  ...shell,
  ...start,
  ...stoebern,
  ...sync,
  ...titel,
}
export type PackKey = keyof typeof PACKS
