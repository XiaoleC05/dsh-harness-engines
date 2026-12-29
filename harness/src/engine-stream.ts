/**
 * Host-driven multi-step stream for one external engine turn.
 *
 * Every engine-internal model round is surfaced as its own native adapter stream, so the host agent loop
 * writes the step boundaries and settles each round's assistant message exactly once. Between rounds the
 * stream queues a public next-step runtime-context continuation through `Agent.inject`; the host loop then
 * opens the next native step and asks this same route for its next round. Tool observations stay native
 * synthetic calls recorded in the round's currently open step.
 * @module
 */

import { createAssistantMessage, createUserMessage } from '@deepseek-ai/dsh-llm'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { StreamChunk, TokenUsage } from '@deepseek-ai/dsh-llm'
import type { Session } from '@deepseek-ai/dsh-session'
import { beginExternalTool, currentStep, type ExternalToolRecord } from './native-tools.ts'
import type { HarnessEngineEvent, HarnessEngineTurnOutcome } from './types.ts'

/** Chunks produced by engine callbacks, drained by the adapter stream in order. */
export class ChunkQueue {
  private readonly items: StreamChunk[] = []
  private wake: PromiseWithResolvers<void> | undefined
  private ended = false
  private failure: { readonly error: unknown } | undefined

  push(chunk: StreamChunk): void {
    if (this.ended) return
    this.items.push(chunk)
    this.notify()
  }

  close(): void {
    this.ended = true
    this.notify()
  }

  fail(error: unknown): void {
    if (this.ended) return
    this.failure = { error }
    this.ended = true
    this.notify()
  }

  async * drain(): AsyncIterable<StreamChunk> {
    while (true) {
      const next = this.items.shift()
      if (next !== undefined) {
        yield next
        continue
      }
      if (this.ended) {
        if (this.failure !== undefined) throw this.failure.error
        return
      }
      this.wake = Promise.withResolvers<void>()
      await this.wake.promise
    }
  }

  private notify(): void {
    const wake = this.wake
    this.wake = undefined
    wake?.resolve()
  }
}

/** Ordered assistant blocks of one engine round; block indices restart at zero for every native step. */
class RoundWriter {
  private index = -1
  private open: { readonly type: 'text' | 'reasoning'; text: string } | undefined
  private readonly blocks: { readonly type: 'text' | 'reasoning'; readonly text: string }[] = []

  constructor(private readonly push: (chunk: StreamChunk) => void) {}

  /** Append one non-empty fragment, opening a block when the previous block has another type. */
  append(type: 'text' | 'reasoning', text: string): void {
    if (text.length === 0) return
    if (this.open?.type !== type) {
      this.closeBlock()
      this.index += 1
      this.open = { type, text: '' }
      this.push({ type: 'block-start', index: this.index, blockType: type })
    }
    this.open.text += text
    this.push(type === 'text'
      ? { type: 'text-delta', index: this.index, text }
      : { type: 'reasoning-delta', index: this.index, text })
  }

  /** Close the open block, if any. Idempotent. */
  close(): void {
    this.closeBlock()
  }

  /** Settled blocks, available after {@link close}. */
  content(): readonly { readonly type: 'text' | 'reasoning'; readonly text: string }[] {
    return this.blocks
  }

  /** All text received so far, including the still-open block. Used to recover an aborted tail. */
  snapshot(): readonly TranscriptBlock[] {
    const open = this.open
    return open === undefined ? this.blocks : [...this.blocks, { type: open.type, text: open.text }]
  }

  private closeBlock(): void {
    const open = this.open
    if (open === undefined) return
    this.open = undefined
    this.blocks.push(open)
    this.push({ type: 'block-end', index: this.index, block: { type: open.type, text: open.text } })
  }
}

/** A normalized text or reasoning block that the host can persist as assistant content. */
interface TranscriptBlock {
  readonly type: 'text' | 'reasoning'
  readonly text: string
}

/** The session events the stream observes to complete an interrupted assistant tail. */
interface ObservedSessionEvent {
  readonly type: string
  readonly data?: unknown
}

