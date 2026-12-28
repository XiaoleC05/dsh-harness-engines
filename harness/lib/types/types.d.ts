/**
 * Engine registrations, Session bindings, and engine conversation records of the harness router.
 * @module dsh-harness/types
 */
import type { Agent } from '@deepseek-ai/dsh-agent/types';
import type { TokenUsage } from '@deepseek-ai/dsh-llm/types';
import type { HarnessSubagent } from './preferences.ts';
export type { HarnessSubagent } from './preferences.ts';
/** The engine, preset, and model route a Session's model steps are bound to from its first model step on. */
export interface HarnessBinding {
    /** Engine identity: a registered engine's `id`, or `deepseek-harness` for the native Agent loop. */
    readonly engine: string;
    /** Agent preset the Session ran at binding; absent in a composition without a preset roster. */
    readonly preset?: string;
    /** Provider route of the bound model. */
    readonly provider: string;
    /** Provider-owned model id. */
    readonly model: string;
    /** Explicit reasoning effort; absent when the adapter default applies. */
    readonly reasoningEffort?: string;
    /** Agent teamwork state at binding; absent on records written before this snapshot existed. */
    readonly collaboration?: boolean;
}
/** One external engine conversation that holds a Session's engine-side context. */
export interface HarnessEngineSessionRecord {
    /** Engine identity that owns the conversation. */
    readonly engine: string;
    /** Engine-issued conversation id the next turn resumes. */
    readonly externalSessionId: string;
    /** Absolute directory the conversation was opened in. */
    readonly cwd: string;
}
/** The latest Session message whose content an external engine accepted. */
export interface HarnessDeliveredRecord {
    /** Engine identity that accepted the input. */
    readonly engine: string;
    /** Conversation that accepted the input. */
    readonly externalSessionId: string;
    /** Id of the last Session message delivered to that conversation. */
    readonly throughMessageId: string;
}
/** Recovered external conversation of one engine for one Session. */
export interface HarnessEngineSessionState {
    /** Engine-issued conversation id. */
    readonly externalSessionId: string;
    /** Absolute directory the conversation was opened in. */
    readonly cwd: string;
    /** Id of the last Session message the conversation accepted, or null before the first delivery. */
    readonly deliveredThrough: string | null;
    /** Whether the record lies in a fork-inherited prefix, so the conversation belongs to the source Session. */
    readonly inherited: boolean;
}
/** How an engine answers one operation that needs permission. */
export type HarnessPermissionMode = 'allow' | 'ask' | 'reject';
/**
 * How an engine answers operations that need permission. The Session's current
 * permission preset selects the mode; `ask` routes the request to the human
 * through `ctx.approval`, whose session policy still applies.
 */
