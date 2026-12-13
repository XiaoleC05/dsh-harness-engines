/**
 * One Session's persistent ACP conversation: a long-lived agent process, one ACP session created or resumed when the
 * conversation opens, and one `session/prompt` per engine turn.
 * @module
 */

import { Readable, Writable } from 'node:stream'
import {
  client as createAcpClientApp,
  methods,
  ndJsonStream,
  PROTOCOL_VERSION,
  type ContentBlock as AcpContentBlock,
  type InitializeResponse,
  type McpServer,
  type RequestPermissionRequest,
  type RequestPermissionResponse,
  type SessionConfigOption,
  type SessionUpdate,
  type StopReason,
} from '@agentclientprotocol/sdk'
import { HarnessError } from '@deepseek-ai/dsh-error'
import type {
  HarnessEngineConversation,
  HarnessEngineOpenRequest,
  HarnessEngineTurnOutcome,
  HarnessEngineTurnRequest,
} from 'dsh-harness'
import type { SubprocessHandle, SubprocessOutcome, SubprocessSpawnSpec } from '@deepseek-ai/dsh-subprocess'

/**
 * Engine failure raised inside the ACP process. Defined here so the row does not import
 * `dsh-harness` at runtime; installed hosts load that plugin by file path.
 */
class AcpEngineError extends HarnessError {
  /**
   * @param message - names the failed stage and the safe next step.
   * @param code - `HARNESS_*` failure code.
   * @param options - standard `cause` chaining.
   */
  constructor(message: string, code: string, options?: ErrorOptions) {
    super(message, code, options)
    this.name = 'AcpEngineError'
  }
}

/** JSON-RPC error code ACP agents return when a request needs authentication. */
const AUTH_REQUIRED_CODE = -32000

/** Longest engine error text carried into a failure message. */
const MAX_DETAIL_CHARS = 500

/** Resolved process, protocol, and teardown settings of one ACP engine. */
export interface AcpConversationSpec {
  /** Engine display name used in failure messages. */
  readonly displayName: string
  /** Executable started for each conversation. */
  readonly command: string
  /** Arguments before model arguments are inserted. */
  readonly args: readonly string[]
  /** Model and effort arguments inserted into `args`; `{model}` and `{effort}` are replaced. */
  readonly modelArgs?: {
    readonly insertAt: number
    readonly model: readonly string[]
    readonly effort: readonly string[]
  }
  /** ACP session configuration options that receive the model and the effort. */
  readonly configOptions?: { readonly model?: string; readonly effort?: string }
  /** Authentication method used when the agent answers `auth_required`. */
  readonly authenticate?: { readonly methodId: string }
  /** Resumption methods tried in order for a recorded conversation. */
  readonly resume: readonly ('resume' | 'load')[]
  /** Bound for each startup request, in milliseconds. */
  readonly startTimeoutMs: number
  /** Wait for the agent to end a cancelled prompt before the process is closed, in milliseconds. */
  readonly cancelGraceMs: number
  /** Grace after stdin EOF before the process range is terminated, in milliseconds. */
  readonly disposeEofGraceMs: number
  /** Grace between termination tiers, in milliseconds. */
  readonly disposeGraceMs: number
  /** Shared subprocess service spawn operation. */
  readonly spawn: (spec: SubprocessSpawnSpec) => SubprocessHandle
  /** Host diagnostic sink. */
  readonly warn: (message: string, error: unknown) => void
}

/** The active turn that receives session updates and permission requests. */
interface ActiveTurn {
  readonly request: HarnessEngineTurnRequest
}

/** Some agents expose effort as a model variant instead of a separate configuration option. */
function variantFor(
  options: readonly SessionConfigOption[] | null | undefined,
  modelOption: string,
  effortOption: string | undefined,
  request: HarnessEngineOpenRequest,
): string | undefined {
  if (request.reasoningEffort === undefined || options?.some(option => option.id === effortOption)) return undefined
  const selector = options?.find(option => option.id === modelOption)
  if (selector?.type !== 'select') return undefined
  const variant = `${request.model}-${request.reasoningEffort}`
  const advertised = selector.options.some(item => 'options' in item
    ? item.options.some(entry => entry.value === variant)
    : item.value === variant)
  return advertised ? variant : undefined
}

/** Bounded engine-provided text for a failure message. */
function detailOf(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error)
  return message.length <= MAX_DETAIL_CHARS ? message : `${message.slice(0, MAX_DETAIL_CHARS - 1)}…`
}

