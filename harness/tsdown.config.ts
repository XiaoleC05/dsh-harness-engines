/** Build the harness host library and browser entry. */
import { clientBundle } from '../../client/tsdown.client.ts'

export default clientBundle(import.meta.dirname, ['lib/types/index.js'], { hostPhase: true })
