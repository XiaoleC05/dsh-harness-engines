/**
 * One Session's Codex conversation: a long-lived `codex app-server --stdio` process.
 * Each model step is one `turn/start` on a thread created with `thread/start` or reopened with `thread/resume`.
 * @module
 */
import type { HarnessEngineConversation, HarnessEngineOpenRequest, HarnessEngineTurnRequest } from 'dsh-harness';
import type { SubprocessHandle, SubprocessSpawnSpec } from '@deepseek-ai/dsh-subprocess';
/** Resolved process and teardown settings of one Codex engine. */
export interface CodexConversationSpec {
    /** Engine display name used in failure messages. */
    readonly displayName: string;
    /** Executable started for each conversation. */
    readonly command: string;
    /** Arguments of the executable, normally `app-server` and `--stdio`. */
    readonly args: readonly string[];
    /** Native MCP server names from the resolved Codex settings, used only when capabilities are present. */
    readonly nativeMcpServers?: readonly string[];
    /** Bound for startup, in milliseconds. */
    readonly startTimeoutMs: number;
    /** Wait for a cancelled turn to finish before the process is released, in milliseconds. */
    readonly cancelGraceMs: number;
    /** Grace after stdin EOF before the process range is terminated, in milliseconds. */
    readonly disposeEofGraceMs: number;
    /** Grace between termination tiers, in milliseconds. */
    readonly disposeGraceMs: number;
    /** Shared subprocess service spawn operation. */
    readonly spawn: (spec: SubprocessSpawnSpec) => SubprocessHandle;
    /** Host diagnostic sink. */
    readonly warn: (message: string, error: unknown) => void;
}
/** The capability-bearing part of an open request; legacy hosts omit `capabilities`. */
type CapabilityRequest = Pick<HarnessEngineOpenRequest, 'mcpServers'> & {
    readonly capabilities?: {
        readonly nativeMcp: Readonly<Record<string, boolean>>;
    };
};
/**
 * Enforce a resolved capability policy through app-server config overrides.
 * Legacy requests without capabilities return no arguments and keep Codex discovery unchanged.
 */
export declare function capabilityOverrides(request: CapabilityRequest, nativeMcpServers?: readonly string[]): string[];
export declare function providerOverrides(env: Readonly<Record<string, string>>): string[];
type Ask = NonNullable<HarnessEngineTurnRequest['ask']>;
export declare function askForm(ask: Ask, raw: Record<string, unknown>): Promise<{
    action: string;
    content: {
        [k: string]: string | number | boolean;
    };
    _meta: null;
} | undefined>;
/**
 * Open a Codex app-server conversation. A failure releases the process before rejecting.
 * @param spec - engine process settings.
 * @param request - Session, model, directory, environment, recorded thread, and cancellation.
 * @returns the live conversation.
 */
export declare function openCodexConversation(spec: CodexConversationSpec, request: HarnessEngineOpenRequest): Promise<HarnessEngineConversation>;
export {};
//# sourceMappingURL=conversation.d.ts.map