/** Exit facts as a short phrase. */
function exitText(outcome: SubprocessOutcome | undefined): string {
  if (outcome === undefined) return 'ended its protocol stream'
  return outcome.signal === null ? `exited with code ${String(outcome.exitCode)}` : `was terminated by ${outcome.signal}`
}

/** Whether an ACP request failed because the agent needs authentication. */
function needsAuthentication(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false
  const code: unknown = Reflect.get(error, 'code')
  return code === AUTH_REQUIRED_CODE
}

/**
 * Build the process argv: `args` with the model arguments inserted, placeholders replaced.
 * @param spec - engine process settings.
 * @param model - the Session's engine model id.
 * @param effort - the Session's effort, when chosen; effort arguments are omitted otherwise.
 * @returns the executable followed by its arguments.
 */
export function conversationArgv(spec: AcpConversationSpec, model: string, effort: string | undefined): string[] {
  const args = [...spec.args]
  if (spec.modelArgs !== undefined) {
    const inserted = [
      ...spec.modelArgs.model.map(part => part.replaceAll('{model}', model)),
      ...effort === undefined ? [] : spec.modelArgs.effort.map(part => part.replaceAll('{effort}', effort)),
    ]
    args.splice(spec.modelArgs.insertAt, 0, ...inserted)
  }
  return [spec.command, ...args]
}

/**
 * Map an ACP stop reason to the turn outcome.
 * @param reason - stop reason of `session/prompt`.
 * @param displayName - engine name for the failure message.
 * @returns the terminal outcome; an unknown future reason is a failure, never a completion.
 */
export function stopOutcome(reason: StopReason, displayName: string): HarnessEngineTurnOutcome {
  switch (reason) {
    case 'end_turn':
    case 'refusal':
      return { kind: 'completed' }
    case 'max_tokens':
      return { kind: 'max-tokens' }
    case 'cancelled':
      return { kind: 'cancelled' }
    case 'max_turn_requests':
      return { kind: 'failed', code: 'HARNESS_ENGINE_TURN_FAILED', message: `${displayName} reached its request limit for one turn.` }
    // A stop reason a later protocol version adds is not a known completion.
    default:
      return { kind: 'failed', code: 'HARNESS_ENGINE_TURN_FAILED', message: `${displayName} ended the turn with stop reason "${String(reason)}".` }
  }
}

/**
 * Forward one session update of the active turn as an engine event.
 * @param update - the ACP session update.
 * @param request - the active turn.
 */
export function forwardUpdate(update: SessionUpdate, request: HarnessEngineTurnRequest): void {
  switch (update.sessionUpdate) {
    case 'agent_message_chunk':
      if (update.content.type === 'text') request.emit({ kind: 'text', text: update.content.text })
      return
    case 'agent_thought_chunk':
      if (update.content.type === 'text') request.emit({ kind: 'reasoning', text: update.content.text })
      return
    case 'tool_call':
      request.emit({
        kind: 'tool',
        callId: update.toolCallId,
        title: update.title,
        ...update.kind === undefined ? {} : { toolKind: update.kind },
        status: update.status ?? 'pending',
      })
      return
    case 'tool_call_update':
      if ((update.status ?? undefined) === undefined && (update.title ?? undefined) === undefined) return
      request.emit({
        kind: 'tool',
        callId: update.toolCallId,
        title: update.title ?? '',
        ...update.kind === undefined || update.kind === null ? {} : { toolKind: update.kind },
        status: update.status ?? 'in_progress',
      })
      return
    // Plans, commands, modes, configuration, usage, compaction, and replayed user chunks are not turn output.
    default:
      return
  }
}

/**
 * Open a Session's ACP conversation: start the agent process, initialize, create or resume the ACP session, and
 * apply the model. A failure releases the process before rejecting.
 * @param spec - engine process and protocol settings.
 * @param request - Session, model, directory, environment, recorded conversation, and cancellation.
 * @returns the live conversation.
 */
