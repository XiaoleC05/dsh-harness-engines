import type { EngineChoice } from './route.ts';
declare module '@deepseek-ai/dsh-session-projection/types' {
    interface SessionProjectionMap {
        /** Engines the composer row can select. */
        harnessEngines: {
            readonly engines: readonly EngineChoice[];
        };
    }
}
//# sourceMappingURL=projections.d.ts.map