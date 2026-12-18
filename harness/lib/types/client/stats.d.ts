/** External-engine statistics faces. Host docks read sessionStats/tokenUsage;
 * for external sessions these views combine the harness projection with the
 * host's own readings without changing the host projections or UI. */
import type { ObservableSnapshot } from '@deepseek-ai/dsh-client-store';
/** Harness projection view, mirrored structurally to keep this package host-version tolerant. */
export interface HarnessStatsView {
    readonly turns: number;
    readonly steps: number;
    readonly llmMs: number;
    readonly ttftMs: number;
    readonly ttftSteps: number;
    readonly decodeMs: number;
    readonly decodeTokens: number;
    readonly uncachedInputTokens: number;
    readonly outputTokens: number;
    readonly cacheReadTokens: number;
    readonly cacheWriteTokens: number;
    readonly usageComplete: boolean;
}
/** The fields the native StatsPills activity view reads. */
export interface SessionStatsView {
    readonly turns: number;
    readonly steps: number;
    readonly llmMs: number;
    readonly toolMs: number;
    readonly ttftMs: number;
    readonly ttftSteps: number;
    readonly decodeMs: number;
    readonly decodeTokens: number;
}
/** The fields the native StatsPills usage view reads. */
export interface TokenUsageView {
    readonly uncachedInputTokens: number;
    readonly outputTokens: number;
    readonly cacheReadTokens: number;
    readonly cacheWriteTokens: number;
}
/** Use harness turn/step/timing data for an external session; otherwise keep the host reading untouched. */
export declare function effectiveSessionStats(harness: HarnessStatsView | null | undefined, native: SessionStatsView | undefined): SessionStatsView | undefined;
/** Use harness billing buckets once it has usage evidence; otherwise keep the host reading. */
export declare function effectiveTokenUsage(harness: HarnessStatsView | null | undefined, native: TokenUsageView | undefined): TokenUsageView | undefined;
/**
 * Build the two effective projection faces for one Session store.
 * `read` must be the store's original faceOf. The wrappers stay reference-stable
 * and notify only when the effective readout changes.
 */
export declare function harnessStatsReadings(read: (key: string) => ObservableSnapshot<unknown> | undefined): {
    readonly sessionStats: ObservableSnapshot<SessionStatsView | undefined>;
    readonly tokenUsage: ObservableSnapshot<TokenUsageView | undefined>;
};
//# sourceMappingURL=stats.d.ts.map