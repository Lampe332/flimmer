/**
 * "Still watching?": counts the episodes that started by themselves (the up-next countdown ran out) since the last key,
 * click, touch or wheel in the player. Kept outside React so the count survives the next episode's new player.
 */
let chain = 0

/** The countdown ran out and the next episode starts by itself. */
export const noteAutoNext = () => {
  chain += 1
}
/** Any input in the player: the viewer is there. */
export const resetAutoChain = () => {
  chain = 0
}
export const autoChain = () => chain

/**
 * True when the next episode must not start by itself but ask first. `chainLen` = episodes started by themselves before
 * this one, `after` = the setting (0 = off): with 2, the end of the second episode in a row without input asks.
 */
export const askStillWatching = (chainLen: number, after: number) => after > 0 && chainLen + 1 >= after