export interface HarnessPermissionPolicy {
    /** Mode by permission preset name, such as `workspace-write` or `danger-full-access`. */
    readonly presets: Readonly<Record<string, HarnessPermissionMode>>;
    /** Mode for a preset absent from `presets`, and for a composition without permission presets. */
    readonly fallback: HarnessPermissionMode;
}
/** Input modality an engine model accepts; the vocabulary mirrors `ModelModality` of `ctx.llm`. */
export type HarnessEngineModality = 'text' | 'image';
/** One model an engine route lists in the model catalog. */
export interface HarnessEngineModel {
    /** Engine model id passed to the engine. */
    readonly id: string;
    /** Display name. */
    readonly name: string;
    /** Combined request and response context in tokens, when known. */
    readonly contextWindow?: number;
    /** Selectable reasoning efforts from least to greatest, passed to the engine unchanged. */
    readonly efforts?: readonly string[];
    /** Effort used when a Session selects none; must be one of `efforts`. */
    readonly defaultEffort?: string;
    /**
     * Input modalities the model accepts; omission declares text only.
     * A model that lists `image` receives the Session's images in its turn, and the route advertises
     * image input to the host, which then admits image prompts for it.
     */
    readonly inputModalities?: readonly HarnessEngineModality[];
}
/** One provider route an engine answers. */
export interface HarnessEngineRoute {
    /** Provider group name in model selectors. */
    readonly displayName: string;
    /** Models the route lists; the route accepts no other model id. */
    readonly models: readonly HarnessEngineModel[];
    /** Literal environment entries for the engine process. */
    readonly env: Readonly<Record<string, string>>;
    /** Environment entries resolved from credential references at each process start, keyed by variable name. */
    readonly credentialEnv: Readonly<Record<string, string>>;
}
/** One MCP server an engine mounts for a conversation. */
export interface HarnessEngineMcpServer {
    /** Server name the client addresses; Claude Code prefixes its tools with it. */
    readonly name: string;
    /** Streamable HTTP endpoint. */
    readonly url: string;
    /** Request headers that bind the endpoint to this Session. */
    readonly headers?: Readonly<Record<string, string>>;
}
/** One skill enabled for an engine by the Skills Console capability policy. */
export interface HarnessEngineSkill {
    /** Catalog variant id. */
    readonly id: string;
    /** Skill name the engine and the Host address it by. */
    readonly name: string;
    /** Short description from the skill's frontmatter. */
    readonly description: string;
    /** Host path of the skill file to read before applying it; absent for virtual or non-file-backed skills. */
    readonly path?: string;
    /** Whether the skill only exists in the DSH skill registry and is loaded with the `skill` tool. */
    readonly virtual?: boolean;
    /** Origin of the variant; `dsh` for skills registered with the DSH skill registry. */
    readonly origin: string;
}
/** Unified skill and MCP selection resolved for one engine from the Skills Console catalog. */
export interface HarnessEngineCapabilities {
    /** Normalized catalog engine id the selection was resolved for (`deepseek-harness` becomes `dsh`). */
    readonly engine: string;
    /** Enabled, supported, valid skills, deduplicated by name in catalog order. */
    readonly skills: readonly HarnessEngineSkill[];
    /** Native MCP servers owned by this engine: server name to effective enabled state. */
    readonly nativeMcp: Readonly<Record<string, boolean>>;
    /** DSH MCP servers reachable through the loopback bridge: server name to enabled state. */
    readonly dshMcp: Readonly<Record<string, boolean>>;
}
/** One Session's request to open or resume its external engine conversation. */
export interface HarnessEngineOpenRequest {
    /** Live Agent whose Session the conversation serves. */
    readonly agent: Agent;
    /** Provider route the Session is bound to. */
    readonly provider: string;
    /** Engine model id from the Session's binding. */
    readonly model: string;
    /** Engine reasoning effort from the Session's binding, when one is chosen. */
    readonly reasoningEffort?: string;
    /** Absolute directory the conversation works in. */
    readonly cwd: string;
    /** Process environment entries: the route's `env` plus its resolved credentials. */
    readonly env: Readonly<Record<string, string>>;
    /**
     * Rendered system prompt of this Session, including an adapter note about the engine's own tools.
     * Engines append it after their default system prompt; engines that accept no system prompt send
     * it ahead of the first turn. Absent when the host assembles none.
     */
    readonly instructions?: string;
    /**
     * MCP servers to mount for this conversation, each serving the Session's own tool registry.
     * Absent when the Host offers no such endpoint, which leaves the engine with its own tools only.
     */
    readonly mcpServers?: readonly HarnessEngineMcpServer[];
    /**
     * Skill and MCP selection resolved for this engine from the Skills Console catalog.
     * Absent when the catalog is missing, unreadable, or does not cover the engine; adapters then keep
     * their legacy discovery behavior.
     */
    readonly capabilities?: HarnessEngineCapabilities;
    /** Conversation recorded for this Session; the engine resumes it or fails. Absent for a new conversation. */
    readonly resume?: {
        readonly externalSessionId: string;
    };
    /** Cancellation of the opening step. */
    readonly signal: AbortSignal;
}
/** Status of one engine tool call as the engine reports it. */
export type HarnessEngineToolStatus = 'pending' | 'in_progress' | 'completed' | 'failed';
/** One file change attached to an engine tool call, in the shape native diff blocks consume. */
export interface HarnessEngineToolDiff {
    readonly path: string;
    /** Prior content, or null when the engine reports only the new content. */
    readonly oldText: string | null;
    readonly newText: string;
}
/** One file location an engine tool names. */
export interface HarnessEngineToolLocation {
    readonly path: string;
    readonly line?: number;
}
/**
 * Structured facts of one engine tool state. Adapters send their latest complete snapshot
 * with every state event; all fields are optional because engines differ in what they expose.
 */
