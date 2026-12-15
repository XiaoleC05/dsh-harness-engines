import type { Agent } from '@deepseek-ai/dsh-agent';
import type { SessionEvent } from '@deepseek-ai/dsh-session';
import type { TurnMetrics } from './preferences.ts';
import type { HarnessBinding } from './types.ts';
export declare class NativeMetrics {
    private readonly turns;
    record(agent: Agent, event: SessionEvent, binding?: HarnessBinding | null): TurnMetrics | undefined;
}
//# sourceMappingURL=metrics.d.ts.map