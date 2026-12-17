import type { Agent } from '@deepseek-ai/dsh-agent';
import type { Context } from '@deepseek-ai/cordis';
import type { HarnessEngine } from './types.ts';
import type { CheckRow } from './preferences.ts';
export declare function executable(command: string): Promise<string | undefined>;
export declare function network(base: string | undefined, signal: AbortSignal): Promise<string>;
export declare function diagnose(engine: HarnessEngine, signal: AbortSignal, selected?: Record<string, string>): Promise<CheckRow>;
/** Structured probe receipt; accepted/completed never imply upstream identity confirmation. */
export interface ProbeReceipt {
    readonly accepted: boolean;
    readonly completed: boolean;
    readonly upstreamConfirmed: false;
    readonly message: string;
}
/**
 * 只发送固定短句，不附带用户会话或工具。
 * accepted 来自会话/CLI 的交付或首个模型事件；completed 仅表示收到完成的非空回复；
 * upstreamConfirmed 永远为 false，没有独立上游证据时不能由前两阶段推出。
 */
export declare function probeModelReceipt(ctx: Context, agent: Agent, route: {
    provider: string;
    model: string;
}, signal: AbortSignal, external?: {
    engine: HarnessEngine;
    env: Record<string, string>;
}): Promise<ProbeReceipt>;
/** 旧控制台的兼容返回：保持原有的字符串结果。 */
export declare function probeModel(ctx: Context, agent: Agent, route: {
    provider: string;
    model: string;
}, signal: AbortSignal, external?: {
    engine: HarnessEngine;
    env: Record<string, string>;
}): Promise<string>;
//# sourceMappingURL=diagnostics.d.ts.map