/**
 * Build the harness host library and browser entry.
 *
 * `../../client/tsdown.client.ts` is the bundler helper of the DeepSeek Harness workspace, so this config
 * only resolves from the `packages/<group>/<package>/` depth it was written for. `scripts/build.mjs` mirrors
 * the package into that layout before building; see README.
 */
import { clientBundle } from '../../client/tsdown.client.ts'

export default clientBundle(import.meta.dirname, ['lib/types/index.js'], {
  hostPhase: true,
  lib: { sourcemap: true },
})