/** Keep only visible text/reasoning blocks, matching the host's interruptedBlocks() filtering. */
function visibleBlocks(blocks: readonly unknown[]): TranscriptBlock[] {
  const visible: TranscriptBlock[] = []
  for (const raw of blocks) {
    if (typeof raw !== 'object' || raw === null) continue
    const block = raw as { readonly type?: unknown; readonly text?: unknown }
    if ((block.type === 'text' || block.type === 'reasoning') && typeof block.text === 'string' && block.text.trim() !== '') {
      visible.push({ type: block.type, text: block.text })
    }
  }
  return visible
}

/**
 * Return the portion of the complete engine content that the host did not persist in its interrupted
 * prefix, or undefined when the observed prefix is not a faithful prefix of this round.
 */
function abortedSuffix(full: readonly TranscriptBlock[], persisted: readonly TranscriptBlock[]): TranscriptBlock[] | undefined {
  if (persisted.length > full.length) return undefined
  for (let index = 0; index < persisted.length - 1; index += 1) {
    if (full[index]?.type !== persisted[index]?.type || full[index]?.text !== persisted[index]?.text) return undefined
  }
  if (persisted.length === 0) return [...full]
  const last = persisted[persisted.length - 1]
  const base = full[persisted.length - 1]
  if (last === undefined || base === undefined || base.type !== last.type || !base.text.startsWith(last.text)) return undefined
  const remaining = base.text.slice(last.text.length)
  return [
    ...remaining.length > 0 ? [{ type: base.type, text: remaining }] : [],
    ...full.slice(persisted.length),
  ]
}

/** One native step's engine round: its chunks, buffered observations, and delivery state. */
class Round {
  readonly queue = new ChunkQueue()
  readonly writer = new RoundWriter(chunk => this.queue.push(chunk))
  readonly pendingTools: ToolEvent[] = []
  readonly toolRecords = new Map<string, ExternalToolRecord>()
  readonly seenToolIds = new Set<string>()
  readonly activeTools = new Set<string>()
  attached = false
  sealed = false
  delivered = false
  hasBlocks = false
  hasTool = false
  /** A weak (plain step record) or strong (closed:true) round boundary waiting for the next real event. */
  pendingBoundary = false
  /** closed:true proved the boundary; even a first tool after it belongs to the next round. */
  strongBoundary = false
  usage: TokenUsage | undefined
  failure: { readonly error: unknown } | undefined
  finalOutcome: HarnessEngineTurnOutcome | undefined

  hasContent(): boolean {
    return this.hasBlocks || this.hasTool
  }
}

/** A normalized tool event whose title is already bounded and safe for a card. */
export type ToolEvent = Extract<HarnessEngineEvent, { kind: 'tool' }>

export interface EngineTurnStreamOptions {
  readonly agent: Agent
  readonly session: Session
  readonly engineId: string
  readonly engineName: string
  /** The engine turn's fused signal, used to decide whether the host loop settles an interrupted message itself. */
  readonly signal: AbortSignal
  /** The host turn's own signal; only this one makes the host loop settle an interrupted prefix itself. */
  readonly hostSignal?: AbortSignal
  /** Subscribe to session events for this turn's Session; disposal stops observing the host's settlement. */
  readonly subscribeSessionEvent?: (listener: (event: ObservedSessionEvent) => void) => () => void
  /** Whether an engine call is bridged from a native Host tool and therefore already recorded by the engine bridge. */
  readonly isNative: (callId: string) => boolean
  /**
   * `steps` is a host-loop request whose rounds map to native steps. `aggregate` is a direct LLM stream
   * caller with no host loop to open further steps, so its whole engine turn remains one chunk stream.
   */
  readonly mode: 'steps' | 'aggregate'
  /** Whether a real next-step user input is waiting, which must stay a separate engine turn. */
  readonly hasPendingUserInput: () => boolean
}

/**
 * Drives native step boundaries for one engine turn. The host loop owns step/start, step/end, the settled
 * assistant message, and turn/end; this object only decides which events belong to which round and asks
 * for the next step through the public Agent.inject hook.
 */
export class EngineTurnStream {
  private readonly rounds: Round[] = []
  private current: Round
  private cursor = 0
  private terminal = false
  private awaiting = false
  private forceAnotherStep = false
  private readonly options: EngineTurnStreamOptions
  /** Native turn id whose host cancellation settlement this stream observes. */
  private readonly hostTurn: number | undefined
  private detachSession: (() => void) | undefined
  /** The host has already settled the cancellation prefix (or recorded an empty attempt) for this turn. */
  private hostAbortedHandled = false

