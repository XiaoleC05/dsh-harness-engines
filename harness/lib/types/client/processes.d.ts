import type { Context } from '@deepseek-ai/cordis';
import type { SessionPanelActivityItem } from '@deepseek-ai/dsh-client-ui-session-panel/client';
import { type EngineProcessStatus } from '../preferences.ts';
import { type ObservableSnapshot } from '@deepseek-ai/dsh-client-store';
import type { SessionId } from '@deepseek-ai/dsh-session/types';
import { type ProcessTranslate } from './process-locales.ts';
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
/** Inputs shared by the pure activity builders; tests and the observer supply their own clock/translator. */
export interface ActivityProjectionOptions {
    /** Localized copy; defaults to the Chinese process dictionary. */
    readonly t?: ProcessTranslate;
    /** Clock fallback when neither the engine nor the observation supplied a timestamp. */
    readonly now?: number;
    /** First-observation timestamp for an item, kept stable across snapshots by the observer. */
    readonly observedAt?: (id: string) => number | undefined;
    /** Stop callback attached only while the process is active. */
    readonly stop?: () => Promise<boolean>;
    /** Host sub-session facts; absent when the host bridge is unavailable, keeping every row expand-only. */
    readonly bridge?: SubagentBridge | undefined;
}
/**
 * Host sub-session facts used to align engine subagents with the native
 * Subagents section: rows the native catalog already lists are not repeated,
 * and engine subagents resolving to a known child session navigate there.
 */
export interface SubagentBridge {
    /** Child session ids the native catalog projection lists for this session. */
    readonly catalogIds: ReadonlySet<string>;
    /** Session ids the host session list currently knows. */
    readonly sessionIds: ReadonlySet<string>;
    /** Open a child session in the main conversation; absent when navigation is unavailable. */
    readonly open: ((childSessionId: string) => void) | undefined;
}
/** Project the engine's subagents into native session-panel activity items. */
export declare function subagentActivities(engine: EngineProcessStatus, options?: ActivityProjectionOptions): SessionPanelActivityItem[];
/** Project the engine process into its single native session-panel activity item. */
export declare function processActivity(engine: EngineProcessStatus, options?: ActivityProjectionOptions): SessionPanelActivityItem;
export declare function registerActivities(ctx: Context): void;
//# sourceMappingURL=processes.d.ts.map