export interface HarnessEngineToolDetail {
    /** Engine-issued tool name. */
    readonly name?: string;
    /** Engine input payload, JSON-serializable after host sanitization. */
    readonly input?: unknown;
    /** Human-readable result text. */
    readonly output?: string;
    /** Structured result payload, JSON-serializable after host sanitization. */
    readonly rawOutput?: unknown;
    readonly exitCode?: number;
    readonly signal?: string;
    readonly diffs?: readonly HarnessEngineToolDiff[];
    readonly locations?: readonly HarnessEngineToolLocation[];
    /** Short human description supplied by the engine. */
    readonly description?: string;
    /** Short failure summary. */
    readonly error?: string;
}
/** Streamed output of one engine turn. */
export type HarnessEngineEvent = {
    /** Visible text. */
    readonly kind: 'text';
    readonly text: string;
    /**
     * Optional adapter classification: `commentary` is intermediate progress narration that ends its
     * native step before tool observations (unless a tool of the current step is still in flight, in
     * which case the narration stays in that step), `answer` is the trailing final-answer text. The
     * trailing answer always stays a native `text` block. Adapters whose protocol pushes thinking-like
     * working notes through the message channel (ACP: `agent_message` runs interrupted by tool calls)
     * instead re-emit that narration as `reasoning` so it collapses into the reasoning block — user
     * decision 1A, superseding the old "never re-emit commentary as reasoning" rule for ACP; adapters
     * that identify narration precisely (Codex, Claude Code) keep `phase:'commentary'` text. The host
     * also infers the boundary from tool observations and turn completion, so omission stays valid.
     */
    readonly phase?: 'commentary' | 'answer';
} | {
    /** Engine reasoning text. */
    readonly kind: 'reasoning';
    readonly text: string;
} | {
    /** One state of a tool call the engine runs itself. */
    readonly kind: 'tool';
    /** Engine-issued call id; later states of the same call repeat it. */
    readonly callId: string;
    /** Human-readable account of the call; empty when the engine sent none with this state. */
    readonly title: string;
    /** Engine tool category, such as `read` or `execute`. */
    readonly toolKind?: string;
    readonly status: HarnessEngineToolStatus;
    /** Structured input, output, exit status, locations, and diffs; never prompts or private reasoning. */
    readonly detail?: HarnessEngineToolDetail;
} | {
    /** Latest call for DSH's context meter, absent when only aggregate charges are known. */
    readonly kind: 'usage';
    readonly usage?: TokenUsage;
    /** Cumulative turn charges including cache hits, never the context size. */
    readonly turnTotals?: {
        readonly input: number;
        readonly output: number;
    };
    /** Exact cumulative billing buckets for the whole turn, when the engine can prove them. */
    readonly turnUsage?: TokenUsage;
    readonly costUsd?: number;
} | {
    /** One internal model request settled inside this engine turn. */
    readonly kind: 'step';
    /** Request start, when the engine can observe it. */
    readonly startedAt?: number;
    /** First non-empty visible text or reasoning delta, when one was observed. */
    readonly firstTokenAt?: number;
    /** Time the request settled. */
    readonly completedAt: number;
    /** Usage for this one request, never the cumulative turn total. */
    readonly usage?: TokenUsage;
    /**
     * True only when every text, reasoning, and tool observation of this internal request has already
     * been emitted: the boundary is proven. The host keeps the round open until the next substantive
     * event (text, reasoning, or a new tool call) actually arrives; a final request may finish
     * completed directly without re-emitting a trailing closed marker. Omitted for a plain statistics
     * record, which the host treats only as a weak boundary hint.
     */
    readonly closed?: boolean;
};
/**
 * Incremental transcript event for one engine subagent, delivered over the optional
 * {@link HarnessEngineConversation.observeSubagentSessions} channel. The host persists these only in
 * the child Session's own read-only native log; never echo them into parent tool results or status.
 * A `start` event should precede the child's other events and carries only coarse metadata.
 */
