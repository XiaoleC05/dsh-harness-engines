/**
 * External-engine statistics: harness-owned records for each internal model
 * request, folded into a Session projection. One host DSH step wraps a whole
 * engine turn, so the host's own sessionStats/tokenUsage cannot see these calls.
 * @module
 */
import { z } from 'zod';
import type { TokenUsage } from '@deepseek-ai/dsh-llm';
/** One settled internal model request. */
export declare const HARNESS_STEP_RECORD = "plugin:harness/step";
/** One external-engine turn. Already written before this projection existed; new rows carry the extra fields. */
export declare const HARNESS_TURN_RECORD = "plugin:harness/turn";
/** Disjoint prompt-side buckets plus output for one request or a whole turn. */
export interface HarnessTokenUsage {
    readonly uncachedInputTokens: number;
    readonly outputTokens: number;
    readonly cacheReadTokens: number;
    readonly cacheWriteTokens: number;
}
/** Counts and wall times for the internal model requests of one turn. */
export interface HarnessTurnStats extends HarnessTokenUsage {
    readonly steps: number;
    readonly llmMs: number;
    readonly ttftMs: number;
    readonly ttftSteps: number;
    readonly decodeMs: number;
    readonly decodeTokens: number;
    readonly usageComplete: boolean;
}
/** Whole-session view of the harness records. */
export interface HarnessSessionStats extends HarnessTurnStats {
    readonly turns: number;
}
/** A single internal request as appended to the Session log. */
export interface HarnessStepRecord {
    readonly turn: number;
    /** DSH step within the turn; a steered turn can contain more than one. */
    readonly hostStep: number;
    readonly step: number;
    readonly startedAt?: number;
    readonly firstTokenAt?: number;
    readonly completedAt: number;
    readonly usage?: HarnessTokenUsage;
}
declare module '@deepseek-ai/dsh-session-projection/types' {
    interface SessionProjectionMap {
        /** 外部引擎内部模型请求的聚合统计。不进入会话摘要。 */
        harnessStats: SessionProjectionSummaryExcluded<HarnessSessionStats> | null;
    }
}
export declare const harnessUsageSchema: z.ZodObject<{
    uncachedInputTokens: z.ZodNumber;
    outputTokens: z.ZodNumber;
    cacheReadTokens: z.ZodNumber;
    cacheWriteTokens: z.ZodNumber;
}, z.core.$strict>;
export declare const harnessStepRecordSchema: z.ZodObject<{
    turn: z.ZodNumber;
    hostStep: z.ZodNumber;
    step: z.ZodNumber;
    startedAt: z.ZodExactOptional<z.ZodNumber>;
    firstTokenAt: z.ZodExactOptional<z.ZodNumber>;
    completedAt: z.ZodNumber;
    usage: z.ZodExactOptional<z.ZodObject<{
        uncachedInputTokens: z.ZodNumber;
        outputTokens: z.ZodNumber;
        cacheReadTokens: z.ZodNumber;
        cacheWriteTokens: z.ZodNumber;
    }, z.core.$strict>>;
}, z.core.$strict>;
export declare const harnessTurnStatsSchema: z.ZodObject<{
    uncachedInputTokens: z.ZodNumber;
    outputTokens: z.ZodNumber;
    cacheReadTokens: z.ZodNumber;
    cacheWriteTokens: z.ZodNumber;
    steps: z.ZodNumber;
    llmMs: z.ZodNumber;
    ttftMs: z.ZodNumber;
    ttftSteps: z.ZodNumber;
    decodeMs: z.ZodNumber;
    decodeTokens: z.ZodNumber;
    usageComplete: z.ZodBoolean;
}, z.core.$strict>;
declare const turnEntrySchema: z.ZodObject<{
    uncachedInputTokens: z.ZodNumber;
    outputTokens: z.ZodNumber;
    cacheReadTokens: z.ZodNumber;
    cacheWriteTokens: z.ZodNumber;
    steps: z.ZodNumber;
    llmMs: z.ZodNumber;
    ttftMs: z.ZodNumber;
    ttftSteps: z.ZodNumber;
    decodeMs: z.ZodNumber;
    decodeTokens: z.ZodNumber;
    usageComplete: z.ZodBoolean;
    turn: z.ZodNumber;
    hostStep: z.ZodNumber;
    finalized: z.ZodBoolean;
}, z.core.$strict>;
type TurnEntry = z.infer<typeof turnEntrySchema>;
interface TurnStatsState {
    readonly turns: Readonly<Record<string, TurnEntry>>;
}
/** Convert the host TokenUsage shape into the disjoint buckets the stats view consumes. */
export declare function harnessTokenUsage(usage: TokenUsage | undefined): HarnessTokenUsage | undefined;
/** Zeroed per-turn accumulator. `usageComplete` stays true until a step lacks usage. */
export declare function emptyTurnStats(): HarnessTurnStats;
/** Build a valid record from an engine-reported step, or undefined when no completion time is usable. */
export declare function harnessStepRecord(turn: number, hostStep: number, step: number, event: {
    readonly startedAt?: number;
    readonly firstTokenAt?: number;
    readonly completedAt: number;
    readonly usage?: TokenUsage;
}): HarnessStepRecord | undefined;
/** Fold one settled request into a turn accumulator. */
export declare function applyStepRecord(stats: HarnessTurnStats, record: HarnessStepRecord): HarnessTurnStats;
/** Apply an authoritative whole-turn usage reading over the request-by-request sum. */
export declare function applyTurnUsage(stats: HarnessTurnStats, usage: TokenUsage | undefined): HarnessTurnStats;
declare function aggregate(state: TurnStatsState): HarnessSessionStats | null;
/** Whole-session projection folded from plugin records; `null` until the first external turn is recorded. */
export declare const turnStatsProjection: {
    key: "harnessStats";
    stateVersion: number;
    stateSchema: z.ZodObject<{
        turns: z.ZodRecord<z.ZodString, z.ZodObject<{
            uncachedInputTokens: z.ZodNumber;
            outputTokens: z.ZodNumber;
            cacheReadTokens: z.ZodNumber;
            cacheWriteTokens: z.ZodNumber;
            steps: z.ZodNumber;
            llmMs: z.ZodNumber;
            ttftMs: z.ZodNumber;
            ttftSteps: z.ZodNumber;
            decodeMs: z.ZodNumber;
            decodeTokens: z.ZodNumber;
            usageComplete: z.ZodBoolean;
            turn: z.ZodNumber;
            hostStep: z.ZodNumber;
            finalized: z.ZodBoolean;
        }, z.core.$strict>>;
    }, z.core.$strict>;
    init: () => {
        turns: {};
    };
    apply: (state: NoInfer<TurnStatsState>, event: import("@deepseek-ai/dsh-session").SessionEvent) => TurnStatsState;
    wire: {
        viewSchema: z.ZodNullable<z.ZodObject<{
            uncachedInputTokens: z.ZodNumber;
            outputTokens: z.ZodNumber;
            cacheReadTokens: z.ZodNumber;
            cacheWriteTokens: z.ZodNumber;
            steps: z.ZodNumber;
            llmMs: z.ZodNumber;
            ttftMs: z.ZodNumber;
            ttftSteps: z.ZodNumber;
            decodeMs: z.ZodNumber;
            decodeTokens: z.ZodNumber;
            usageComplete: z.ZodBoolean;
            turns: z.ZodNumber;
        }, z.core.$strict>>;
        view: typeof aggregate;
        summary: false;
    };
};
export {};
//# sourceMappingURL=stats.d.ts.map