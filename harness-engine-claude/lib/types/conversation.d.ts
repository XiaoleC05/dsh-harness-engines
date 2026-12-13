/**
 * One Session's Claude Code conversation: a long-lived `claude -p` process speaking stream-json,
 * and one user message per engine turn. Claude Code 2.1 has no `acp` command; this is the CLI's
 * stream-json control protocol (`--permission-prompt-tool stdio`).
 * @module
 */
import type { HarnessEngineConversation, HarnessEngineOpenRequest } from 'dsh-harness';
import type { SubprocessHandle, SubprocessSpawnSpec } from '@deepseek-ai/dsh-subprocess';
/** Resolved process and teardown settings of one Claude Code engine. */
export interface ClaudeConversationSpec {
    /** Engine display name used in failure messages. */
    readonly displayName: string;
    /** Executable started for each conversation. */
    readonly command: string;
    /** Arguments before `--model`, `--effort`, and `--resume`. */
    readonly args: readonly string[];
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
/**
 * Build the process argv. Model, effort, and resume are appended so a profile can replace `args`
 * without restating them.
 * @param spec - engine process settings.
 * @param model - the Session's model id.
 * @param effort - the Session's effort, when chosen.
 * @param resume - recorded Claude session id, when reopening.
 * @param systemPromptFile - file holding the Session's rendered prompt, appended to Claude's own.
 * @param mcpConfigFile - file holding the MCP servers of this conversation, when the Host offers any.
 * @returns the executable followed by its arguments.
 */
export declare function claudeArgv(spec: ClaudeConversationSpec, model: string, effort: string | undefined, resume: string | undefined, systemPromptFile?: string, mcpConfigFile?: string): string[];
/**
 * Open a Claude Code conversation. A failure releases the process before rejecting.
 * @param spec - engine process settings.
 * @param request - Session, model, directory, environment, recorded conversation, and cancellation.
 * @returns the live conversation.
 */
export declare function openClaudeConversation(spec: ClaudeConversationSpec, request: HarnessEngineOpenRequest): Promise<HarnessEngineConversation>;
//# sourceMappingURL=conversation.d.ts.map