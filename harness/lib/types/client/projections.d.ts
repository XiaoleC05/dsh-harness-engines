import type { ModelSelection } from '@deepseek-ai/dsh-api-session-controller/types';
import type { EngineChoice } from './route.ts';
declare module '@deepseek-ai/dsh-session-projection/types' {
    interface SessionProjectionMap {
        modelSelectionLock: SessionProjectionSummaryExcluded<{
            readonly selection: ModelSelection;
        }> | null;
        /** Engines the composer row can select. */
        harnessEngines: {
            readonly engines: readonly EngineChoice[];
        };
    }
}
//# sourceMappingURL=projections.d.ts.map