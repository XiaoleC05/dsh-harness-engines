/**
 * One Session's Claude Code conversation: a long-lived `claude -p` process speaking stream-json,
 * and one user message per engine turn. Claude Code 2.1 has no `acp` command; this is the CLI's
 * stream-json control protocol (`--permission-prompt-tool stdio`).
 * @module
 */

import { randomUUID } from 'node:crypto'
import { StringDecoder } from 'node:string_decoder'
import type { Readable, Writable } from 'node:stream'
import { HarnessError } from '@deepseek-ai/dsh-error'
import type {
  HarnessEngineConversation,
  HarnessEngineOpenRequest,
  HarnessEngineTurnOutcome,
  HarnessEngineTurnRequest,
} from 'dsh-harness'
import type { SubprocessHandle, SubprocessOutcome, SubprocessSpawnSpec } from '@deepseek-ai/dsh-subprocess'

/** Failure raised by the Claude Code process. */
class ClaudeEngineError extends HarnessError {
  /**
   * @param message - names the failed stage and the safe next step.
   * @param code - `HARNESS_*` failure code.
   * @param options - standard `cause` chaining.
   */
  constructor(message: string, code: string, options?: ErrorOptions) {
    super(message, code, options)
    this.name = 'ClaudeEngineError'
  }
}

/** Resolved process and teardown settings of one Claude Code engine. */
export interface ClaudeConversationSpec {
  /** Engine display name used in failure messages. */
  readonly displayName: string
  /** Executable started for each conversation. */
  readonly command: string
  /** Arguments before `--model`, `--effort`, and `--resume`. */
  readonly args: readonly string[]
  /** Bound for startup, in milliseconds. */
  readonly startTimeoutMs: number
  /** Wait for a cancelled turn to finish before the process is released, in milliseconds. */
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

interface ActiveTurn {
  readonly request: HarnessEngineTurnRequest
  readonly done: PromiseWithResolvers<HarnessEngineTurnOutcome>
  sawText: boolean
  readonly streamed: Set<string>
}

/**
 * Build the process argv. Model, effort, and resume are appended so a profile can replace `args`
 * without restating them.
 * @param spec - engine process settings.
 * @param model - the Session's model id.
 * @param effort - the Session's effort, when chosen.
 * @param resume - recorded Claude session id, when reopening.
 * @returns the executable followed by its arguments.
 */
export function claudeArgv(
  spec: ClaudeConversationSpec,
  model: string,
  effort: string | undefined,
  resume: string | undefined,
): string[] {
  const args = [...spec.args, '--model', model]
  if (effort !== undefined) args.push('--effort', effort)
  if (resume !== undefined) args.push('--resume', resume)
  return [spec.command, ...args]
}

function detailOf(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error)
  return message.length <= 500 ? message : `${message.slice(0, 499)}…`
}

function writeLine(stdin: Writable, value: unknown): void {
  stdin.write(`${JSON.stringify(value)}\n`)
}

function objectOf(value: unknown): Record<string, unknown> | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  return value as Record<string, unknown>
}

function textOf(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined
}

/**
 * Open a Claude Code conversation. A failure releases the process before rejecting.
 * @param spec - engine process settings.
 * @param request - Session, model, directory, environment, recorded conversation, and cancellation.
 * @returns the live conversation.
 */