export async function openAcpConversation(
  spec: AcpConversationSpec,
  request: HarnessEngineOpenRequest,
): Promise<HarnessEngineConversation> {
  request.signal.throwIfAborted()
  let child: SubprocessHandle
  try {
    child = spec.spawn({
      argv: conversationArgv(spec, request.model, request.reasoningEffort),
      cwd: request.cwd,
      stdio: { stdin: 'pipe', stdout: 'pipe', stderr: 'inherit' },
      graceMs: spec.disposeGraceMs,
      env: request.env,
    })
  } catch (error: unknown) {
    throw new AcpEngineError(`${spec.displayName} could not start: ${detailOf(error)}`, 'HARNESS_ENGINE_START_FAILED', { cause: error })
  }
  /* v8 ignore next 3 -- piped dispositions expose both streams by the subprocess contract. */
  if (child.stdin === undefined || child.stdout === undefined) {
    throw new AcpEngineError(`${spec.displayName} started without protocol streams`, 'HARNESS_ENGINE_START_FAILED')
  }

  let outcome: SubprocessOutcome | undefined
  const exited = child.done.then(
    (value) => { outcome = value },
    (error: unknown) => { spec.warn(`${spec.displayName} process failed`, error) },
  )
  let sessionId: string | undefined
  let loading = false
  let active: ActiveTurn | undefined
  const executions = new Set<string>()
  let occupancy: { used: number; size: number } | undefined
  /** Whether the agent advertised image content in `session/prompt`. */
  let acceptsImages = false
  const answer = async (params: RequestPermissionRequest): Promise<RequestPermissionResponse> => {
    const turn = active
    if (turn === undefined || params.sessionId !== sessionId) return { outcome: { outcome: 'cancelled' } }
    const call = params.toolCall
    const decision = await turn.request.decide({
      toolName: call.name ?? call.kind ?? 'tool',
      title: call.title ?? call.toolCallId,
    })
    if (turn !== active || turn.request.signal.aborted) return { outcome: { outcome: 'cancelled' } }
    const preferred = decision === 'allow' ? 'allow_once' : 'reject_once'
    const option = params.options.find(candidate => candidate.kind === preferred)
    return option === undefined
      ? { outcome: { outcome: 'cancelled' } }
      : { outcome: { outcome: 'selected', optionId: option.optionId } }
  }
  const connection = createAcpClientApp({ name: 'deepseek-harness' })
    .onNotification(methods.client.session.update, ({ params }) => {
      const turn = active
      if (loading || params.sessionId !== sessionId) return Promise.resolve()
      const update = params.update
      if (update.sessionUpdate === 'usage_update') {
        // ACP reports an absolute reading. A compaction can reduce it between turns.
        if (Number.isSafeInteger(update.used) && update.used >= 0
          && Number.isSafeInteger(update.size) && update.size > 0) {
          occupancy = { used: update.used, size: update.size }
        }
        return Promise.resolve()
      }
      if (update.sessionUpdate === 'tool_call' || update.sessionUpdate === 'tool_call_update') {
        if (update.status === 'completed' || update.status === 'failed') executions.delete(update.toolCallId)
        else if (turn !== undefined && update.kind === 'execute') executions.add(update.toolCallId)
      }
      if (turn !== undefined) forwardUpdate(update, turn.request)
      return Promise.resolve()
    })
    .onRequest(methods.client.session.requestPermission, ({ params }) => answer(params))
    .connect(ndJsonStream(
      Writable.toWeb(child.stdin) as WritableStream<Uint8Array>,
      Readable.toWeb(child.stdout) as ReadableStream<Uint8Array>,
    ))
  const agent = connection.agent

  let disposal: Promise<void> | undefined
  const close = (): Promise<void> => (disposal ??= (async () => {
    connection.close()
    child.stdin?.end()
    let quiescent = false
    try {
      quiescent = await child.waitForExit(AbortSignal.timeout(spec.disposeEofGraceMs))
    } catch (error: unknown) {
      spec.warn(`${spec.displayName} exit observation failed`, error)
    }
    if (!quiescent) {
      child.terminate()
      await child.waitForExit()
    }
  })())
  const closed = Promise.race([exited, connection.closed.then(() => undefined, () => undefined)])

  /** Bound one startup request by the startup timeout, the caller's cancellation, and process exit. */
  const during = async <T>(operation: Promise<T>, stage: string): Promise<T> => {
    const bound = AbortSignal.any([request.signal, AbortSignal.timeout(spec.startTimeoutMs)])
    const stopped = Promise.withResolvers<never>()
    const onAbort = (): void => { stopped.reject(bound.reason) }
    bound.addEventListener('abort', onAbort, { once: true })
    if (bound.aborted) onAbort()
    const ended = closed.then((): never => { throw new Error(`${spec.displayName} ${exitText(outcome)}`) })
    stopped.promise.catch(() => {})
    ended.catch(() => {})
    try {
      return await Promise.race([operation, stopped.promise, ended])
    } catch (error: unknown) {
      if (error instanceof AcpEngineError) throw error
      request.signal.throwIfAborted()
      if (bound.aborted) {
        throw new AcpEngineError(`${spec.displayName} did not finish ${stage} within ${spec.startTimeoutMs} ms.`, 'HARNESS_ENGINE_START_FAILED', { cause: error })
      }
      throw new AcpEngineError(`${spec.displayName} failed during ${stage}: ${detailOf(error)}`, 'HARNESS_ENGINE_START_FAILED', { cause: error })
    } finally {
      bound.removeEventListener('abort', onAbort)
    }
  }

  /** Run one session request, authenticating once when the agent requires it. */
  const authenticated = async <T>(operation: () => Promise<T>, stage: string): Promise<T> => {
    try {
      return await during(operation(), stage)
    } catch (error: unknown) {
      if (!needsAuthentication(error instanceof AcpEngineError ? error.cause : error)) throw error
      const method = spec.authenticate
      if (method === undefined) {
        throw new AcpEngineError(`${spec.displayName} requires sign-in; sign in with its CLI, then send the message again.`, 'HARNESS_ENGINE_AUTH_REQUIRED', { cause: error })
      }
      try {
        await during(agent.request(methods.agent.authenticate, { methodId: method.methodId }), 'authentication')
      } catch (authError: unknown) {
        throw new AcpEngineError(
          `${spec.displayName} sign-in with method "${method.methodId}" failed; sign in with its CLI, then send the message again.`,
          'HARNESS_ENGINE_AUTH_REQUIRED',
          { cause: authError },
        )
      }
      return during(operation(), stage)
    }
  }

  const resumeSession = async (initialized: InitializeResponse, id: string): Promise<SessionConfigOption[] | null | undefined> => {
    const capabilities = initialized.agentCapabilities
    const failures: unknown[] = []
    for (const method of spec.resume) {
      if (method === 'resume' && (capabilities?.sessionCapabilities?.resume ?? null) === null) continue
      if (method === 'load' && capabilities?.loadSession !== true) continue
      try {
        if (method === 'resume') {
          const result = await authenticated(() => agent.request(methods.agent.session.resume, { sessionId: id, cwd: request.cwd, mcpServers }), 'session resume')
          return result.configOptions
        } else {
          loading = true
          try {
            const result = await authenticated(() => agent.request(methods.agent.session.load, { sessionId: id, cwd: request.cwd, mcpServers }), 'session load')
            return result?.configOptions
          } finally {
            loading = false
          }
        }
      } catch (error: unknown) {
        if (error instanceof AcpEngineError && error.code === 'HARNESS_ENGINE_AUTH_REQUIRED') throw error
        request.signal.throwIfAborted()
        failures.push(error)
      }
    }
    throw new AcpEngineError(
      failures.length === 0
        ? `${spec.displayName} supports none of the configured resume methods (${spec.resume.join(', ')}); this session's conversation cannot continue. Start a new session.`
        : `${spec.displayName} could not resume this session's conversation: ${detailOf(failures.at(-1))}. Start a new session.`,
      'HARNESS_ENGINE_SESSION_LOST',
      { cause: failures.at(-1) },
    )
  }

  // Endpoints the Host offers ride the session, where ACP mounts its MCP servers. The URL already
  // carries the endpoint token, so the header list stays empty.
  const mcpServers: McpServer[] = (request.mcpServers ?? []).map(server => ({
    type: 'http' as const,
    name: server.name,
    url: server.url,
    headers: [],
  }))
  try {
    const initialized = await during(agent.request(methods.agent.initialize, {
      protocolVersion: PROTOCOL_VERSION,
      clientCapabilities: {},
    }), 'initialization')
    acceptsImages = initialized.agentCapabilities?.promptCapabilities?.image === true
    let advertised: SessionConfigOption[] | null | undefined
    if (request.resume === undefined) {
      const created = await authenticated(() => agent.request(methods.agent.session.new, { cwd: request.cwd, mcpServers }), 'session creation')
      const id: unknown = Reflect.get(created, 'sessionId')
      if (typeof id !== 'string' || id.length === 0) {
        throw new AcpEngineError(`${spec.displayName} created a session without an id.`, 'HARNESS_ENGINE_START_FAILED')
      }
      sessionId = id
      advertised = created.configOptions
    } else {
      advertised = await resumeSession(initialized, request.resume.externalSessionId)
      sessionId = request.resume.externalSessionId
    }
    const options = spec.configOptions
    const current = sessionId
    const variant = options?.model === undefined ? undefined : variantFor(advertised, options.model, options.effort, request)
    if (options?.model !== undefined) {
      const configId = options.model
      const value = variant ?? request.model
      await during(agent.request(methods.agent.session.setConfigOption, { sessionId: current, configId, value }), `model selection (${value})`)
    }
    if (variant === undefined && options?.effort !== undefined && request.reasoningEffort !== undefined) {
      const configId = options.effort
      const value = request.reasoningEffort
      await during(agent.request(methods.agent.session.setConfigOption, { sessionId: current, configId, value }), `effort selection (${value})`)
    }
  } catch (error: unknown) {
    try {
      await close()
    } catch (closeError: unknown) {
      spec.warn(`${spec.displayName} startup cleanup failed`, closeError)
    }
    throw error
  }

  // A resumed ACP session already holds the brief in its own history; only a new one needs it.
  let pendingInstructions = request.resume === undefined ? request.instructions : undefined
  const externalSessionId = sessionId
  return {
    externalSessionId,
    get childCount() { return executions.size },
    get contextUsed() { return occupancy?.used },
    get contextWindow() { return occupancy?.size },
    closed,
    close,
    turn: async (turn: HarnessEngineTurnRequest): Promise<HarnessEngineTurnOutcome> => {
      if (disposal !== undefined || connection.signal.aborted) {
        return { kind: 'failed', code: 'HARNESS_ENGINE_TURN_FAILED', message: `${spec.displayName} ${exitText(outcome)} before the turn started.` }
      }
      // An already cancelled step never reaches the agent, so its input stays undelivered for the next turn.
      if (turn.signal.aborted) return { kind: 'cancelled' }
      const cancelled = Promise.withResolvers<'cancel-timeout'>()
      let timer: ReturnType<typeof setTimeout> | undefined
      let listening = false
      const onAbort = (): void => {
        agent.notify(methods.agent.session.cancel, { sessionId: externalSessionId }).catch((error: unknown) => {
          spec.warn(`${spec.displayName} cancel notification failed`, error)
        })
        timer = setTimeout(() => { cancelled.resolve('cancel-timeout') }, spec.cancelGraceMs)
      }
      try {
        // Every step that can throw runs inside the block that clears the active turn.
        active = { request: turn }
        const blocks: AcpContentBlock[] = []
        const brief = pendingInstructions
        // ACP carries no system prompt, so the rendered Session prompt leads the first turn.
        if (brief !== undefined) blocks.push({ type: 'text', text: brief })
        for (const part of turn.content ?? [...turn.text, ...turn.images]) {
          if (typeof part === 'string') {
            blocks.push({ type: 'text', text: part })
            continue
          }
          const image = part
          if (!acceptsImages) {
            // The agent declared no image support; the turn still carries the rest of the input.
            spec.warn(`${spec.displayName} did not advertise image input; ${image.name ?? 'an image'} was sent as text`, new Error('promptCapabilities.image is false'))
            blocks.push({ type: 'text', text: `[image omitted because this agent accepts text only: ${image.name ?? `${image.width}x${image.height} ${image.mediaType}`}]` })
            continue
          }
          blocks.push({ type: 'image', mimeType: image.mediaType, data: Buffer.from(image.data).toString('base64') })
        }
        const prompt = agent.request(methods.agent.session.prompt, { sessionId: externalSessionId, prompt: blocks })
        if (brief !== undefined) pendingInstructions = undefined
        turn.delivered()
        turn.signal.addEventListener('abort', onAbort, { once: true })
        listening = true
        if (turn.signal.aborted) onAbort()
        const settled = await Promise.race([
          prompt.then(response => ({ kind: 'response' as const, response }), (error: unknown) => ({ kind: 'error' as const, error })),
          closed.then(() => ({ kind: 'closed' as const })),
          cancelled.promise.then(() => ({ kind: 'cancel-timeout' as const })),
        ])
        switch (settled.kind) {
          case 'response':
            return turn.signal.aborted ? { kind: 'cancelled' } : stopOutcome(settled.response.stopReason, spec.displayName)
          case 'error':
            if (turn.signal.aborted) return { kind: 'cancelled' }
            return { kind: 'failed', code: 'HARNESS_ENGINE_TURN_FAILED', message: `${spec.displayName} failed the turn: ${detailOf(settled.error)}` }
          case 'closed':
            if (turn.signal.aborted) return { kind: 'cancelled' }
            return { kind: 'failed', code: 'HARNESS_ENGINE_TURN_FAILED', message: `${spec.displayName} ${exitText(outcome)} during the turn.` }
          case 'cancel-timeout':
            // The agent ignored the cancellation; its process is released and the next turn resumes the conversation.
            await close()
            return { kind: 'cancelled' }
          default: {
            const unknown: never = settled
            throw new Error(`harness-engine-acp: unknown turn settlement ${JSON.stringify(unknown)}`)
          }
        }
      } finally {
        active = undefined
        executions.clear()
        if (timer !== undefined) clearTimeout(timer)
        if (listening) turn.signal.removeEventListener('abort', onAbort)
      }
    },
  }
}
