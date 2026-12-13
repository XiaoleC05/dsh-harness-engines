/**
 * One Session's Codex conversation: a long-lived `codex app-server --stdio` process.
 * Each model step is one `turn/start` on a thread created with `thread/start` or reopened with `thread/resume`.
 * @module
 */

import { randomUUID } from 'node:crypto'
import { rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Readable, Writable } from 'node:stream'
import { HarnessError } from '@deepseek-ai/dsh-error'
import type { TokenUsage } from '@deepseek-ai/dsh-llm/types'
import type {
  HarnessEngineConversation,
  HarnessEngineImage,
  HarnessEngineMcpServer,
  HarnessEngineOpenRequest,
  HarnessEngineTurnOutcome,
  HarnessEngineTurnRequest,
} from 'dsh-harness'
import { JsonRpcLineTransport, JsonRpcResponseError } from '@deepseek-ai/dsh-sdk-protocol'
import type { SubprocessHandle, SubprocessOutcome, SubprocessSpawnSpec } from '@deepseek-ai/dsh-subprocess'
import { CodexSubagents } from './subagents.ts'

/** Failure raised by the Codex app-server process. */
class CodexEngineError extends HarnessError {
  /**
   * @param message - names the failed stage and the safe next step.
   * @param code - `HARNESS_*` failure code.
   * @param options - standard `cause` chaining.
   */
  constructor(message: string, code: string, options?: ErrorOptions) {
    super(message, code, options)
    this.name = 'CodexEngineError'
  }
}

/** Resolved process and teardown settings of one Codex engine. */
export interface CodexConversationSpec {
  /** Engine display name used in failure messages. */
  readonly displayName: string
  /** Executable started for each conversation. */
  readonly command: string
  /** Arguments of the executable, normally `app-server` and `--stdio`. */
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
  turnId: string | undefined
  readonly streamedItems: Set<string>
  readonly early: Array<{ method: string; params: Record<string, unknown> }>
}

const THREAD_POLICY = {
  approvalPolicy: 'on-request',
  approvalsReviewer: 'user',
  sandbox: 'workspace-write',
} as const

/**
 * `-c` overrides that mount the Host's MCP servers for this process: the engine keeps the Session's
 * own Codex directory, so the servers ride the command line instead of that file. The endpoint URL
 * carries its token, so no header configuration is needed.
 * @param servers - endpoints the Host offers, if any.
 * @returns arguments appended after the configured ones.
 */
function mcpOverrides(servers: readonly HarnessEngineMcpServer[] | undefined): string[] {
  const args: string[] = []
  for (const server of servers ?? []) {
    args.push('-c', `mcp_servers.${server.name}.url=${JSON.stringify(server.url)}`)
  }
  return args
}

function detailOf(error: unknown): string {  const detail: unknown = typeof error === 'object' && error !== null ? Reflect.get(error, 'message') : undefined
  const message = typeof detail === 'string' ? detail : String(error)
  return message.length <= 500 ? message : `${message.slice(0, 499)}…`
}

function count(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

/** The latest model call gives the prompt size. Thread totals include prior prompts. */
function lastUsage(value: unknown): TokenUsage | undefined {
  if (typeof value !== 'object' || value === null || !('last' in value)) return undefined
  const last = value.last
  if (typeof last !== 'object' || last === null) return undefined
  const {
    inputTokens, outputTokens, cachedInputTokens = 0, cacheWriteInputTokens = 0, reasoningOutputTokens,
  } = last as Record<string, unknown>
  if (!count(inputTokens) || !count(outputTokens) || !count(cachedInputTokens) || !count(cacheWriteInputTokens)
    || cachedInputTokens + cacheWriteInputTokens > inputTokens || !count(inputTokens + outputTokens)) return undefined
  // Codex includes cache hits in inputTokens and reasoning in outputTokens.
  // Harness expects separate buckets for cache reads and writes.
  return {
    inputTokens: inputTokens - cachedInputTokens - cacheWriteInputTokens,
    outputTokens,
    cacheReadTokens: cachedInputTokens,
    cacheWriteTokens: cacheWriteInputTokens,
    totalTokens: inputTokens + outputTokens,
    ...count(reasoningOutputTokens) && reasoningOutputTokens <= outputTokens ? { reasoningTokens: reasoningOutputTokens } : {},
  }
}

/** File extension of one image media type. */
function imageExtension(mediaType: string): string {
  switch (mediaType) {
    case 'image/png': return '.png'
    case 'image/jpeg': return '.jpg'
    case 'image/webp': return '.webp'
    case 'image/gif': return '.gif'
    default: return '.img'
  }
}

function objectOf(value: unknown, label: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new CodexEngineError(`Codex app-server returned invalid ${label}`, 'HARNESS_ENGINE_START_FAILED')
  }
  return value as Record<string, unknown>
}

