import type { TokenUsage } from '@deepseek-ai/dsh-llm/types';
/** One settled internal model request extracted from a wire `step.end` event. */
export interface WireStepRecord {
    readonly startedAt?: number;
    readonly firstTokenAt?: number;
    readonly completedAt: number;
    readonly usage?: TokenUsage;
}
/** Aggregated wire statistics for one engine turn. */
export interface WireTurnSummary {
    readonly steps: readonly WireStepRecord[];
    /** True when at least one step settled and every emitted step carried a valid usage reading. */
    readonly complete: boolean;
    /** Exact cumulative billing buckets summed over every step; present only when `complete`. */
    readonly turnUsage?: TokenUsage;
    /** Usage of the last request that reported usage (its prompt side approximates current context occupancy). */
    readonly lastUsage?: TokenUsage;
}
/**
 * Convert Kimi's wire usage buckets (`inputOther` = uncached input, `inputCacheRead`,
 * `inputCacheCreation`, `output`) into the host's disjoint `TokenUsage` shape.
 * @param raw - raw `usage` object from a `step.end` event.
 * @returns normalized usage, or undefined when required counters are absent or invalid.
 */
export declare function wireStepUsage(raw: unknown): TokenUsage | undefined;
/**
 * Reads one Kimi session's `wire.jsonl` incrementally per engine turn. Only steps whose `step.begin`
 * appears after `beginTurn()`'s byte baseline are attributed to that turn; `drain()` waits for the
 * trailing `step.end` lines that Kimi flushes after `session/prompt` has already answered.
 */
export declare class KimiWireStats {
    private readonly homeDir;
    private readonly sessionId;
    private file;
    private readOffset;
    private pending;
    private begins;
    private order;
    private steps;
    private completed;
    private pendingUsage;
    private emitted;
    private measuredContext;
    private deliveredCount;
    private contextTokensValue;
    private initialized;
    private turnOpen;
    private turnDelivered;
    private readonly validSession;
    constructor(homeDir: string, sessionId: string);
    /** Resolve the Kimi data home the same way the CLI does. */
    static defaultHomeDir(): string;
    /**
     * Start a DSH turn. The first turn snapshots the current end of the wire log so pre-existing history is excluded.
     * Later turns first absorb any Kimi-initiated background notification cycles written after the previous DSH turn;
     * their settled steps are carried into this turn so their usage is not skipped by a new EOF baseline.
     */
    beginTurn(): void;
    /** Mark the end of a DSH turn so later wire rows belong to Kimi background cycles, not this turn. */
    endTurn(): void;
    /** Clear per-turn bookkeeping while keeping the continuous wire read offset and partial line. */
    private resetTurn;
    /** Kimi's latest measured context size from `token_counting.*` rows since `beginTurn` (or `drainNew`), cached in memory. */
    get contextTokens(): number | undefined;
    /**
     * Wait until Kimi has no open wire turn, absorbing background notification cycles that started after the previous
     * ACP prompt settled. Returns false on timeout or cancellation; the caller decides how to report that state.
     */
    waitForIdle(options?: {
        readonly timeoutMs?: number;
        readonly intervalMs?: number;
        readonly signal?: AbortSignal;
    }): Promise<boolean>;
    /** Read newly appended wire rows and return settled steps not yet returned by an earlier call. */
    drainNew(): readonly WireStepRecord[];
    /**
     * Poll until every `step.begin` observed in this turn has its `step.end` and no partial line is
     * buffered, or the bounded timeout expires. Never rejects; partial results stay available.
     */
    drain(options?: {
        readonly timeoutMs?: number;
        readonly intervalMs?: number;
        readonly signal?: AbortSignal;
    }): Promise<void>;
    /** Current turn's settled steps in completion order plus their exact turn totals when complete. */
    summary(): WireTurnSummary;
    private settled;
    /**
     * Kimi writes `usage.record` as soon as the model request settles, while `step.end` is delayed until its tools
     * finish. Publish the settled request now so long tool/subagent calls do not hide usage and context; a later
     * `step.end` only closes the step and never bills it twice.
     */
    private emitPendingUsage;
    /** Emit steps whose `step.end` carried no usage and had no later `usage.record` by the time the turn settles. */
    private finalizeUnusedSteps;
    private resolveFile;
    private readNew;
    private consume;
}
//# sourceMappingURL=wire-stats.d.ts.map