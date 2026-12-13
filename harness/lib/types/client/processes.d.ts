/** Session activity. Command lines, process environments and task output stay out of the header. */
import type { Context } from '@deepseek-ai/cordis';
import { type EngineProcessStatus, type HarnessSubagent } from '../preferences.ts';
import { type ObservableSnapshot } from '@deepseek-ai/dsh-client-store';
import type { SessionId } from '@deepseek-ai/dsh-session/types';
export interface ProcessSnapshot {
    readonly engine: EngineProcessStatus | null;
    readonly jobs: number;
}
/** The header and composer share one job stream and polling loop while either is mounted. */
export declare function observeProcesses(ctx: Context, sessionId: SessionId): ObservableSnapshot<ProcessSnapshot>;
export declare function activeSubagent({ status }: {
    status: HarnessSubagent['status'] | 'idle';
}): boolean;
//# sourceMappingURL=processes.d.ts.map