export async function openClaudeConversation(
  spec: ClaudeConversationSpec,
  request: HarnessEngineOpenRequest,
): Promise<HarnessEngineConversation> {
  request.signal.throwIfAborted()
  let child: SubprocessHandle
  try {
    child = spec.spawn({
      argv: claudeArgv(spec, request.model, request.reasoningEffort, request.resume?.externalSessionId),
      cwd: request.cwd,
      stdio: { stdin: 'pipe', stdout: 'pipe', stderr: 'inherit' },
      graceMs: spec.disposeGraceMs,
      env: request.env,
    })
  } catch (error: unknown) {
    throw new ClaudeEngineError(`${spec.displayName} could not start: ${detailOf(error)}`, 'HARNESS_ENGINE_START_FAILED', { cause: error })
  }
  if (child.stdin === undefined || child.stdout === undefined) {
    throw new ClaudeEngineError(`${spec.displayName} started without protocol streams`, 'HARNESS_ENGINE_START_FAILED')
  }
  const stdin = child.stdin
  const session = new ClaudeSession(spec, child, stdin, child.stdout)
  try {
    await session.opened(request)
    return {
      get externalSessionId() { return session.externalSessionId },
      closed: session.closed,
      close: () => session.close(),
      turn: turn => session.turn(turn),
    }
  } catch (error: unknown) {
    try {
      await session.close()
    } catch (closeError: unknown) {
      spec.warn(`${spec.displayName} startup cleanup failed`, closeError)
    }
    throw error
  }
}

/** Stdio session for one Claude Code process. */
class ClaudeSession {
  readonly closed: Promise<void>
  private sessionId: string | undefined
  private active: ActiveTurn | undefined
  private outcome: SubprocessOutcome | undefined
  private disposal: Promise<void> | undefined
  private initRequestId: string | undefined
  private protocolSettled = false
  private pendingDelivered: (() => void) | undefined
  private readonly protocolReady: PromiseWithResolvers<void>
  private readonly decoder = new StringDecoder('utf8')
  private buffer = ''

  /** Claude session id once `system/init` or a resume id provides one. */
  get externalSessionId(): string {
    return this.sessionId ?? ''
  }

  constructor(
    private readonly spec: ClaudeConversationSpec,
    private readonly child: SubprocessHandle,
    private readonly stdin: Writable,
    stdout: Readable,
  ) {
    this.protocolReady = Promise.withResolvers<void>()
    this.protocolReady.promise.catch(() => {})
    const exited = child.done.then(
      (value) => { this.outcome = value },
      (error: unknown) => { this.spec.warn(`${spec.displayName} process failed`, error) },
    )
    this.closed = exited.then(() => undefined)
    stdin.on('error', (error: Error) => { this.fail(error) })
    stdout.on('data', (chunk: Buffer | string) => { this.onData(chunk) })
    stdout.on('error', (error: Error) => { this.fail(error) })
    this.closed.then(() => {
      const turn = this.active
      if (turn !== undefined) turn.done.resolve(this.closedOutcome(turn.request))
      this.fail(new ClaudeEngineError(`${spec.displayName} ended before its session was ready.`, 'HARNESS_ENGINE_START_FAILED'))
    }, () => {})
  }

  /**
   * Send the control-protocol initialize and wait until the CLI accepts it.
   * Claude Code 2.1 answers initialize with `control_response` and emits `system/init`
   * only after the first user message, so this does not wait for the session id.
   * A resumed process already knows its id from `--resume`.
   * @param request - opening request, including cancellation and an optional resume id.
   * @returns the Claude session id when it is already known, otherwise an empty string.
   */
  async opened(request: HarnessEngineOpenRequest): Promise<string> {
    const resumeId = request.resume?.externalSessionId
    if (resumeId !== undefined && this.sessionId === undefined) {
      this.sessionId = resumeId
    }
    const requestId = randomUUID()
    this.initRequestId = requestId
    writeLine(this.stdin, {
      type: 'control_request',
      request_id: requestId,
      request: { subtype: 'initialize', protocolVersion: '1.0' },
    })
    const bound = AbortSignal.any([request.signal, AbortSignal.timeout(this.spec.startTimeoutMs)])
    try {
      await new Promise<void>((resolve, reject) => {
        const onAbort = (): void => { reject(bound.reason instanceof Error ? bound.reason : new Error(`${this.spec.displayName} did not finish initialization within ${this.spec.startTimeoutMs} ms.`)) }
        bound.addEventListener('abort', onAbort, { once: true })
        this.protocolReady.promise.then(
          () => { bound.removeEventListener('abort', onAbort); resolve() },
          (error: unknown) => { bound.removeEventListener('abort', onAbort); reject(error) },
        )
      })
      return this.externalSessionId
    } catch (error: unknown) {
      request.signal.throwIfAborted()
      if (error instanceof ClaudeEngineError) throw error
      const auth = /sign in|login|unauthorized|not logged/i.test(detailOf(error))
      throw new ClaudeEngineError(
        auth
          ? `${this.spec.displayName} requires sign-in; sign in with its CLI, then send the message again.`
          : `${this.spec.displayName} did not become ready: ${detailOf(error)}`,
        auth ? 'HARNESS_ENGINE_AUTH_REQUIRED' : 'HARNESS_ENGINE_START_FAILED',
        { cause: error },
      )
    }
  }