  constructor(options: EngineTurnStreamOptions) {
    this.options = options
    this.current = this.newRound()
    this.hostTurn = currentStep(options.session)?.turn
    if (options.mode === 'steps' && options.subscribeSessionEvent !== undefined && this.hostTurn !== undefined) {
      this.detachSession = options.subscribeSessionEvent(event => this.onSessionEvent(event))
    }
  }

  /** Whether the stream has received its final outcome or failure. */
  get done(): boolean {
    return this.terminal
  }

  /** Whether the current round already has a native step attached. */
  get currentAttached(): boolean {
    return this.current.attached
  }

  /** Whether the host loop is expected to open another native step for this engine turn. */
  get awaitingStep(): boolean {
    return this.awaiting
  }

  /** Ask the host loop for one more step after a steered request was claimed into a continuation step. */
  requestAnotherStep(): void {
    this.forceAnotherStep = true
  }

  /** Route one engine event into its native step round. */
  emit(event: HarnessEngineEvent): void {
    if (this.terminal) return
    if (this.options.mode === 'aggregate') {
      // Direct stream callers have no host loop to consume later native steps; keep the legacy one-stream shape.
      switch (event.kind) {
        case 'text':
        case 'reasoning':
          if (event.text.length > 0) {
            this.current.hasBlocks = true
            this.current.writer.append(event.kind, event.text)
          }
          return
        case 'tool':
          // A steered host turn has a real open native step, so its tool cards still belong in that step.
          this.applyTool(this.current, event)
          return
        case 'usage':
          // A billing-only usage event (turnUsage/turnTotals, no per-request usage) must not erase the last
          // single-request reading already settled in this round (for example Pi's agent_settled totals).
          if (event.usage !== undefined) this.current.usage = event.usage
          return
        case 'step':
          if (this.current.usage === undefined && event.usage !== undefined) this.current.usage = event.usage
          return
        default: {
          const unknown: never = event
          throw new Error(`harness: unknown engine event ${JSON.stringify(unknown)}`)
        }
      }
    }
    switch (event.kind) {
      case 'text':
      case 'reasoning': {
        if (event.text.length === 0) return
        const round = this.current
        if (round.activeTools.size > 0 || this.aborting) {
          // Tools still running belong to this step; process narration emitted beside them stays in the
          // same round so a cancellation cannot strand it in an unattached next step. Once the turn is
          // aborting, late narration (for example released at settle) must never open another round.
          round.pendingBoundary = false
          round.strongBoundary = false
        } else if (round.hasTool || round.pendingBoundary) {
          if (this.waitForUserInput()) {
            round.pendingBoundary = false
            round.strongBoundary = false
          } else {
            this.advance()
          }
        }
        this.current.hasBlocks = true
        this.current.writer.append(event.kind, event.text)
        return
      }
      case 'tool': {
        const round = this.current
        if (round.pendingBoundary) {
          if (this.aborting) {
            // A late tool observation during cancellation stays in the attached round; opening a new
            // round here would strand it because the aborted host loop never requests it.
            round.pendingBoundary = false
            round.strongBoundary = false
          } else if (round.activeTools.size > 0) {
            // Parallel observations and completions of calls already in flight stay in this round.
          } else if (round.seenToolIds.has(event.callId)) {
            // The same call's late update stays in its original round even after closed:true.
          } else if (round.hasTool || round.strongBoundary) {
            // A boundary followed by a new call starts the next round. closed:true is strong enough
            // even when the previous round had only narration; a weak step hint needs prior tools.
            if (this.waitForUserInput()) {
              round.pendingBoundary = false
              round.strongBoundary = false
            } else {
              this.advance()
            }
          } else {
            // Engines such as Pi settle a request counter before announcing its tool calls: those
            // observations still belong to the round that just emitted its narration.
            round.pendingBoundary = false
          }
        }
        this.applyTool(this.current, event)
        return
      }
      case 'usage':
        if (event.usage !== undefined) this.current.usage = event.usage
        return
      case 'step': {
        const round = this.current
        if (round.usage === undefined && event.usage !== undefined) round.usage = event.usage
        if (event.closed === true) {
          if (round.hasContent()) {
            // closed:true only proves the boundary; the next real observation (or finish) decides
            // whether another native step is needed. A final closed round therefore finishes as the
            // answer without asking the host for an empty extra step.
            round.pendingBoundary = true
            round.strongBoundary = true
          }
          return
        }
        // A plain step record is a weak boundary hint for older adapters: text after it or a new
        // tool after tools settled starts a round, while tools announced before observations stay put.
        if (round.hasContent() && round.activeTools.size === 0) round.pendingBoundary = true
        return
      }
      default: {
        const unknown: never = event
        throw new Error(`harness: unknown engine event ${JSON.stringify(unknown)}`)
      }
    }
  }

