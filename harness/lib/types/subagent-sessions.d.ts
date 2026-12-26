/**
 * Read-only child Sessions for external-engine subagents, plus their parent catalog metadata.
 *
 * The parent log receives only identity and coarse metadata. Private prompts, reasoning, replies,
 * and tool activity travel over the optional adapter event channel and are written exclusively to
 * the child Session's own native durable log as `turn/step/assistant/message/tool` events.
 * Children are `one-shot`: the host never resumes them or sends model input to them.
 * @module
 */
import type { Context } from '@deepseek-ai/cordis';
import type { Agent } from '@deepseek-ai/dsh-agent';
import type { SessionId } from '@deepseek-ai/dsh-session';
import type { HarnessSubagent } from './preferences.ts';
import type { HarnessSubagentSessionEvent } from './types.ts';
/** Combined prompt, reasoning, reply, and tool-text budget persisted per read-only child. */
export declare const SUBAGENT_TRANSCRIPT_TEXT_LIMIT: number;
/** Tool cards persisted per read-only child; later observations are dropped. */
export declare const SUBAGENT_TRANSCRIPT_TOOL_LIMIT = 128;
/** Durable events persisted per read-only child, excluding its descriptor. */
export declare const SUBAGENT_TRANSCRIPT_EVENT_LIMIT = 4096;
/** Stable UUID-shaped child identity: same parent, engine, and engine subagent id always resolve alike. */
export declare function subagentChildId(parentId: string, engineId: string, subagentId: string): SessionId;
/** Coarse display label: a short single line, never a control character or unbounded prompt. */
export declare function subagentCatalogLabel(subagent: Pick<HarnessSubagent, 'name' | 'role'>): string | undefined;
/**
 * Bridges engine subagent snapshots and transcript events into durable one-shot child Sessions.
 * Parent logs receive only `{childId, childCreatedAt, mode, label}`; all transcript content lands in
 * the child's own log. Work is serialized per parent, deduplicated by deterministic child id, and
 * failure-contained so an unavailable or broken persistence layer never breaks the status poll.
 */
export declare class SubagentSessionBridge {
    private readonly ctx;
    private readonly engineId;
    private readonly chains;
    private readonly catalogs;
    private readonly live;
    private readonly metas;
    private readonly writers;
    private disposed;
    constructor(ctx: Context, engineId: string);
    /** Deterministic child Session id reported on the engine snapshot row. */
    childIdOf(parentId: string, subagentId: string): SessionId;
    private metaKey;
    /** Observe a status snapshot: remember coarse metadata and ensure its read-only child exists. */
    observe(parent: Agent, subagents: readonly HarnessSubagent[] | undefined): void;
    /** Receive one incremental transcript event over the adapter's read-only child-session channel. */
    ingest(parent: Agent, event: HarnessSubagentSessionEvent): void;
    private sessionsFace;
    private enqueue;
    private loggerWarn;
    private services;
    private knownCatalog;
    private ensure;
    private ensureChild;
    /**
     * Close child flights still open for one released parent conversation, after its queued events have
     * been applied. Completed writers are untouched; a later start/prompt on the same child may reopen it.
     */
    finalizeParent(parent: Agent): Promise<void>;
    /** Release bridge-owned child handles when the harness unloads. Sessions stay durable on disk. */
    dispose(): Promise<void>;
}
//# sourceMappingURL=subagent-sessions.d.ts.map