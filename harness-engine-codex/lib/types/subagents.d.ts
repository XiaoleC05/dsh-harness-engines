/**
 * Child threads of one Codex app-server conversation, tracked as read-only sub-sessions.
 * Identity, relations and lifecycle come from real thread/turn/item notifications. The parent
 * snapshot keeps only coarse metadata and a bounded activity label; child prompts, reasoning,
 * answers and structured tool details flow only through the subagent-session listener channel.
 * @module
 */
import type { HarnessSubagent, HarnessSubagentSessionEvent } from 'dsh-harness';
/** Multiple tool calls and thread events can report the same child. Key by its thread, never by a tool id. */
export declare class CodexSubagents {
    private readonly now;
    private readonly onListenerError?;
    private readonly agents;
    private readonly transcripts;
    private readonly listeners;
    /**
     * @param now - clock for snapshot timestamps.
     * @param onListenerError - receives an observer failure; tracking and the parent stream continue regardless.
     */
    constructor(now?: () => number, onListenerError?: ((error: unknown) => void) | undefined);
    snapshot(): readonly HarnessSubagent[];
    /**
     * Subscribe to read-only child transcript events. Events are delivered synchronously in protocol order.
     * @param listener - called for each child prompt, reasoning, text, tool and terminal event.
     * @returns an unsubscribe function; a released listener receives nothing further.
     */
    subscribe(listener: (event: HarnessSubagentSessionEvent) => void): () => void;
    private publish;
    private transcript;
    /** Reset everything scoped to one flight; earlier turns become stale so late notifications cannot mix in. */
    private resetFlight;
    private publishStart;
    /** A finished child became active again: open another flight under the same subagent id. */
    private reopenFlight;
    /**
     * Open the child's transcript channel on real activity, emitting `start` with coarse metadata only
     * at the beginning of each flight. Permanently closed transcripts never reopen.
     */
    private openSession;
    /** Publish the end of the open flight; completed flights stay reusable, permanent closure seals the transcript. */
    private publishEnd;
    /**
     * End the current flight once the snapshot row is settled. `completed` is a reusable flight end;
     * `failed`/`stopped` and `seal` (thread closed/archived/deleted, process exit) permanently retire
     * the transcript. An already-ended flight is not ended twice; a new active flight always ends.
     */
    private endSession;
    /**
     * Emit one delivered user prompt. The thread preview is the initial user message; an exact or
     * fuller copy of the same message (collab prompt, userMessage item) is not a second user turn.
     */
    private emitPrompt;
    /** The app-server process exited: settle every still-open child transcript (active flights stop). */
    settle(): void;
    private update;
    /** The parent tool's status describes the request. Child outcomes are in agentsStates. */
    item(parent: string, value: unknown, late?: boolean): void;
    /** Whether a child notification belongs to the flight's current turn rather than an earlier completed one. */
    private acceptsTurn;
    /** Emit one child delta (agent-message text or reasoning summary) to its own transcript. */
    private emitChildDelta;
    /** Map one child item lifecycle to transcript events; deltas already streamed are never repeated. */
    private emitChildItem;
    /**
     * Route one live child-thread item or delta notification. The parent snapshot only updates a fixed
     * coarse activity category while the child is in flight; the child's own transcript receives its
     * content. Unknown children, other conversations' threads, permanently retired children and stale
     * notifications from an earlier turn are ignored. A completed child may open another flight.
     */
    childEvent(threadId: unknown, method: string, params: Record<string, unknown>): void;
    /** Child notifications have their own turn ids and can arrive while the parent is idle. */
    thread(parent: string, method: string, params: Record<string, unknown>): void;
}
//# sourceMappingURL=subagents.d.ts.map