  /** Finish the current round as the final native step of the turn. */
  finish(outcome: HarnessEngineTurnOutcome): void {
    if (this.terminal) return
    this.terminal = true
    const round = this.current
    round.finalOutcome = outcome
    round.sealed = true
    if (round.attached) this.deliverFinal(round)
  }

  /** Fail the current round (or the pending next step) with a transport or engine error. */
  fail(error: unknown): void {
    if (this.terminal) return
    this.terminal = true
    const round = this.current
    round.failure = { error }
    round.sealed = true
    if (round.attached) this.deliverFailure(round)
  }

  /**
   * Attach the next native step to the next round and return its chunk stream.
   * Called by the route for every host `adapter.stream()` invocation of this engine turn.
   */
  take(): AsyncIterable<StreamChunk> | undefined {
    const round = this.rounds[this.cursor]
    if (round === undefined) return undefined
    this.cursor += 1
    this.awaiting = false
    round.attached = true
    // Buffered tool observations were waiting for their native step to open before they could be recorded.
    for (const tool of round.pendingTools.splice(0)) this.recordTool(round, tool)
    if (round.sealed) {
      if (round.failure !== undefined) this.deliverFailure(round)
      else if (round.finalOutcome !== undefined) this.deliverFinal(round)
      else this.deliverIntermediate(round)
    }
    return round.queue.drain()
  }

  /** A real user input waiting in the next-step inbox stays a separate engine turn; do not split ahead of it. */
  private waitForUserInput(): boolean {
    return this.options.mode === 'steps' && this.options.hasPendingUserInput()
  }

  private newRound(): Round {
    const round = new Round()
    this.rounds.push(round)
    return round
  }

  /** Seal the current round and prepare an empty next round for the event that triggered the boundary. */
  private advance(): void {
    if (this.aborting) return
    const previous = this.current
    if (!previous.hasContent()) return
    previous.sealed = true
    this.current = this.newRound()
    if (previous.attached) this.deliverIntermediate(previous)
  }

  private applyTool(round: Round, event: ToolEvent): void {
    round.hasTool = true
    round.seenToolIds.add(event.callId)
    if (event.status === 'pending' || event.status === 'in_progress') round.activeTools.add(event.callId)
    else round.activeTools.delete(event.callId)
    if (round.attached) this.recordTool(round, event)
    else round.pendingTools.push(event)
  }

  private recordTool(round: Round, event: ToolEvent): void {
    if (this.options.isNative(event.callId)) return
    let record = round.toolRecords.get(event.callId)
    if (record === undefined) {
      record = beginExternalTool(this.options.session, {
        callId: event.callId,
        title: event.title,
        status: event.status,
        ...event.toolKind === undefined ? {} : { toolKind: event.toolKind },
        ...event.detail === undefined ? {} : { detail: event.detail },
      })
      if (record !== undefined) round.toolRecords.set(event.callId, record)
    }
    if (event.status === 'completed' || event.status === 'failed') record?.finish(event.status, event.detail)
    else if (event.detail !== undefined) record?.update(event.detail)
  }

  private finishOpenTools(round: Round, completed = false): void {
    for (const record of round.toolRecords.values()) record.finish(completed ? 'unreported' : 'failed')
  }

  private pushUsage(round: Round): void {
    if (round.usage !== undefined) round.queue.push({ type: 'usage', usage: round.usage })
  }

