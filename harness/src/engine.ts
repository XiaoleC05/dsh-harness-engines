/**
 * The model route of one registered engine: an LLM adapter whose every conversation step runs one turn of the
 * Session's external engine conversation, plus the per-Session conversation pool behind it.
 * @module
 */

import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { brandString } from '@deepseek-ai/dsh-brand'
import { resolveCredentialValue } from './host.ts'
import { LlmAdapter, LlmError, resolveRetryPolicy } from '@deepseek-ai/dsh-llm'
import type {
  ContentBlock,
  GenerateOptions,
  LlmModelInfo,
  LlmProviderInfo,
  LlmResolvedModelInfo,
  ReasoningEffortId,
  RequestMessage,
  ResolvedRetryPolicy,
  StreamChunk,
  TokenUsage,
} from '@deepseek-ai/dsh-llm'
import type { Session, SessionId } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-permission-presets'
import type {} from '@deepseek-ai/dsh-user-approval'
import type {} from '@deepseek-ai/dsh-working-directory'
import { stepFailure } from './error.ts'
import type {
  HarnessBinding,
  HarnessDeliveredRecord,
  HarnessEngine,
  HarnessEngineConversation,
  HarnessEngineEvent,
  HarnessEnginePermissionDecision,
  HarnessEnginePermissionRequest,
  HarnessEngineRoute,
  HarnessEngineSessionRecord,
  HarnessEngineSessionState,
  HarnessEngineTurnOutcome,
} from './types.ts'

/** A repeated engine request would resend input the engine may already have acted on, so engine routes never retry. */
const NO_RETRY: ResolvedRetryPolicy = resolveRetryPolicy({ mode: 'normal', maxRetries: 0 }, 'harness engine route retryPolicy')

/** Binding and conversation records the harness service owns, passed to each engine route. */
export interface EngineRecords {
  bindingOf(session: Session): HarnessBinding | null
  conversationOf(session: Session, engine: string): HarnessEngineSessionState | undefined
  recordConversation(session: Session, record: HarnessEngineSessionRecord): void
  recordDelivered(session: Session, record: HarnessDeliveredRecord): void
}

/** Chunks produced by engine callbacks, drained by the adapter stream in order. */
class ChunkQueue {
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

/**
 * Assemble engine events into the block protocol: consecutive text or reasoning fragments share one block, and each
 * engine tool call contributes a start line and a result line to a reasoning block.
 */
class TurnWriter {
  private index = -1
  private open: { readonly type: 'text' | 'reasoning'; text: string } | undefined
  private blocks = 0
  private usage: TokenUsage | undefined
  /** Title and category of each call seen so far; later states may omit either. */
  private readonly tools = new Map<string, { readonly title: string; readonly kind: string | undefined }>()

  constructor(private readonly push: (chunk: StreamChunk) => void) {}

  write(event: HarnessEngineEvent): void {
    switch (event.kind) {
      case 'text':
        this.append('text', event.text)
        return
      case 'reasoning':
        this.append('reasoning', event.text)
        return
      case 'tool': {
        const known = this.tools.get(event.callId)
        const title = event.title.length > 0 ? event.title : known?.title ?? event.callId
        const kind = event.toolKind ?? known?.kind
        const label = kind === undefined ? title : `[${kind}] ${title}`
        if (event.status === 'completed' || event.status === 'failed') {
          this.line(`${event.status === 'completed' ? '✓' : '✗'} ${label}`)
        } else if (known === undefined) {
          this.line(`▶ ${label}`)
        }
        this.tools.set(event.callId, { title, kind })
        return
      }
      case 'usage':
        this.usage = event.usage
        return
      default: {
        const unknown: never = event
        throw new Error(`harness: unknown engine event ${JSON.stringify(unknown)}`)
      }
    }
  }

  finish(outcome: HarnessEngineTurnOutcome, engineName: string): void {
    this.closeBlock()
    if (this.usage !== undefined) this.push({ type: 'usage', usage: this.usage })
    switch (outcome.kind) {
      case 'completed':
        this.push(this.blocks === 0
          ? { type: 'finish', reason: { kind: 'error', failure: { message: `${engineName} ended the turn without output`, code: 'EMPTY_RESPONSE' } } }
          : { type: 'finish', reason: { kind: 'stop' } })
        return
      case 'max-tokens':
        this.push({ type: 'finish', reason: { kind: 'max-tokens' } })
        return
      case 'cancelled':
        this.push({ type: 'finish', reason: { kind: 'aborted', failure: { message: `${engineName} turn cancelled`, code: 'ABORTED' } } })
        return
      case 'failed':
        this.push({ type: 'finish', reason: { kind: 'error', failure: { message: outcome.message, code: outcome.code } } })
        return
      default: {
        const unknown: never = outcome
        throw new Error(`harness: unknown engine turn outcome ${JSON.stringify(unknown)}`)
      }
    }
  }