  /**
   * Run one turn on the open process.
   * @param request - input, cancellation, and reporting callbacks.
   * @returns the turn's terminal outcome.
   */
  async turn(request: HarnessEngineTurnRequest): Promise<HarnessEngineTurnOutcome> {
    if (this.disposal !== undefined || !this.protocolSettled) {
      return { kind: 'failed', code: 'HARNESS_ENGINE_TURN_FAILED', message: `${this.spec.displayName} is not running.` }
    }
    // An already cancelled step never reaches the process, so its input stays undelivered for the next turn.
    if (request.signal.aborted) return { kind: 'cancelled' }
    const done = Promise.withResolvers<HarnessEngineTurnOutcome>()
    let timer: ReturnType<typeof setTimeout> | undefined
    const timedOut = Promise.withResolvers<void>()
    const onAbort = (): void => {
      timer = setTimeout(() => timedOut.resolve(), this.spec.cancelGraceMs)
      try {
        writeLine(this.stdin, {
          type: 'control_request',
          request_id: randomUUID(),
          request: { subtype: 'interrupt' },
        })
      } catch (error: unknown) {
        this.spec.warn(`${this.spec.displayName} interrupt failed`, error)
        timedOut.resolve()
      }
    }
    try {
      // Every step that can throw runs inside the block that clears the active turn.
      this.active = { request, done, sawText: false, streamed: new Set() }
      const content = (request.content ?? [...request.text, ...request.images]).map(part =>
        typeof part === 'string' ? { type: 'text', text: part } : {
          type: 'image',
          source: { type: 'base64', media_type: part.mediaType, data: Buffer.from(part.data).toString('base64') },
        })
      const message: Record<string, unknown> = {
        type: 'user',
        message: { role: 'user', content },
      }
      if (this.sessionId !== undefined) message.session_id = this.sessionId
      writeLine(this.stdin, message)
      this.noteDelivered(request)
      request.signal.addEventListener('abort', onAbort, { once: true })
      if (request.signal.aborted) onAbort()
      const outcome = await Promise.race([done.promise, timedOut.promise])
      if (outcome !== undefined) return outcome
      await this.close()
      return { kind: 'cancelled' }
    } finally {
      this.active = undefined
      this.pendingDelivered = undefined
      if (timer !== undefined) clearTimeout(timer)
      request.signal.removeEventListener('abort', onAbort)
    }
  }

  /**
   * Stop the process. Idempotent.
   * @returns after the process range is released.
   */
  close(): Promise<void> {
    return this.disposal ??= (async () => {
      this.stdin.end()
      let quiescent = false
      try {
        quiescent = await this.child.waitForExit(AbortSignal.timeout(this.spec.disposeEofGraceMs))
      } catch (error: unknown) {
        this.spec.warn(`${this.spec.displayName} exit observation failed`, error)
      }
      if (!quiescent) {
        this.child.terminate()
        await this.child.waitForExit()
      }
    })()
  }