  private injectContinuation(): void {
    // Public Agent.inject queues model-facing context for the next pre-step. A runtime-context snapshot
    // with no sections is never appended as a user message; it only opens the next native step.
    const source = { kind: 'runtime-context', form: 'snapshot', sections: [] } as never
    this.options.agent.inject(createUserMessage({ content: [{ type: 'text', text: '' }], source }))
  }

  private deliverIntermediate(round: Round): void {
    if (round.delivered) return
    round.delivered = true
    this.finishOpenTools(round)
    round.writer.close()
    this.pushUsage(round)
    this.injectContinuation()
    this.awaiting = true
    round.queue.push({ type: 'finish', reason: { kind: 'stop' } })
    round.queue.close()
  }

  private deliverFinal(round: Round): void {
    if (round.delivered) return
    round.delivered = true
    const outcome = round.finalOutcome
    if (outcome === undefined) return
    this.finishOpenTools(round, outcome.kind === 'completed' && !this.aborting)
    round.writer.close()
    if (outcome.kind === 'completed' || outcome.kind === 'max-tokens') {
      this.pushUsage(round)
      const empty = round.writer.content().length === 0 && !round.hasTool
      if (outcome.kind === 'completed' && this.forceAnotherStep && this.options.mode === 'steps' && !this.options.signal.aborted) {
        // A steered user message was already claimed into this continuation step; let the host loop open
        // one more step, which starts the next engine turn for that real input.
        this.injectContinuation()
        this.awaiting = true
      }
      round.queue.push({ type: 'finish', reason: outcome.kind === 'max-tokens'
        ? { kind: 'max-tokens' }
        : empty
          ? { kind: 'error', failure: { message: `${this.options.engineName} ended the turn without output`, code: 'EMPTY_RESPONSE' } }
          : { kind: 'stop' } })
      round.queue.close()
      return
    }
    if (outcome.kind === 'failed') {
      // The host loop settles an errored stream as assistant/attempt, so keep the already received
      // prefix as a normal assistant message before its turn/end error. A host-observed cancellation
      // settles its own interrupted message from live chunks.
      if (!this.hostAborted && this.options.mode === 'steps') this.settlePrefix(round, false)
      this.pushUsage(round)
      round.queue.push({ type: 'finish', reason: { kind: 'error', failure: { message: outcome.message, code: outcome.code } } })
      round.queue.close()
      return
    }
    // Cancellation keeps the received prefix as an interrupted native message when the host signal did
    // not already do so; the host loop then records the aborted turn end.
    if (!this.hostAborted && this.options.mode === 'steps') this.settlePrefix(round, true)
    this.pushUsage(round)
    round.queue.push({ type: 'finish', reason: { kind: 'aborted', failure: { message: `${this.options.engineName} turn cancelled`, code: 'ABORTED' } } })
    round.queue.close()
  }

  private deliverFailure(round: Round): void {
    if (round.delivered) return
    round.delivered = true
    this.finishOpenTools(round)
    round.writer.close()
    if (!this.hostAborted && this.options.mode === 'steps') this.settlePrefix(round, false)
    round.queue.fail(round.failure?.error)
  }

  private get hostAborted(): boolean {
    return this.options.hostSignal?.aborted ?? this.options.signal.aborted
  }

  /** Whether this turn can no longer receive another native step: never advance into a round nobody will take. */
  private get aborting(): boolean {
    return this.options.signal.aborted || this.hostAborted
  }

  /**
   * Complete the interrupted assistant content when the host loop aborts our chunk stream. The host has
   * already persisted the chunks it consumed; this observer appends only the unpersisted suffix before the
   * host appends step/end and turn/end, or fills the whole message when the host had no visible prefix.
   * Prose already routed to a later unattached round was never consumed by the host and is rescued whole.
   */
  private onSessionEvent(event: ObservedSessionEvent): void {
    const data = typeof event.data === 'object' && event.data !== null
      ? event.data as { readonly turn?: unknown; readonly step?: unknown; readonly interrupted?: unknown; readonly message?: { readonly content?: unknown } }
      : undefined
    if (event.type === 'turn/end' && data?.turn === this.hostTurn) {
      this.detachObservedSession()
      return
    }
    if (data === undefined || this.options.mode !== 'steps' || !this.hostAborted || this.hostAbortedHandled) return
    const turn = data.turn
    const step = data.step
    if (typeof turn !== 'number' || typeof step !== 'number' || turn !== this.hostTurn) return
    if (event.type === 'assistant/message') {
      if (data.interrupted !== true) return
      this.hostAbortedHandled = true
      const content = data.message?.content
      this.appendAbortedRescue({ turn, step }, Array.isArray(content) ? content : [])
      return
    }
    if (event.type === 'assistant/attempt') {
      this.hostAbortedHandled = true
      this.appendAbortedRescue({ turn, step }, [])
      return
    }
    if (event.type === 'step/end') {
      // The host ended the interrupted step without settling any prefix (for example it aborted before
      // live.start()); preserve the round's visible content before turn/end is written.
      this.hostAbortedHandled = true
      this.appendAbortedRescue({ turn, step }, [])
    }
  }