export type HarnessSubagentSessionEvent = {
    readonly kind: 'start';
    /** Engine-stable subagent identity, unique within its parent conversation. */
    readonly subagentId: string;
    /** Short agent name or title; never a prompt. */
    readonly name?: string;
    /** Engine-reported role, such as `explorer` or `general-purpose`. */
    readonly role?: string;
    readonly model?: string;
    readonly startedAt?: number;
} | {
    /** The child's own prompt, shown as a user message only in the child conversation. */
    readonly kind: 'prompt';
    readonly subagentId: string;
    readonly text: string;
} | {
    /** Natural-language reasoning of the child; kept distinct from visible text. */
    readonly kind: 'reasoning';
    readonly subagentId: string;
    readonly text: string;
} | {
    /** Visible child text, as streamed deltas or complete chunks in order. */
    readonly kind: 'text';
    readonly subagentId: string;
    readonly text: string;
    /** `commentary` for progress narration, `answer` for the final reply; optional for read-only logs. */
    readonly phase?: 'commentary' | 'answer';
} | {
    /** Child tool activity; repeated updates for one `callId` settle the same native card. */
    readonly kind: 'tool';
    readonly subagentId: string;
    readonly callId: string;
    readonly title?: string;
    readonly toolKind?: string;
    readonly status: HarnessEngineToolStatus;
    readonly detail?: HarnessEngineToolDetail;
} | {
    /** Child run settled; closes any open step/turn and unfinished cards in its own log. */
    readonly kind: 'end';
    readonly subagentId: string;
    readonly status: 'completed' | 'failed' | 'stopped';
    readonly finishedAt?: number;
    readonly durationMs?: number;
    readonly tokens?: number;
};
/** One operation an engine asks permission for. */
export interface HarnessEnginePermissionRequest {
    /** Engine tool or operation name. */
    readonly toolName: string;
    /** Human-readable account of the operation, shown in the approval prompt. */
    readonly title: string;
}
/** The answer to one engine permission request. */
export type HarnessEnginePermissionDecision = 'allow' | 'deny';
/** One image of a Session's new input, read from the host's attachment store for one engine turn. */
export interface HarnessEngineImage {
    /** Media type of `data`, such as `image/png`. */
    readonly mediaType: string;
    /** Exact request bytes the engine receives. */
    readonly data: Uint8Array;
    /** Encoded width in pixels. */
    readonly width: number;
    /** Encoded height in pixels. */
    readonly height: number;
    /** Display name of the attachment, when it has one. */
    readonly name?: string;
    /**
     * Absolute host path of the stored image, when the attachment backend is host-file-backed.
     * Engines that address images by path use it; engines that inline bytes use `data`.
     */
    readonly path?: string;
}
/** A text part or an image in the order it appeared in the Session. */
export type HarnessEngineInput = string | HarnessEngineImage;
/** One engine turn's input and the callbacks through which the engine reports it. */
export interface HarnessEngineTurnRequest {
    /** Interleaved input. Older hosts provide only the text and image lists. */
    readonly content?: readonly HarnessEngineInput[];
    /** Text parts of the new Session input, in order. */
    readonly text: readonly string[];
    /**
     * Images of the new Session input, in message order; empty when the input carries none.
     * The route's model declares image input, otherwise the host replaces every image with text
     * before the turn and this list stays empty.
     */
    readonly images: readonly HarnessEngineImage[];
    /** Model reasoning effort for the turn, when the Session chose one. */
    readonly reasoningEffort?: string;
    /** Turn cancellation; the engine stops the turn and resolves `cancelled`. */
    readonly signal: AbortSignal;
    /** Report that the engine accepted the input; the harness then records the delivery cursor. */
    delivered(): void;
    /**
     * Report streamed output, in engine order.
     * @param event - one output fragment or tool state.
     */
    emit(event: HarnessEngineEvent): void;
    /**
     * Apply the Session's permission policy to one engine operation.
     * @param request - operation the engine asks to run.
     * @returns the decision, after a human answered when the policy asks one.
     */
    ask?(questions: readonly {
        id: string;
        question: string;
        options?: readonly string[];
    }[]): Promise<Record<string, string[]>>;
    decide(request: HarnessEnginePermissionRequest): Promise<HarnessEnginePermissionDecision>;
}
/** How one engine turn ended. */
export type HarnessEngineTurnOutcome = {
    readonly kind: 'completed';
} | {
    readonly kind: 'max-tokens';
} | {
    readonly kind: 'cancelled';
} | {
    readonly kind: 'failed';
    /** Stable `HARNESS_*` failure code. */
    readonly code: string;
    /** Safe, actionable account of the failure. */
    readonly message: string;
};
/** One external engine conversation holding a Session's engine-side context across turns. */
export interface HarnessEngineConversation {
    steer?(text: string): Promise<void>;
    compact?(): Promise<void>;
    setMode?(mode: string): Promise<void>;
    readonly plan?: readonly string[] | undefined;
    readonly mode?: string | undefined;
    readonly modes?: readonly string[] | undefined;
    /** Engine-issued conversation id; the harness records it for resumption. */
    readonly externalSessionId: string;
    /** Settles when the conversation's process or connection ends; the next turn opens a new conversation. */
    readonly closed: Promise<void>;
    /** Number of active child commands reported by this conversation, excluding the engine itself. */
    readonly childCount?: number;
    /** Agent activity reported by the engine, separate from child commands. */
    readonly subagents?: readonly HarnessSubagent[];
    /**
     * Subscribe to read-only transcript events for engine subagents. The host writes them only to each
     * child Session's own native durable log (prompt, reasoning, text, paired tool cards, turn end).
     * The adapter should deliver `start` first for each `subagentId`, then incremental events in order.
     * @param listener - synchronous sink; must not throw for normal delivery.
     * @returns unsubscribe, called when the host releases the conversation.
     */
    observeSubagentSessions?(listener: (event: HarnessSubagentSessionEvent) => void): () => void;
    /** Latest context occupancy in tokens, excluding usage from earlier requests. */
    readonly contextUsed?: number | undefined;
    /** Effective context limit reported by this conversation's live engine. */
    readonly contextWindow?: number | undefined;
    /**
     * Run one engine turn.
     * @param request - input, cancellation, and reporting callbacks.
     * @returns the turn's terminal outcome; rejects only for a failure the outcome cannot express.
     */
    turn(request: HarnessEngineTurnRequest): Promise<HarnessEngineTurnOutcome>;
    /**
     * Stop the conversation and release its process. Idempotent.
     * @returns after the process range is released.
     */
    close(): Promise<void>;
}
/** One external agent engine whose provider routes answer every model step of the Sessions bound to it. */
export interface HarnessEngine {
    readonly launch?: {
        command: string;
        args: readonly string[];
        configFile?: string | undefined;
    };
    /** Stable engine identity recorded in bindings and conversation records, such as `antigravity`. */
    readonly id: string;
    /** Display name used in lock and failure messages. */
    readonly displayName: string;
    /** Agent preset whose Sessions this engine serves. */
    readonly preset: string;
    /** Provider routes registered on `ctx.llm`, keyed by route name. */
    readonly routes: Readonly<Record<string, HarnessEngineRoute>>;
    /** Route and model a blank Session records when it switches to this engine's preset. */
    readonly defaultModel: {
        readonly provider: string;
        readonly model: string;
    };
    /** Route answering auxiliary requests, such as Session titles, for this engine's Sessions; absent refuses them. */
    readonly auxiliaryRoute?: {
        readonly provider: string;
        readonly model: string;
    };
    /** Answers to operations that need permission. */
    readonly permission: HarnessPermissionPolicy;
    /** Idle time in milliseconds after which a Session's conversation process is released; the next turn resumes it. */
    readonly idleTimeoutMs: number;
    /** Time in milliseconds after which an unanswered permission request is denied; absent waits until the turn ends. */
    readonly approvalTimeoutMs?: number;
    /**
     * Open a Session's conversation, resuming `request.resume` when present.
     * @param request - Session, bound model, directory, environment, and cancellation.
     * @returns the live conversation.
     */
    open(request: HarnessEngineOpenRequest): Promise<HarnessEngineConversation>;
}
//# sourceMappingURL=types.d.ts.map