  private line(text: string): void {
    const open = this.open
    const separator = open?.type === 'reasoning' && open.text.length > 0 && !open.text.endsWith('\n') ? '\n' : ''
    this.append('reasoning', `${separator}${text}\n`)
  }

  private append(type: 'text' | 'reasoning', text: string): void {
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

  private closeBlock(): void {
    const open = this.open
    if (open === undefined) return
    this.open = undefined
    this.blocks += 1
    this.push({ type: 'block-end', index: this.index, block: { type: open.type, text: open.text } })
  }
}

/** The Session input an engine has not accepted yet. */
interface EngineInput {
  readonly text: string[]
  readonly throughMessageId: string
}

/** One Session's live conversation and its idle release. */
interface PoolEntry {
  readonly agent: Agent
  readonly conversation: HarnessEngineConversation
  idle: ReturnType<typeof setTimeout> | undefined
}

/** One registered engine's provider routes, conversation pool, and turn execution. */
export class EngineRoute {
  /** The adapter registered on `ctx.llm` for every route of the engine. */
  readonly adapter: LlmAdapter
  private readonly entries = new Map<SessionId, PoolEntry>()
  private closing = false

  /**
   * @param ctx - harness service context providing Agents, LLM, credentials, and the optional policy services.
   * @param engine - validated engine registration.
   * @param records - binding and conversation records owned by the harness service.
   */
  constructor(
    private readonly ctx: Context,
    readonly engine: HarnessEngine,
    private readonly records: EngineRecords,
  ) {
    this.adapter = new EngineRouteAdapter(this)
  }

  /**
   * Resolve one route of this engine.
   * @param provider - route name.
   * @returns the route.
   * @throws LlmError `NO_ADAPTER` when the engine does not serve the route.
   */
  route(provider: string): HarnessEngineRoute {
    const route = this.engine.routes[provider]
    if (route === undefined) throw new LlmError(`${this.engine.displayName} serves no route "${provider}"`, 'NO_ADAPTER')
    return route
  }

  /**
   * Run one model call: a conversation step becomes one engine turn; an auxiliary request goes to the auxiliary route.
   * @param options - the request the Agent loop or an auxiliary caller assembled.
   * @returns the turn's chunks.
   */
  async * stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    if (options.purpose !== undefined) {
      yield* this.auxiliary(options)
      return
    }
    const name = this.engine.displayName
    const agent = options.sessionId === undefined ? undefined : this.ctx.agents.get(options.sessionId)
    if (agent === undefined) {
      throw stepFailure('HARNESS_ENGINE_UNAVAILABLE', `${name} answers the conversation steps of a live Session only.`)
    }
    const binding = this.records.bindingOf(agent.session)
    if (binding !== null && binding.engine !== this.engine.id) {
      throw stepFailure('HARNESS_MODEL_LOCKED', `This session is bound to ${binding.provider}/${binding.model}; start a new session to use ${name}.`)
    }
    const previous = this.records.conversationOf(agent.session, this.engine.id)
    if (previous?.inherited === true) {
      throw stepFailure('HARNESS_ENGINE_FORK_UNSUPPORTED', `A forked session cannot continue the ${name} conversation of its source; start a new session.`)
    }
    const input = this.newInput(options.messages, previous?.deliveredThrough ?? null)
    if (input === undefined) {
      throw stepFailure('HARNESS_ENGINE_NO_INPUT', `${name} already received every message of this session; send a new message to continue.`)
    }
    const signal = options.signal ?? new AbortController().signal
    const conversation = await this.conversationFor(agent, options, previous, signal)
    const queue = new ChunkQueue()
    const writer = new TurnWriter((chunk) => { queue.push(chunk) })
    const turn = conversation.turn({
      text: input.text,
      ...options.reasoningEffort === undefined ? {} : { reasoningEffort: options.reasoningEffort },
      signal,
      delivered: () => {
        const externalSessionId = conversation.externalSessionId
        this.rememberConversation(agent, externalSessionId, this.directoryOf(agent))
        if (externalSessionId.length === 0) return
        this.records.recordDelivered(agent.session, {
          engine: this.engine.id,
          externalSessionId,
          throughMessageId: input.throughMessageId,
        })
      },
      emit: (event) => { writer.write(event) },
      decide: request => this.decide(agent, request, signal),
    })
    void turn.then(
      (outcome) => {
        writer.finish(outcome, name)
        queue.close()
      },
      (error: unknown) => { queue.fail(error) },
    ).finally(() => { this.scheduleIdle(agent) })
    yield* queue.drain()
  }

