/**
 * Client view of the harness engine roster.
 * The host plugin publishes the same projection key.
 */
import type {} from '@deepseek-ai/dsh-agent'
import type { ModelSelection } from '@deepseek-ai/dsh-api-session-controller/types'
import type { SessionProjectionSummaryExcluded } from '@deepseek-ai/dsh-session-projection/types'
import type { EngineChoice } from './route.ts'

declare module '@deepseek-ai/dsh-session-projection/types' {
  interface SessionProjectionMap {
    // 新版宿主不再声明此投影。
    modelSelectionLock: SessionProjectionSummaryExcluded<{ readonly selection: ModelSelection }> | null
    /** Engines the composer row can select. */
    harnessEngines: { readonly engines: readonly EngineChoice[] }
  }
}
