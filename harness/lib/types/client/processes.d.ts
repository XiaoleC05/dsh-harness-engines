import type { Context } from '@deepseek-ai/cordis';
import { type EngineProcessStatus } from '../preferences.ts';
import { type ObservableSnapshot } from '@deepseek-ai/dsh-client-store';
import type { SessionId } from '@deepseek-ai/dsh-session/types';
/** Lifecycle of the external process reading. */
export type ProcessStatus = 'idle' | 'loading' | 'ready' | 'error';
export interface ProcessSnapshot {
    /** Last valid engine status; kept while a refresh is failing. */
    readonly engine: EngineProcessStatus | null;
    /** idle: no external binding; loading: first read; ready: last read succeeded; error: last read failed. */
    readonly status: ProcessStatus;
    /** Latest read failure while status is 'error'. */
    readonly error: string | null;
    /** Time the last accepted snapshot changed, or null before the first success. */
    readonly updatedAt: number | null;
    /** Whether another automatic retry is scheduled after a failed read. */
    readonly retrying: boolean;
}
export interface ProcessSource extends ObservableSnapshot<ProcessSnapshot> {
    /** Retry an immediate read and renew the bounded auto-retry budget. */
    refresh(): void;
}
/** Delays after consecutive failed reads; no further automatic attempt follows the last one. */
export declare const PROCESS_RETRY_DELAYS: readonly [1000, 2000, 4000];
/** 一个会话只需要一个轮询。 */
export declare function observeProcesses(ctx: Context, sessionId: SessionId): ProcessSource;
/** Whether an engine process is actively working for its Session. */
export declare function isProcessBusy(engine: EngineProcessStatus): boolean;
export declare function registerActivities(ctx: Context): void;
//# sourceMappingURL=processes.d.ts.map