  /**
   * Close the conversation of one Session, when this engine holds one.
   * @param agent - Agent whose conversation is released; a later replacement under the same id is untouched.
   * @returns after the conversation process is released.
   */
  async release(agent: Agent): Promise<void> {
    const entry = this.entries.get(agent.id)
    if (entry === undefined || entry.agent !== agent) return
    await this.drop(entry)
  }

  /**
   * Close every conversation; later steps of this engine fail until it registers again.
   * @returns after every conversation process is released.
   */
  async close(): Promise<void> {
    this.closing = true
    await Promise.all([...this.entries.values()].map(async entry => this.drop(entry)))
  }

  private async drop(entry: PoolEntry): Promise<void> {
    if (this.entries.get(entry.agent.id) === entry) this.entries.delete(entry.agent.id)
    if (entry.idle !== undefined) clearTimeout(entry.idle)
    await entry.conversation.close()
  }

  private scheduleIdle(agent: Agent): void {
    const entry = this.entries.get(agent.id)
    if (entry === undefined || entry.agent !== agent) return
    if (entry.idle !== undefined) clearTimeout(entry.idle)
    entry.idle = setTimeout(() => {
      entry.idle = undefined
      this.drop(entry).catch((error: unknown) => {
        this.ctx.logger.warn(`harness ${this.engine.id}: idle release failed: %o`, error)
      })
    }, this.engine.idleTimeoutMs)
    entry.idle.unref()
  }

  private async conversationFor(
    agent: Agent,
    options: GenerateOptions,
    previous: HarnessEngineSessionState | undefined,
    signal: AbortSignal,
  ): Promise<HarnessEngineConversation> {
    if (this.closing) throw stepFailure('HARNESS_ENGINE_UNAVAILABLE', `${this.engine.displayName} is unloading.`)
    const existing = this.entries.get(agent.id)
    if (existing !== undefined && existing.agent === agent) {
      if (existing.idle !== undefined) clearTimeout(existing.idle)
      existing.idle = undefined
      return existing.conversation
    }
    if (existing !== undefined) await this.drop(existing)
    const route = this.route(options.provider)
    const cwd = previous?.cwd ?? this.directoryOf(agent)
    const env = await this.environment(route)
    const conversation = await this.engine.open({
      agent,
      provider: options.provider,
      model: options.model,
      ...options.reasoningEffort === undefined ? {} : { reasoningEffort: options.reasoningEffort },
      cwd,
      env,
      ...previous === undefined ? {} : { resume: { externalSessionId: previous.externalSessionId } },
      signal,
    })
    if (this.closing || this.ctx.agents.get(agent.id) !== agent) {
      await conversation.close()
      throw stepFailure('HARNESS_ENGINE_UNAVAILABLE', `The session left before ${this.engine.displayName} finished starting.`)
    }
    this.rememberConversation(agent, conversation.externalSessionId, cwd)
    const entry: PoolEntry = { agent, conversation, idle: undefined }
    this.entries.set(agent.id, entry)
    void conversation.closed.then(() => {
      if (this.entries.get(agent.id) !== entry) return
      this.entries.delete(agent.id)
      if (entry.idle !== undefined) clearTimeout(entry.idle)
    })
    return conversation
  }

  /** Record an engine conversation id once the process has reported one. */
  private rememberConversation(agent: Agent, externalSessionId: string, cwd: string): void {
    if (externalSessionId.length === 0) return
    const current = this.records.conversationOf(agent.session, this.engine.id)
    if (current?.externalSessionId === externalSessionId) return
    this.records.recordConversation(agent.session, {
      engine: this.engine.id,
      externalSessionId,
      cwd,
    })
  }

  private directoryOf(agent: Agent): string {
    const directory = this.ctx.get('workingDirectory')?.get(agent.session) ?? agent.session.header.cwd
    if (directory === undefined) {
      throw stepFailure('HARNESS_ENGINE_START_FAILED', `${this.engine.displayName} needs a session directory; this session records none.`)
    }
    return directory
  }

  private async environment(route: HarnessEngineRoute): Promise<Record<string, string>> {
    const env: Record<string, string> = { ...route.env }
    for (const [name, reference] of Object.entries(route.credentialEnv)) {
      const value = await resolveCredentialValue(this.ctx, reference)
      if (value === undefined) {
        throw stepFailure('HARNESS_ENGINE_START_FAILED', `Credential ${reference} for ${this.engine.displayName} (${name}) is not configured.`)
      }
      env[name] = value
    }
    return env
  }

