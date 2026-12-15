import type { Agent } from '@deepseek-ai/dsh-agent';
import type { Context } from '@deepseek-ai/cordis';
import type { HarnessEngine } from './types.ts';
import type { CheckRow } from './preferences.ts';
export declare function executable(command: string): Promise<string | undefined>;
export declare function network(base: string | undefined, signal: AbortSignal): Promise<string>;
export declare function diagnose(engine: HarnessEngine, signal: AbortSignal, selected?: Record<string, string>): Promise<CheckRow>;
/** 只发送固定短句，不附带用户会话或工具。 */
export declare function probeModel(ctx: Context, agent: Agent, route: {
    provider: string;
    model: string;
}, signal: AbortSignal, external?: {
    engine: HarnessEngine;
    env: Record<string, string>;
}): Promise<string>;
//# sourceMappingURL=diagnostics.d.ts.map