  private closedOutcome(request: HarnessEngineTurnRequest): HarnessEngineTurnOutcome {
    if (request.signal.aborted) return { kind: 'cancelled' }
    const outcome = this.outcome
    const how = outcome === undefined
      ? 'ended its protocol stream'
      : outcome.signal === null ? `exited with code ${String(outcome.exitCode)}` : `was terminated by ${outcome.signal}`
    return { kind: 'failed', code: 'HARNESS_ENGINE_TURN_FAILED', message: `${this.spec.displayName} ${how} during the turn.` }
  }

  private onData(chunk: Buffer | string): void {
    this.buffer += typeof chunk === 'string' ? chunk : this.decoder.write(chunk)
    for (;;) {
      const newline = this.buffer.indexOf('\n')
      if (newline < 0) break
      const line = this.buffer.slice(0, newline).replace(/\r$/, '').trim()
      this.buffer = this.buffer.slice(newline + 1)
      if (line.length > 0) this.onLine(line)
    }
  }

  private onLine(line: string): void {
    let parsed: unknown
    try {
      parsed = JSON.parse(line)
    } catch (error: unknown) {
      this.spec.warn(`${this.spec.displayName} ignored a non-JSON line`, error)
      return
    }
    const message = objectOf(parsed)
    if (message === undefined) return
    const type = message.type
    if (type === 'system' && message.subtype === 'init') {
      const id = textOf(message.session_id)
      if (id !== undefined && this.sessionId === undefined) {
        this.sessionId = id
      }
      this.markProtocolReady()
      if (this.sessionId !== undefined) this.pendingDelivered?.()
      return
    }
    if (type === 'control_request') {
      void this.answerControl(message)
      return
    }
    if (type === 'control_response') {
      const response = objectOf(message.response)
      if (textOf(response?.request_id) === this.initRequestId) {
        if (response?.subtype === 'success') this.markProtocolReady()
        else this.fail(new ClaudeEngineError(`${this.spec.displayName} rejected initialization.`, 'HARNESS_ENGINE_START_FAILED'))
      }
      return
    }
    const turn = this.active
    if (turn === undefined) return
    if (type === 'stream_event') {
      this.onStream(turn, message.event)
      return
    }
    if (type === 'assistant') {
      this.onAssistant(turn, message.message)
      return
    }
    if (type === 'result') this.onResult(turn, message)
  }

  private onStream(turn: ActiveTurn, event: unknown): void {
    const record = objectOf(event)
    if (record?.type === 'message_start') turn.streamed.clear()
    const delta = objectOf(record?.delta)
    if (record?.type !== 'content_block_delta' || delta === undefined) return
    const index = typeof record.index === 'number' ? record.index : '*'
    if (delta.type === 'text_delta') {
      const text = textOf(delta.text)
      if (text === undefined) return
      turn.sawText = true
      turn.streamed.add(`text:${index}`)
      turn.request.emit({ kind: 'text', text })
      return
    }
    if (delta.type === 'thinking_delta') {
      const text = textOf(delta.thinking) ?? textOf(delta.text)
      if (text === undefined) return
      turn.streamed.add(`reasoning:${index}`)
      turn.request.emit({ kind: 'reasoning', text })
    }
  }

  private onAssistant(turn: ActiveTurn, message: unknown): void {
    const record = objectOf(message)
    const content = record?.content
    if (!Array.isArray(content)) return
    for (const [index, block] of content.entries()) {
      const item = objectOf(block)
      if (item === undefined) continue
      if (item.type === 'text') {
        if (turn.streamed.has(`text:${index}`) || turn.streamed.delete('text:*')) continue
        const text = textOf(item.text)
        if (text !== undefined) {
          turn.sawText = true
          turn.request.emit({ kind: 'text', text })
        }
      } else if (item.type === 'thinking' || item.type === 'reasoning') {
        if (turn.streamed.has(`reasoning:${index}`) || turn.streamed.delete('reasoning:*')) continue
        const text = textOf(item.thinking) ?? textOf(item.text)
        if (text !== undefined) turn.request.emit({ kind: 'reasoning', text })
      } else if (item.type === 'tool_use') {
        const callId = textOf(item.id) ?? randomUUID()
        const name = textOf(item.name) ?? 'tool'
        turn.request.emit({ kind: 'tool', callId, title: name, toolKind: 'execute', status: 'completed' })
      }
    }
    turn.streamed.clear()
  }