  private newInput(messages: readonly RequestMessage[], deliveredThrough: string | null): EngineInput | undefined {
    let start = deliveredThrough === null ? -1 : messages.findIndex(message => message.id === deliveredThrough)
    if (start === -1) start = messages.findLastIndex(message => message.role === 'assistant')
    const text: string[] = []
    let through: string | undefined
    for (const message of messages.slice(start + 1)) {
      if (message.role !== 'user' || message.source === undefined) continue
      // Context the harness adds for its own loop (runtime snapshots, notices, catalogs) is not engine input.
      if ('form' in message.source && message.source.form !== undefined) continue
      const parts = this.textOf(message.content)
      if (parts.length === 0) continue
      text.push(...parts)
      through = message.id
    }
    return through === undefined ? undefined : { text, throughMessageId: through }
  }

  private textOf(content: readonly ContentBlock[]): string[] {
    const parts: string[] = []
    for (const block of content) {
      switch (block.type) {
        case 'text':
          if (block.text.trim().length > 0) parts.push(block.text)
          break
        case 'file':
          parts.push(this.ctx.llm.fileRequestText(block.attachment))
          break
        // Images and any block a later producer adds have no engine representation here.
        default:
          throw stepFailure(
            'HARNESS_ENGINE_UNSUPPORTED_CONTENT',
            `${this.engine.displayName} accepts text and file references only; remove the ${block.type} content and send again.`,
          )
      }
    }
    return parts
  }

  private async decide(
    agent: Agent,
    request: HarnessEnginePermissionRequest,
    signal: AbortSignal,
  ): Promise<HarnessEnginePermissionDecision> {
    const preset = this.ctx.get('permissionPresets')?.current(agent.session)
    const mode = (preset === undefined ? undefined : this.engine.permission.presets[preset]) ?? this.engine.permission.fallback
    if (mode === 'allow') return 'allow'
    if (mode === 'reject') return 'deny'
    const approval = this.ctx.get('approval')
    if (approval === undefined) return 'deny'
    const timeout = this.engine.approvalTimeoutMs
    const bounded = timeout === undefined ? signal : AbortSignal.any([signal, AbortSignal.timeout(timeout)])
    try {
      const outcome = await approval.request({
        agent,
        toolName: `${this.engine.displayName}: ${request.toolName}`,
        reason: request.title,
        signal: bounded,
      })
      return outcome === 'allowed-once' ? 'allow' : 'deny'
    } catch (error: unknown) {
      // An approval that cannot be asked or audited fails closed.
      this.ctx.logger.warn(`harness ${this.engine.id}: permission request failed closed: %o`, error)
      return 'deny'
    }
  }

  private auxiliary(options: GenerateOptions): AsyncIterable<StreamChunk> {
    const route = this.engine.auxiliaryRoute
    if (route === undefined) {
      throw stepFailure(
        'HARNESS_AUXILIARY_UNAVAILABLE',
        `${this.engine.displayName} does not answer "${String(options.purpose)}" requests; configure its auxiliaryRoute.`,
      )
    }
    const request: GenerateOptions = { ...options, provider: route.provider, model: route.model }
    delete request.reasoningEffort
    return this.ctx.llm.stream(request)
  }
}

/** The `ctx.llm` adapter of one engine: catalog facts from configuration, requests answered by the engine route. */
class EngineRouteAdapter extends LlmAdapter {
  constructor(private readonly owner: EngineRoute) {
    super()
  }

  override providerInfo(provider: string): LlmProviderInfo {
    return { id: provider, name: this.owner.route(provider).displayName }
  }

  override providerRetryPolicy(): ResolvedRetryPolicy {
    return NO_RETRY
  }

  override listModels(provider: string): Promise<readonly LlmModelInfo[]> {
    return Promise.resolve(this.owner.route(provider).models.map((model): LlmModelInfo => ({
      provider, id: model.id, name: model.name, inputModalities: ['text'],
    })))
  }

  override resolveModel(provider: string, model: string): Promise<LlmResolvedModelInfo> {
    const entry = this.owner.route(provider).models.find(candidate => candidate.id === model)
    if (entry === undefined) {
      return Promise.reject(new LlmError(`${this.owner.engine.displayName} route "${provider}" lists no model "${model}"`, 'UNKNOWN_MODEL'))
    }
    const efforts = entry.efforts ?? []
    return Promise.resolve<LlmResolvedModelInfo>({
      provider,
      id: entry.id,
      name: entry.name,
      inputModalities: ['text'],
      ...entry.contextWindow === undefined ? {} : { context: { contextWindow: entry.contextWindow } },
      ...efforts.length === 0 ? {} : {
        reasoning: {
          efforts: efforts.map(effort => ({ id: brandString<ReasoningEffortId>(effort), name: effort })),
          ...entry.defaultEffort === undefined ? {} : { defaultEffort: brandString<ReasoningEffortId>(entry.defaultEffort) },
        },
      },
    })
  }

  override stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    return this.owner.stream(options)
  }
}