function textOf(value: unknown, label: string): string {
  if (typeof value !== 'string' || value.length === 0) {
    throw new CodexEngineError(`Codex app-server returned invalid ${label}`, 'HARNESS_ENGINE_START_FAILED')
  }
  return value
}

function authFailure(spec: CodexConversationSpec, error: unknown): CodexEngineError | undefined {
  const detail = detailOf(error)
  if (!/unauthorized|sign in|login|auth/i.test(detail)) return undefined
  return new CodexEngineError(
    `${spec.displayName} requires sign-in; sign in with its CLI, then send the message again.`,
    'HARNESS_ENGINE_AUTH_REQUIRED',
    { cause: error },
  )
}

/**
 * Open a Codex app-server conversation. A failure releases the process before rejecting.
 * @param spec - engine process settings.
 * @param request - Session, model, directory, environment, recorded thread, and cancellation.
 * @returns the live conversation.
 */
export async function openCodexConversation(
  spec: CodexConversationSpec,
  request: HarnessEngineOpenRequest,
): Promise<HarnessEngineConversation> {
  request.signal.throwIfAborted()
  let child: SubprocessHandle
  try {
    child = spec.spawn({
      argv: [spec.command, ...spec.args, ...mcpOverrides(request.mcpServers)],
      cwd: request.cwd,
      stdio: { stdin: 'pipe', stdout: 'pipe', stderr: 'inherit' },
      graceMs: spec.disposeGraceMs,
      env: request.env,
    })
  } catch (error: unknown) {
    throw new CodexEngineError(`${spec.displayName} could not start: ${detailOf(error)}`, 'HARNESS_ENGINE_START_FAILED', { cause: error })
  }
  if (child.stdin === undefined || child.stdout === undefined) {
    throw new CodexEngineError(`${spec.displayName} started without protocol streams`, 'HARNESS_ENGINE_START_FAILED')
  }
  const session = new CodexSession(spec, child, child.stdin, child.stdout)
  try {
    const externalSessionId = await session.opened(request)
    return {
      externalSessionId,
      get childCount() { return session.commands.size },
      get subagents() { return session.subagents.snapshot() },
      get contextUsed() { return session.contextUsed },
      get contextWindow() { return session.contextWindow },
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

/** JSON-RPC session for one Codex app-server process. */
class CodexSession {
  readonly closed: Promise<void>
  contextUsed: number | undefined
  contextWindow: number | undefined
  /** Only keep command ids. Completion may arrive while another turn is active. */
  readonly commands = new Map<string, string>()
  readonly subagents = new CodexSubagents()
  private readonly transport: JsonRpcLineTransport
  private threadId: string | undefined
  private active: ActiveTurn | undefined
  private outcome: SubprocessOutcome | undefined
  private disposal: Promise<void> | undefined

  constructor(
    private readonly spec: CodexConversationSpec,
    private readonly child: SubprocessHandle,
    stdin: Writable,
    stdout: Readable,
  ) {
    this.transport = new JsonRpcLineTransport(stdout, stdin)
    this.transport.onRequest((method, params) => this.onRequest(method, params))
    this.transport.onNotification((method, params) => {
      try {
        this.onNotification(method, params)
      } catch (error: unknown) {
        this.active?.done.resolve({
          kind: 'failed',
          code: 'HARNESS_ENGINE_TURN_FAILED',
          message: `${this.spec.displayName} failed the turn: ${detailOf(error)}`,
        })
      }
    })
    this.transport.start()
    const exited = child.done.then(
      (value) => { this.outcome = value },
      (error: unknown) => { this.spec.warn(`${spec.displayName} process failed`, error) },
    )
    this.closed = exited.then(() => {
      this.transport.close()
      const turn = this.active
      if (turn !== undefined) turn.done.resolve(this.closedOutcome(turn.request))
    })
    stdin.on('error', (error: Error) => { this.spec.warn(`${spec.displayName} stdin failed`, error) })
  }

  /**
   * Handshake, then start or resume the thread.
   * @param request - opening request.
   * @returns the Codex thread id.
   */
  async opened(request: HarnessEngineOpenRequest): Promise<string> {
    const bound = AbortSignal.any([request.signal, AbortSignal.timeout(this.spec.startTimeoutMs)])
    try {
      await this.transport.request('initialize', {
        clientInfo: { name: 'deepseek-harness', title: 'DeepSeek Harness', version: '0.2.3' },
        capabilities: { experimentalApi: false },
      }, bound)
      this.transport.notify('initialized', {})
      const params = {
        cwd: request.cwd,
        model: request.model,
        // Codex keeps its own base instructions and adds this text before AGENTS.md.
        ...request.instructions === undefined ? {} : { developerInstructions: request.instructions },
        ...THREAD_POLICY,
      }
      const response = request.resume === undefined
        ? await this.transport.request('thread/start', { ...params, ephemeral: false }, bound)
        : await this.transport.request('thread/resume', {
          threadId: request.resume.externalSessionId,
          excludeTurns: true,
          ...params,
        }, bound)
      const thread = objectOf(objectOf(response, 'thread response').thread, 'thread')
      this.threadId = textOf(thread.id, 'thread id')
      return this.threadId
    } catch (error: unknown) {
      request.signal.throwIfAborted()
      const auth = authFailure(this.spec, error)
      if (auth !== undefined) throw auth
      if (request.resume !== undefined) {
        throw new CodexEngineError(
          `${this.spec.displayName} could not resume this session's conversation: ${detailOf(error)}. Start a new session.`,
          'HARNESS_ENGINE_SESSION_LOST',
          { cause: error },
        )
      }
      throw new CodexEngineError(`${this.spec.displayName} did not become ready: ${detailOf(error)}`, 'HARNESS_ENGINE_START_FAILED', { cause: error })
    }
  }

  /**
   * Run one turn on the open thread.
   * @param request - input, cancellation, and reporting callbacks.
   * @returns the turn's terminal outcome.
   */
  async turn(request: HarnessEngineTurnRequest): Promise<HarnessEngineTurnOutcome> {
    const threadId = this.threadId
    if (this.disposal !== undefined || threadId === undefined) {
      return { kind: 'failed', code: 'HARNESS_ENGINE_TURN_FAILED', message: `${this.spec.displayName} is not running.` }
    }
    // An already cancelled step never reaches the engine, so its input stays undelivered for the next turn.
    if (request.signal.aborted) return { kind: 'cancelled' }
    const done = Promise.withResolvers<HarnessEngineTurnOutcome>()
    const active: ActiveTurn = { request, done, turnId: undefined, streamedItems: new Set(), early: [] }
    let timer: ReturnType<typeof setTimeout> | undefined
    const timedOut = Promise.withResolvers<void>()
    const interrupt = (): void => {
      if (active.turnId === undefined) return
      void this.transport.request('turn/interrupt', { threadId, turnId: active.turnId }).catch((error: unknown) => {
        this.spec.warn(`${this.spec.displayName} interrupt failed`, error)
      })
    }
    const onAbort = (): void => {
      timer = setTimeout(() => timedOut.resolve(), this.spec.cancelGraceMs)
      interrupt()
    }
    const input: unknown[] = []
    const staged: string[] = []
    try {
      for (const part of request.content ?? [...request.text, ...request.images]) {
        request.signal.throwIfAborted()
        if (typeof part === 'string') {
          input.push({ type: 'text', text: part, text_elements: [] })
          continue
        }
        const image = part
        const path = image.path ?? await this.stage(image)
        if (path === undefined) {
          this.spec.warn(`${this.spec.displayName} could not stage ${image.name ?? 'an image'} for the turn`, new Error('no readable path'))
          input.push({ type: 'text', text: `[image omitted because this engine could not read it: ${image.name ?? `${image.width}x${image.height} ${image.mediaType}`}]` })
          continue
        }
        if (image.path === undefined) staged.push(path)
        input.push({ type: 'localImage', path })
      }
      request.signal.throwIfAborted()
      this.active = active
      request.signal.addEventListener('abort', onAbort, { once: true })
      // Keep the start response until the grace period ends. Interrupt needs the assigned turn id.
      const start = this.transport.request('turn/start', {
        threadId,
        input,
        ...request.reasoningEffort === undefined ? {} : { effort: request.reasoningEffort },
      })
      const response = await Promise.race([start, timedOut.promise])
      if (response === undefined && request.signal.aborted) {
        await this.close()
        return { kind: 'cancelled' }
      }
      const turn = objectOf(objectOf(response, 'turn/start response').turn, 'turn')
      active.turnId = textOf(turn.id, 'turn id')
      // The thread accepted the input only now; a rejected start leaves it undelivered for the next turn.
      request.delivered()
      if (request.signal.aborted) interrupt()
      for (const { method, params } of active.early) this.onNotification(method, params)
      active.early.length = 0
      const outcome = await Promise.race([done.promise, timedOut.promise])
      if (outcome !== undefined) return outcome
      await this.close()
      return { kind: 'cancelled' }
    } catch (error: unknown) {
      if (request.signal.aborted) return { kind: 'cancelled' }
      const auth = authFailure(this.spec, error)
      if (auth !== undefined) {
        return { kind: 'failed', code: auth.code, message: auth.message }
      }
      return { kind: 'failed', code: 'HARNESS_ENGINE_TURN_FAILED', message: `${this.spec.displayName} failed the turn: ${detailOf(error)}` }
    } finally {
      if (request.signal.aborted) this.clearTurnCommands(active)
      this.active = undefined
      if (timer !== undefined) clearTimeout(timer)
      request.signal.removeEventListener('abort', onAbort)
      for (const path of staged) {
        await rm(path, { force: true }).catch((error: unknown) => {
          this.spec.warn(`${this.spec.displayName} could not remove a staged image`, error)
        })
      }
    }
  }

  /**
   * Write one image the attachment store addresses by bytes to a readable path for the turn.
   * @param image - image whose bytes are written.
   * @returns the path, or undefined when the write failed.
   */
  private async stage(image: HarnessEngineImage): Promise<string | undefined> {
    const path = join(tmpdir(), `dsh-harness-codex-${randomUUID()}${imageExtension(image.mediaType)}`)
    try {
      await writeFile(path, image.data, { mode: 0o600, flag: 'wx' })
      return path
    } catch (error: unknown) {
      this.spec.warn(`${this.spec.displayName} could not write a staged image`, error)
      return undefined
    }
  }

  /**
   * Stop the process. Idempotent.
   * @returns after the process range is released.
   */
  close(): Promise<void> {
    return this.disposal ??= (async () => {
      this.transport.close()
      this.child.stdin?.end()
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

  private async onRequest(method: string, params: Record<string, unknown>): Promise<unknown> {
    if (method === 'item/commandExecution/requestApproval' || method === 'item/fileChange/requestApproval') {
      const turn = this.active
      const command = typeof params.command === 'string' ? params.command : method
      if (turn === undefined || turn.request.signal.aborted || params.threadId !== this.threadId
        || (turn.turnId !== undefined && params.turnId !== turn.turnId)) return { decision: 'decline' }
      const decision = await turn.request.decide({ toolName: method, title: command })
      return { decision: decision === 'allow' && turn === this.active && !turn.request.signal.aborted ? 'accept' : 'decline' }
    }
    if (method === 'item/permissions/requestApproval') return { permissions: {}, scope: 'turn' }
    if (method === 'item/tool/requestUserInput') return { answers: {} }
    if (method === 'mcpServer/elicitation/request') return { action: 'decline', content: null, _meta: null }
    throw new JsonRpcResponseError(-32601, `${this.spec.displayName} does not handle ${method}`)
  }

  private clearTurnCommands(turn: ActiveTurn): void {
    for (const [id, owner] of this.commands) {
      if (owner === turn.turnId) this.commands.delete(id)
    }
  }

  private onNotification(method: string, params: Record<string, unknown>): void {
    const turn = this.active
    if (this.threadId === undefined) return
    if (params.threadId !== this.threadId) {
      // Only metadata events for children belong here. Never route their text, tools or usage to the parent.
      if (method === 'thread/started' || method === 'thread/status/changed' || method === 'thread/closed'
        || method === 'turn/started' || method === 'turn/completed') {
        if (turn && turn.turnId === undefined) turn.early.push({ method, params })
        else this.subagents.thread(this.threadId, method, params)
      }
      return
    }
    if (method === 'item/completed' && typeof params.item === 'object' && params.item !== null
      && Reflect.get(params.item, 'type') === 'commandExecution') {
      const id: unknown = Reflect.get(params.item, 'id')
      if (typeof id === 'string' && (params.turnId === undefined || this.commands.get(id) === params.turnId)) this.commands.delete(id)
    }
    if (turn === undefined) {
      // Children can finish after the parent's turn has settled.
      if (method === 'item/completed') this.subagents.item(this.threadId, params.item, true)
      return
    }
    if (turn.turnId === undefined) {
      // A single transport read may contain notifications and the turn/start reply in any order.
      if (method === 'item/agentMessage/delta' || method === 'item/started' || method === 'item/completed'
        || method === 'turn/completed' || method === 'thread/tokenUsage/updated') {
        turn.early.push({ method, params })
      }
      return
    }
    if (params.turnId !== undefined && params.turnId !== turn.turnId) return
    if (method === 'item/started' || method === 'item/completed') this.subagents.item(this.threadId, params.item)
    if (method === 'thread/tokenUsage/updated') {
      if (params.turnId !== turn.turnId) return
      const sample = params.tokenUsage
      if (typeof sample === 'object' && sample !== null && 'modelContextWindow' in sample
        && count(sample.modelContextWindow) && sample.modelContextWindow > 0) this.contextWindow = sample.modelContextWindow
      const usage = lastUsage(sample)
      if (usage !== undefined) {
        this.contextUsed = usage.totalTokens
        turn.request.emit({ kind: 'usage', usage })
      }
      return
    }
    if (method === 'item/started') {
      const item = params.item
      if (typeof item === 'object' && item !== null && Reflect.get(item, 'type') === 'commandExecution') {
        const id: unknown = Reflect.get(item, 'id')
        if (typeof id === 'string' && id !== '') this.commands.set(id, turn.turnId)
      }
      return
    }
    if (method === 'item/agentMessage/delta') {
      const text = typeof params.delta === 'string' ? params.delta : undefined
      if (text !== undefined && text.length > 0) {
        turn.streamedItems.add(typeof params.itemId === 'string' ? params.itemId : '')
        turn.request.emit({ kind: 'text', text })
      }
      return
    }
    if (method === 'item/completed') {
      const item = objectOf(params.item, 'item')
      this.onItem(turn, item)
      return
    }
    if (method !== 'turn/completed') return
    const completed = objectOf(params.turn, 'turn')
    if (completed.id !== undefined && completed.id !== turn.turnId) return
    const status = completed.status
    if (status !== 'completed') this.clearTurnCommands(turn)
    if (turn.request.signal.aborted || status === 'interrupted') {
      turn.done.resolve({ kind: 'cancelled' })
      return
    }
    if (status === 'completed') {
      turn.done.resolve({ kind: 'completed' })
      return
    }
    const detail = detailOf(completed.error ?? status)
    if (/context window/i.test(detail)) {
      turn.done.resolve({ kind: 'max-tokens' })
      return
    }
    turn.done.resolve({
      kind: 'failed',
      code: 'HARNESS_ENGINE_TURN_FAILED',
      message: `${this.spec.displayName} failed the turn: ${detail}`,
    })
  }

  private onItem(turn: ActiveTurn, item: Record<string, unknown>): void {
    if (item.type === 'agentMessage') {
      const id = typeof item.id === 'string' ? item.id : ''
      if (turn.streamedItems.delete(id) || turn.streamedItems.delete('') || item.phase === 'commentary') return
      if (typeof item.text === 'string' && item.text.length > 0) {
        turn.request.emit({ kind: 'text', text: item.text })
      }
      return
    }
    if (item.type !== 'commandExecution' && item.type !== 'fileChange') return
    const callId = typeof item.id === 'string' ? item.id : randomUUID()
    const title = typeof item.command === 'string'
      ? item.command
      : item.type === 'fileChange' ? 'file change' : 'command'
    const status = item.status === 'failed' || item.status === 'declined' ? 'failed' : 'completed'
    turn.request.emit({ kind: 'tool', callId, title, toolKind: item.type === 'fileChange' ? 'edit' : 'execute', status })
  }
}
