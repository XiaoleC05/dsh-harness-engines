import type { Context } from '@deepseek-ai/cordis';
import { type EngineProcessStatus } from '../preferences.ts';
import { type ObservableSnapshot } from '@deepseek-ai/dsh-client-store';
import type { SessionId } from '@deepseek-ai/dsh-session/types';
export interface ProcessSnapshot {
    readonly engine: EngineProcessStatus | null;
}
/** 一个会话只需要一个轮询。 */
export declare function observeProcesses(ctx: Context, sessionId: SessionId): ObservableSnapshot<ProcessSnapshot>;
export declare function registerActivities(ctx: Context): void;
//# sourceMappingURL=processes.d.ts.map