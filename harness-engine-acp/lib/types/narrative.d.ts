/**
 * Protocol-order narrative segmentation of one ACP turn: ACP streams prose without a phase marker, so real
 * thoughts, progress narration, and the final answer are told apart by what the protocol does around them —
 * never by their text content.
 * @module
 */
/** Semantic channel of one prose segment of an ACP turn. */
export type AcpNarrativeChannel =
/** A real `agent_thought_chunk`, streamed as it arrives. */
'reasoning'
/**
 * Progress narration whose message run the turn later interrupted with a tool event or a new message.
 * The projection (conversation.ts `narrativeEvent`) emits this channel as `reasoning` so thinking-like
 * working notes collapse into the reasoning block instead of rendering as answer body text; the channel
 * itself stays protocol-derived, and the trailing answer never collapses.
 */
 | 'commentary'
/** The message run that was still open when the turn settled: the trailing answer. */
 | 'answer';
/** One ordered prose segment with its protocol-derived channel. */
export interface AcpNarrativeSegment {
    readonly channel: AcpNarrativeChannel;
    readonly text: string;
}
/**
 * Segments the prose updates of one turn. Message chunks buffer into the one open message run, and a run
 * closes — and is classified — only when the protocol interrupts it:
 *
 * - a tool call or tool update emitted after it proves the run was progress narration (`commentary`);
 * - a different explicit `messageId` proves the agent started a new message (`commentary`);
 * - the turn settling with the run still open makes it the trailing answer (`answer`).
 *
 * Projection: `reasoning` and `commentary` both emit as `reasoning` events (commentary collapses per user
 * decision 1A); only `answer` stays a `text` event. Classification here is unchanged.
 *
 * `agent_thought_chunk` never buffers and never splits a run: thoughts are reasoning wherever they appear,
 * and a final answer may interleave text and thought blocks.
 */
export declare class AcpTurnNarrative {
    private run;
    private runId;
    /** A thought streams immediately; an empty chunk emits nothing. */
    thought(text: string): readonly AcpNarrativeSegment[];
    /**
     * Buffer one message chunk; when the chunk starts a new message, the interrupted run closes first and is
     * returned as commentary.
     * @param text - the chunk text; an empty chunk buffers nothing.
     * @param messageId - the chunk's `messageId`, when the agent sends one.
     */
    message(text: string, messageId?: string | null): readonly AcpNarrativeSegment[];
    /** The open run was followed by a tool event, so it was narration; the run is closed either way. */
    toolInterrupt(): readonly AcpNarrativeSegment[];
    /** The turn settled with this run still open, so it is the trailing answer, whatever the stop reason was. */
    settle(): readonly AcpNarrativeSegment[];
    /** Join the buffered chunks of the open run into one segment and start an empty run. */
    private closeRun;
}
//# sourceMappingURL=narrative.d.ts.map