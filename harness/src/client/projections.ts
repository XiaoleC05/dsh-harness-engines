/**
 * Client view of the harness engine roster.
 * The host plugin publishes the same projection key.
 */
import type {} from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-session-projection/types'
import type { EngineChoice } from './route.ts'

declare module '@deepseek-ai/dsh-session-projection/types' {
  interface SessionProjectionMap {
    /** Engines the composer row can select. */
    harnessEngines: { readonly engines: readonly EngineChoice[] }
  }
}
