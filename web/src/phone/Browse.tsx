import type { MediaType } from '../lib/api'
import Page from '../pages/Browse'

/** Phone page (max-width 760px). Shows the shared page until its package replaces it. */
export default function PhoneBrowse({ type }: { type: MediaType }) {
  return <Page type={type} />
}
