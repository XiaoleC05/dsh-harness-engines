/**
 * Subagents of one ACP conversation, tracked from the conversation's own session-update stream.
 *
 * Detection uses only real dispatch markers an agent puts on the wire; ordinary tool calls are never
 * invented into subagent rows. The reference signal is the third-party `acp-extension-zcode` adapter
 * (0.91.0), which marks every ZCode Agent/Task dispatch card on creation with `_meta.subagent: true`
 * and `_meta.lody.task` (`kind: "subagent"`, bounded description, epoch-seconds start), closes the
 * dispatch with `_meta.subagent` result metadata (`agentId`, `tokens`, `toolUses`, `durationMs`,
 * `background`) plus a terminal `lody.task` (status, epoch-seconds end, usage), and relays background
 * subagent launches as dedicated `bg_*` cards with `_meta.backgroundTask` carrying the same
 * `lody.task` metadata. An agent that never marks a dispatch — a plain ACP implementation — produces
 * no rows at all.
 *
 * The parent snapshot keeps only coarse metadata; the dispatch prompt and the child's final report
 * travel only through the subagent-session channel. Streamed child words, reasoning, and per-child
 * tool cards do not exist on the ACP stream and are never fabricated. Identity is the dispatch
 * card's `toolCallId` (the backend call id for a foreground Agent/Task call, the adapter's `bg_*`
 * card id for a background subagent), which stays stable across the dispatch's updates.
 * @module
 */
import type { HarnessSubagent, HarnessSubagentSessionEvent } from 'dsh-harness';
/**
 * Read-only subagent tracking for one ACP conversation. Feed every tool-call session update to
 * {@link observe}; read the parent rows from {@link snapshot} and forward {@link subscribe} events
 * to the host's subagent-session channel. Unknown update shapes, unmarked ordinary tools, and late
 * updates of a settled dispatch are ignored, so tracking never breaks the turn stream.
 */
export declare class AcpSubagents {
    private readonly now;
    private readonly onListenerError?;
    private readonly dispatches;
    private readonly listeners;
    /**
     * @param now - clock for snapshot timestamps.
     * @param onListenerError - receives an observer failure; tracking continues regardless.
     */
    constructor(now?: () => number, onListenerError?: ((error: unknown) => void) | undefined);
    /** Active dispatches first, then the most recent settled ones, both in observation order. */
    snapshot(): readonly HarnessSubagent[];
    /**
     * Subscribe to read-only child transcript events, delivered synchronously in protocol order.
     * @param listener - called for each child start, prompt, report text, and terminal event.
     * @returns an unsubscribe function; a released listener receives nothing further.
     */
    subscribe(listener: (event: HarnessSubagentSessionEvent) => void): () => void;
    private publish;
    /** Announce a dispatch before its first content, carrying only coarse metadata. */
    private announce;
    /** Emit one observed prompt ahead of the dispatch's content; it never repeats within a flight. */
    private emitPrompt;
    /**
     * Feed one session update from the conversation's notification stream. Only `tool_call` and
     * `tool_call_update` notifications carrying a real dispatch marker are tracked; every other
     * update kind and every unmarked ordinary tool call is ignored.
     */
    observe(update: unknown): void;
    /**
     * The conversation's process or connection ended: every still-running dispatch is stopped and its
     * transcript is sealed. Settled dispatches keep their status.
     */
    settle(): void;
    /** Keep the recent window bounded; the oldest settled dispatch row drops out of the snapshot. */
    private trim;
}
//# sourceMappingURL=subagent-tracker.d.ts.map