  private onResult(turn: ActiveTurn, message: Record<string, unknown>): void {
    const id = textOf(message.session_id)
    if (id !== undefined) {
      this.sessionId = id
      this.pendingDelivered?.()
    }
    if (turn.request.signal.aborted) {
      turn.done.resolve({ kind: 'cancelled' })
      return
    }
    const failed = message.is_error === true || (typeof message.subtype === 'string' && message.subtype.startsWith('error'))
    if (!failed) {
      if (!turn.sawText) {
        const text = textOf(message.result)
        if (text !== undefined) turn.request.emit({ kind: 'text', text })
      }
      turn.done.resolve({ kind: 'completed' })
      return
    }
    const detail = textOf(message.result) ?? (Array.isArray(message.errors) ? message.errors.map(item => String(item)).join('; ') : message.subtype)
    const text = typeof detail === 'string' ? detail : 'the turn failed'
    const auth = /sign in|login|unauthorized|not logged/i.test(text)
    turn.done.resolve(auth
      ? { kind: 'failed', code: 'HARNESS_ENGINE_AUTH_REQUIRED', message: `${this.spec.displayName} requires sign-in; sign in with its CLI, then send the message again.` }
      : { kind: 'failed', code: 'HARNESS_ENGINE_TURN_FAILED', message: `${this.spec.displayName} failed the turn: ${text}` })
  }

  private async answerControl(message: Record<string, unknown>): Promise<void> {
    const requestId = textOf(message.request_id) ?? ''
    const request = objectOf(message.request)
    const subtype = request?.subtype
    let response: unknown = {}
    if (subtype === 'can_use_tool') {
      const turn = this.active
      const decision = turn === undefined
        ? 'deny'
        : await turn.request.decide({
          toolName: textOf(request?.tool_name) ?? 'tool',
          title: textOf(request?.tool_name) ?? 'tool',
        })
      const input = objectOf(request?.input) ?? {}
      response = decision === 'allow' && turn !== undefined && turn === this.active && !turn.request.signal.aborted
        ? { behavior: 'allow', updatedInput: input }
        : { behavior: 'deny', message: `${this.spec.displayName} denied this tool.` }
    }
    try {
      writeLine(this.stdin, {
        type: 'control_response',
        response: { subtype: 'success', request_id: requestId, response },
      })
    } catch (error: unknown) {
      this.spec.warn(`${this.spec.displayName} could not answer a control request`, error)
    }
  }

  /** Record that initialize was accepted, or that `system/init` already arrived. */
  private markProtocolReady(): void {
    if (this.protocolSettled) return
    this.protocolSettled = true
    this.protocolReady.resolve()
  }

  /**
   * Mark the user message delivered once the Claude session id is known.
   * The id arrives on `system/init`, which follows the first user message.
   * @param request - the turn whose input should be recorded.
   */
  private noteDelivered(request: HarnessEngineTurnRequest): void {
    const deliver = (): void => {
      if (this.pendingDelivered !== deliver) return
      this.pendingDelivered = undefined
      request.delivered()
    }
    this.pendingDelivered = deliver
    if (this.sessionId !== undefined) deliver()
  }

  private fail(error: unknown): void {
    if (!this.protocolSettled) {
      this.protocolSettled = true
      this.protocolReady.reject(error)
    }
    this.active?.done.resolve({
      kind: 'failed',
      code: 'HARNESS_ENGINE_TURN_FAILED',
      message: `${this.spec.displayName} ${detailOf(error)}`,
    })
  }
}
