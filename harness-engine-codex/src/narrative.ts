/**
 * Protocol-order process semantics of one Codex turn.
 *
 * Codex app-server 0.180 has no public per-model-request notification (its only response-usage
 * notification is the internal `rawResponse/completed`). This module closes a step only on a boundary
 * it can prove from the public item lifecycle: reasoning or agent-message content starting after the
 * current request already produced tool activity that has fully settled. A model response finishes
 * streaming prose before its tools execute, and the next request begins only after every tool of the
 * previous one reported a terminal state. A new request that opens directly with another tool call is
 * indistinguishable from a sequestered sibling tool call, so it is deliberately not guessed; the host
 * still groups it from tool observations and turn completion.
 * @module
 */

import type { HarnessEngineEvent } from 'dsh-harness'

/** Visible text phase the harness accepts for one Codex assistant message. */
export type CodexTextPhase = 'commentary' | 'answer' | undefined

/**
 * Map one protocol `MessagePhase` (`commentary | partial_answer | final_answer`, or absent/null for
 * legacy and inconsistent providers) to the harness text phase. Only explicit commentary is narration,
 * and only an explicit final answer is asserted as `answer`; partial answers and unknown phases stay
 * visible text without over-claiming the trailing answer.
 * @param value - raw `item.phase` from a Codex agent-message item.
 * @returns the phase to attach to the text event, or undefined to leave the text unclassified.
 */
export function codexTextPhase(value: unknown): CodexTextPhase {
  if (value === 'commentary') return 'commentary'
  if (value === 'final_answer') return 'answer'
  return undefined
}

type StepEvent = Extract<HarnessEngineEvent, { kind: 'step' }>

interface RoundState {
  readonly startedAt: number
  firstTokenAt?: number | undefined
  /** Distinct tool-like items this request emitted: visible tools and invisible collaboration calls. */
  readonly tools: Set<string>
  /** Tool-like items that have not yet reported a terminal state. */
  readonly openTools: Set<string>
  sawOutput: boolean
}

function freshRound(at: number): RoundState {
  return { startedAt: at, tools: new Set(), openTools: new Set(), sawOutput: false }
}

/** Tracks the internal model requests of one Codex turn and emits their `step` statistics. */
export class CodexTurnNarrative {
  private round: RoundState
  private finished = false

  /**
   * @param now - clock used for observation timestamps.
   */
  constructor(private readonly now: () => number = Date.now) {
    this.round = freshRound(now())
  }

  /**
   * Reasoning or agent-message content is about to be emitted. When the current request already
   * produced tool activity that fully settled, this content can only belong to the next request: close
   * the previous request with `closed: true` and open a fresh round. Empty or ignored item starts must
   * not call this, so a closed round is always followed by real content.
   * @param at - observation time of the content.
   * @returns the step event to emit before that content, if any.
   */
  output(at = this.now()): readonly StepEvent[] {
    if (this.finished) return []
    const round = this.round
    let steps: StepEvent[] = []
    if (round.tools.size > 0 && round.openTools.size === 0) {
      steps = [{
        kind: 'step', completedAt: at, startedAt: round.startedAt,
        ...round.firstTokenAt === undefined ? {} : { firstTokenAt: round.firstTokenAt },
        closed: true,
      }]
      this.round = freshRound(at)
    }
    this.round.sawOutput = true
    this.round.firstTokenAt ??= at
    return steps
  }

  /**
   * One tool-like item of the current request started: a visible tool call or an invisible collab call.
   * @param id - item id within the turn.
   */
  toolStart(id: string): void {
    if (this.finished || id.length === 0) return
    this.round.tools.add(id)
    this.round.openTools.add(id)
  }

  /**
   * One tool-like item reached a terminal state. A completion observed without its start still counts
   * as one settled call of this request.
   * @param id - item id within the turn.
   */
  toolSettle(id: string): void {
    if (this.finished || id.length === 0) return
    this.round.tools.add(id)
    this.round.openTools.delete(id)
  }

  /**
   * Settle the turn's last request with a plain statistics record. Never `closed: true`: the host closes
   * its native step from the turn outcome, and a closed record here would turn the final answer into an
   * intermediate step.
   * @param at - turn settlement time.
   * @returns the final statistics record, or undefined when the turn produced nothing observable.
   */
  finish(at = this.now()): StepEvent | undefined {
    if (this.finished) return undefined
    this.finished = true
    const round = this.round
    if (!round.sawOutput && round.tools.size === 0) return undefined
    return {
      kind: 'step', completedAt: at, startedAt: round.startedAt,
      ...round.firstTokenAt === undefined ? {} : { firstTokenAt: round.firstTokenAt },
    }
  }
}