  /** Visible blocks stranded in rounds after the cursor: the host never attached or consumed them. */
  private strandedBlocks(): { readonly blocks: TranscriptBlock[]; readonly usage: TokenUsage | undefined } {
    const blocks: TranscriptBlock[] = []
    let usage: TokenUsage | undefined
    for (let index = this.cursor; index < this.rounds.length; index += 1) {
      const round = this.rounds[index]
      if (round === undefined || round.attached || round.delivered) continue
      const visible = visibleBlocks(round.writer.snapshot())
      if (visible.length === 0) continue
      blocks.push(...visible)
      usage ??= round.usage
    }
    return { blocks, usage }
  }

  /**
   * Persist assistant prose the aborted host did not consume. The attached round is compared with the
   * prefix the host settled; every later unattached round is invisible to the host because no native step
   * was opened for it, so its visible blocks are appended whole in emission order.
   */
  private appendAbortedRescue(position: { readonly turn: number; readonly step: number }, persistedRaw: readonly unknown[]): void {
    const rescue: TranscriptBlock[] = []
    let usage: TokenUsage | undefined
    const current = this.current
    if (current.attached) {
      const full = visibleBlocks(current.writer.snapshot())
      const suffix = abortedSuffix(full, visibleBlocks(persistedRaw))
      if (suffix !== undefined && suffix.length > 0) {
        rescue.push(...suffix)
        usage = current.usage
      }
    }
    const stranded = this.strandedBlocks()
    if (stranded.blocks.length > 0) {
      rescue.push(...stranded.blocks)
      usage ??= stranded.usage
    }
    if (rescue.length === 0) return
    // Session appends publish synchronously and reject reentrancy from a listener. A microtask runs right
    // after the host's prefix publication: before the host resumes turn() to append turn/end.
    queueMicrotask(() => { this.persistInterrupted(position, rescue, usage) })
  }

  private persistInterrupted(position: { readonly turn: number; readonly step: number }, blocks: readonly TranscriptBlock[], usage: TokenUsage | undefined): void {
    const route = this.options.session.requestContext()
    if (route === null || route === undefined) return
    try {
      this.options.session.append('assistant/message', {
        ...position,
        message: createAssistantMessage({
          content: blocks.map(block => ({ ...block })),
          source: { provider: route.provider, model: route.model },
        }),
        interrupted: true,
        ...usage === undefined ? {} : { usage },
        stream: [],
      }, { surfaceOp: 'append' })
    } catch {
      // The host's own interrupted prefix and turn/end must still settle even if this supplemental
      // append is rejected by a listener or a closing session.
    }
  }

  private detachObservedSession(): void {
    const detach = this.detachSession
    this.detachSession = undefined
    try { detach?.() } catch { /* adapter teardown is best effort */ }
  }


  /** Persist the blocks already received for a failed or self-cancelled final step. */
  private settlePrefix(round: Round, interrupted: boolean): void {
    const blocks = round.writer.content()
    if (blocks.length === 0) return
    const step = currentStep(this.options.session)
    const route = this.options.session.requestContext()
    if (step === undefined || route === null || route === undefined) return
    this.options.session.append('assistant/message', {
      ...step,
      message: createAssistantMessage({
        content: blocks.map(block => ({ ...block })),
        source: { provider: route.provider, model: route.model },
      }),
      ...interrupted ? { interrupted: true } : {},
      ...round.usage === undefined ? {} : { usage: round.usage },
      stream: [],
    }, { surfaceOp: 'append' })
  }
}
