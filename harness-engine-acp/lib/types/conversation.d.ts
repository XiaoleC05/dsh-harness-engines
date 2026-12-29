/**
 * One Session's persistent ACP conversation: a long-lived agent process, one ACP session created or resumed when the
 * conversation opens, and one `session/prompt` per engine turn.
 * @module
 */
import { type SessionUpdate, type StopReason, type Usage } from '@agentclientprotocol/sdk';
import type { TokenUsage } from '@deepseek-ai/dsh-llm/types';
import type { HarnessEngineConversation, HarnessEngineOpenRequest, HarnessEngineTurnOutcome, HarnessEngineTurnRequest } from 'dsh-harness';
import type { SubprocessHandle, SubprocessSpawnSpec } from '@deepseek-ai/dsh-subprocess';
/** Resolved process, protocol, and teardown settings of one ACP engine. */
export interface AcpConversationSpec {
    /** Engine display name used in failure messages. */
    readonly displayName: string;
    /** Executable started for each conversation. */
    readonly command: string;
    /** Arguments before model arguments are inserted. */
    readonly args: readonly string[];
    /** Model and effort arguments inserted into `args`; `{model}` and `{effort}` are replaced. */
    readonly modelArgs?: {
        readonly insertAt: number;
        readonly model: readonly string[];
        readonly effort: readonly string[];
    };
    /** ACP session configuration options that receive the model and the effort. */
    readonly configOptions?: {
        readonly model?: string;
        readonly effort?: string;
    };
    readonly discoverModel?: boolean;
    /** Receives the agent's advertised `models` catalog from session/new, resume, or load; with `modelsFromAcpConfigOptions`, also the final `{ configOptions }` snapshot after startup model selection. */
    readonly onModels?: (models: unknown) => void;
    /** Submit the final startup `configOptions` snapshot to `onModels` for agents that advertise models only as a model config option. */
    readonly modelsFromAcpConfigOptions?: boolean;
    /** Read per-request usage and timings from the Kimi CLI wire.jsonl when ACP omits usage and step events. */
    readonly wireStats?: boolean;
    /** Override KIMI_CODE_HOME when `wireStats` is enabled (for custom layouts and tests). */
    readonly wireStatsHomeDir?: string;
    /** Poll interval in milliseconds for live wireStats step and context updates during a turn; defaults to 500. */
    readonly wirePollIntervalMs?: number;
    /** Maximum wait for Kimi background notification cycles to settle before a new prompt; defaults to 30 minutes. */
    readonly wireBackgroundWaitMs?: number;
    /** Poll interval while waiting for Kimi background notification cycles to settle; defaults to 100 ms. */
    readonly wireBackgroundPollMs?: number;
    /** Treat `session/prompt` `response.usage` as whole-turn billing totals, never single-request context occupancy. */
    readonly cumulativePromptUsage?: boolean;
    /** A projection seed that carries usage but does not supersede the model or a confirmed live limit. */
    readonly placeholderContextWindow?: number;
    /** Whether a model id is already in the engine's live catalog; an initially unadvertised catalog model may still be requested and is verified by the echoed value. */
    readonly isCatalogModel?: (value: string) => boolean;
    /** Authentication method used when the agent answers `auth_required`. */
    readonly authenticate?: {
        readonly methodId: string;
    };
    /** Resumption methods tried in order for a recorded conversation. */
    readonly resume: readonly ('resume' | 'load')[];
    /** Bound for each startup request, in milliseconds. */
    readonly startTimeoutMs: number;
    /** Wait for the agent to end a cancelled prompt before the process is closed, in milliseconds. */
    readonly cancelGraceMs: number;
    /** Grace after stdin EOF before the process range is terminated, in milliseconds. */
    readonly disposeEofGraceMs: number;
    /** Grace between termination tiers, in milliseconds. */
    readonly disposeGraceMs: number;
    /** Shared subprocess service spawn operation. */
    readonly spawn: (spec: SubprocessSpawnSpec) => SubprocessHandle;
    /** Host diagnostic sink. */
    readonly warn: (message: string, error: unknown) => void;
    /** Optional observer for the model selection receipt stages (`accepted`, then `completed`). */
    readonly onModelReceipt?: (receipt: AcpModelSelectionReceipt) => void;
}
/** Evidence recorded for one model selection attempt; `upstreamConfirmed` is never inferred from ACP RPC success. */
export interface AcpModelPlan {
    /** `config` means an ACP config option was echoed; `argv` means the value only reached process arguments. */
    readonly transport: 'config' | 'argv';
    readonly modelOptionId?: string;
    readonly modelValue?: string;
    readonly effortOptionId?: string;
    readonly effortValue?: string;
}
export interface AcpModelSelectionReceipt {
    readonly provider: string;
    readonly requested: {
        readonly model: string;
        readonly reasoningEffort?: string;
    };
    /** The validated plan before sending `session/set_config_option`. */
    readonly accepted: AcpModelPlan;
    /** Set only after the CLI response (or an allowed argv-only admission) has been checked. */
    readonly completed: AcpModelPlan | null;
    /** No ACP config echo can prove the upstream provider used this model. */
    readonly upstreamConfirmed: false;
}
/** ACP conversation handle exposing its startup model receipt for diagnostics/tests. */
export interface AcpConversation extends HarnessEngineConversation {
    readonly modelReceipt: AcpModelSelectionReceipt | undefined;
}
export declare function turnUsage(usage: Usage | null | undefined): TokenUsage | undefined;
/**
 * Read token usage from a prompt response. Standard ACP carries `usage`; Grok 2.x puts the same reading under
 * `_meta.usage` (or flat in `_meta`) with `cacheCreationTokens` and `reasoningTokens` names.
 * @param response - settled `session/prompt` response.
 * @returns the provider reading in standard ACP field names, before normalization.
 */
