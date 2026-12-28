import type { Context } from '@deepseek-ai/cordis';
import type { Agent } from '@deepseek-ai/dsh-agent';
import { type ToolCallBlock } from '@deepseek-ai/dsh-llm';
import type { Session, SessionEvent } from '@deepseek-ai/dsh-session';
import type { ToolExecutionResult } from '@deepseek-ai/dsh-tools';
import type { EngineTool } from './preferences.ts';
import type { HarnessEngineToolDetail } from './types.ts';
type Step = {
    turn: number;
    step: number;
};
export declare function waitForSnapshot(ctx: Context, agent: Agent, signal: AbortSignal): Promise<void>;
export declare function trackStep(session: Session, event: SessionEvent): void;
/** The step currently open for a Session, when one has started and has not ended. */
export declare function currentStep(session: Session): Step | undefined;
export declare function toolCall(name: string, args: unknown): ToolCallBlock;
export declare function recordCalls(session: Session, calls: ToolCallBlock[]): Step | undefined;
/** 先显示活动，完成时把调用和结果一起写入对话。 */
export declare function beginTool(session: Session, call: ToolCallBlock): ((result?: ToolExecutionResult) => void) | undefined;
export interface ExternalTool {
    readonly callId: string;
    readonly title: string;
    readonly toolKind?: string | undefined;
    readonly status: EngineTool['status'];
    /** Display name of the engine, carried into the card when detail is present. */
    readonly engineName?: string | undefined;
    /** Engine tool name, input, output, exit status, and diffs for this state. */
    readonly detail?: HarnessEngineToolDetail | undefined;
}
export interface ExternalToolRecord {
    /** Replace the pending detail snapshot with a newer engine state; appends nothing. */
    update(detail: HarnessEngineToolDetail): void;
    /** Append the result once; later states of the same call are ignored. */
    finish(status: 'completed' | 'failed' | 'unreported', detail?: HarnessEngineToolDetail): void;
}
/** Keep live status and the tool result consistent when a backend omits the terminal update. */
export declare function unfinishedToolFailed(completed: boolean, detail?: {
    readonly error?: string;
    readonly exitCode?: number;
}): boolean;
/** Bound and copy the latest engine tool snapshot; undefined when the engine supplied nothing structured. */
export declare function sanitizeToolDetail(detail: HarnessEngineToolDetail | undefined): HarnessEngineToolDetail | undefined;
/** A one-line, bounded summary for status rows; falls back to the engine title. */
export declare function summarizeToolDetail(detail: HarnessEngineToolDetail | undefined, fallback: string): string;
/**
 * Mirror one engine-run tool as native observation events. It never enters the model tool list,
 * so the host only renders the card and cannot execute the operation a second time.
 * @param session - active Session with a recorded request step.
 * @param engine - engine identity shown in the arguments body.
 * @param tool - engine-reported state; later states reuse the returned record.
 * @returns the result writer, or undefined outside a model step.
 */
export declare function beginExternalTool(session: Session, engine: string, tool: ExternalTool): ExternalToolRecord | undefined;
export {};
//# sourceMappingURL=native-tools.d.ts.map