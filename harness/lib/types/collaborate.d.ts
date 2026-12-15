import type { Context } from '@deepseek-ai/cordis';
import type { Agent } from '@deepseek-ai/dsh-agent';
import type { TurnMetrics } from './preferences.ts';
export declare function collaborate(ctx: Context, parent: Agent, payload: unknown, signal: AbortSignal, metrics: readonly TurnMetrics[]): Promise<{
    provider: string;
    model: string;
    status: string;
    text: string;
}[]>;
//# sourceMappingURL=collaborate.d.ts.map