export declare function promptUsage(response: {
    readonly usage?: Usage | null;
    readonly _meta?: unknown;
}): Usage | undefined;
/**
 * Distinguish one model call from a multi-call turn aggregate. The aggregate sums every call's prompt and
 * must never be published as the latest context reading. Besides Grok's `_meta.modelCalls > 1`, ZCode's
 * `turnResult` (`_meta.zcode.usage`) and MiniMax Code's `_meta["minimax-code/turn"]` always sum the whole turn.
 * @param response - settled `session/prompt` response.
 * @returns the provider reading and whether it aggregates several model calls.
 */
export declare function promptUsageReading(response: {
    readonly usage?: Usage | null;
    readonly _meta?: unknown;
}): {
    readonly usage: Usage;
    readonly aggregated: boolean;
} | undefined;
/**
 * Build the process argv: `args` with the model arguments inserted, placeholders replaced.
 * @param spec - engine process settings.
 * @param model - the Session's engine model id.
 * @param effort - the Session's effort, when chosen; effort arguments are omitted otherwise.
 * @returns the executable followed by its arguments.
 */
export declare function conversationArgv(spec: AcpConversationSpec, model: string, effort: string | undefined): string[];
/**
 * Map an ACP stop reason to the turn outcome.
 * @param reason - stop reason of `session/prompt`.
 * @param displayName - engine name for the failure message.
 * @returns the terminal outcome; an unknown future reason is a failure, never a completion.
 */
export declare function stopOutcome(reason: StopReason, displayName: string): HarnessEngineTurnOutcome;
/**
 * Drop the accumulated and terminal tool call facts of a turn whose prompt settled.
 * @param request - the finished turn.
 */
export declare function clearToolCallState(request: HarnessEngineTurnRequest): void;
/**
 * Flush any prose that straggled in after settlement as answer text — turn output is never dropped — and
 * drop the turn's narrative segmentation.
 * @param request - the finished turn.
 */
export declare function clearNarrativeState(request: HarnessEngineTurnRequest): void;
/**
 * Forward one session update of the active turn as an engine event.
 *
 * Prose is classified by protocol order, never by content: message chunks buffer into the turn's one open
 * message run (`AcpTurnNarrative`) and become the answer only when the turn settles with the run still open.
 * Thoughts stream as reasoning immediately; narration flushed ahead of a tool event keeps the protocol order
 * and is itself emitted as reasoning (collapsed, per user decision 1A), so only the trailing answer renders
 * as body text.
 * @param update - the ACP session update.
 * @param request - the active turn.
 */
export declare function forwardUpdate(update: SessionUpdate, request: HarnessEngineTurnRequest): void;
/**
 * Open a Session's ACP conversation: start the agent process, initialize, create or resume the ACP session, and
 * apply the model. A failure releases the process before rejecting.
 * @param spec - engine process and protocol settings.
 * @param request - Session, model, directory, environment, recorded conversation, and cancellation.
 * @returns the live conversation.
 */
export declare function openAcpConversation(spec: AcpConversationSpec, request: HarnessEngineOpenRequest): Promise<AcpConversation>;
//# sourceMappingURL=conversation.d.ts.map