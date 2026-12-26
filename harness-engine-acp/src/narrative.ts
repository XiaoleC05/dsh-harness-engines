/**
 * Protocol-order narrative segmentation of one ACP turn: ACP streams prose without a phase marker, so real
 * thoughts, progress narration, and the final answer are told apart by what the protocol does around them —
 * never by their text content.
 * @module
 */

/** Semantic channel of one prose segment of an ACP turn. */
export type AcpNarrativeChannel =
  /** A real `agent_thought_chunk`, streamed as it arrives. */
  | 'reasoning'
  /** Progress narration whose message run the turn later interrupted with a tool event or a new message. */
  | 'commentary'
  /** The message run that was still open when the turn settled: the trailing answer. */
  | 'answer'

/** One ordered prose segment with its protocol-derived channel. */
export interface AcpNarrativeSegment {
  readonly channel: AcpNarrativeChannel
  readonly text: string
}

/**
 * Segments the prose updates of one turn. Message chunks buffer into the one open message run, and a run
 * closes — and is classified — only when the protocol interrupts it:
 *
 * - a tool call or tool update emitted after it proves the run was progress narration (`commentary`);
 * - a different explicit `messageId` proves the agent started a new message (`commentary`);
 * - the turn settling with the run still open makes it the trailing answer (`answer`).
 *
 * `agent_thought_chunk` never buffers and never splits a run: thoughts are reasoning wherever they appear,
 * and a final answer may interleave text and thought blocks.
 */
export class AcpTurnNarrative {
  private run: string[] = []
  private runId: string | undefined

  /** A thought streams immediately; an empty chunk emits nothing. */
  thought(text: string): readonly AcpNarrativeSegment[] {
    return text.length === 0 ? [] : [{ channel: 'reasoning', text }]
  }

  /**
   * Buffer one message chunk; when the chunk starts a new message, the interrupted run closes first and is
   * returned as commentary.
   * @param text - the chunk text; an empty chunk buffers nothing.
   * @param messageId - the chunk's `messageId`, when the agent sends one.
   */
  message(text: string, messageId?: string | null): readonly AcpNarrativeSegment[] {
    if (text.length === 0) return []
    const closed = this.runId !== undefined && messageId != null && messageId !== this.runId
      ? [this.closeRun('commentary')]
      : []
    this.run.push(text)
    if (messageId != null) this.runId = messageId
    return closed
  }

  /** The open run was followed by a tool event, so it was narration; the run is closed either way. */
  toolInterrupt(): readonly AcpNarrativeSegment[] {
    return this.run.length === 0 ? [] : [this.closeRun('commentary')]
  }

  /** The turn settled with this run still open, so it is the trailing answer, whatever the stop reason was. */
  settle(): readonly AcpNarrativeSegment[] {
    return this.run.length === 0 ? [] : [this.closeRun('answer')]
  }

  /** Join the buffered chunks of the open run into one segment and start an empty run. */
  private closeRun(channel: AcpNarrativeChannel): AcpNarrativeSegment {
    const segment: AcpNarrativeSegment = { channel, text: this.run.join('') }
    this.run = []
    this.runId = undefined
    return segment
  }
}
