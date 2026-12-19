/**
 * One Session's Claude Code conversation: a long-lived `claude -p` process speaking stream-json,
 * and one user message per engine turn. Claude Code 2.1 has no `acp` command; this is the CLI's
 * stream-json control protocol (`--permission-prompt-tool stdio`).
 * @module
 */

import { randomUUID } from 'node:crypto'
import { readFile, rm, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { StringDecoder } from 'node:string_decoder'
import type { Readable, Writable } from 'node:stream'
import { HarnessError } from '@deepseek-ai/dsh-error'
import type { TokenUsage } from '@deepseek-ai/dsh-llm/types'
import type {
  HarnessEngineCapabilities,
  HarnessEngineConversation,
  HarnessEngineMcpServer,
  HarnessEngineOpenRequest,
  HarnessEngineTurnOutcome,
  HarnessEngineTurnRequest,
  HarnessSubagent as Subagent,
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
  /** Resolved Claude Code settings file; its directory holds `.claude.json`. */
  readonly settingsFile?: string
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

/** Capability selection supplied by a harness core that supports engine isolation. */
export type ClaudeCapabilities = HarnessEngineCapabilities

interface ClaudeStepMeter {
  startedAt?: number
  firstTokenAt?: number
  usage?: TokenUsage
  messageId?: string
}

interface ActiveTurn {
  readonly request: HarnessEngineTurnRequest
  readonly done: PromiseWithResolvers<HarnessEngineTurnOutcome>
  streamUsage?: Record<string, unknown> | undefined
  usage?: TokenUsage
  /** One internal Claude model request currently being observed. */
  meter: ClaudeStepMeter | undefined
  /** Last request closed by message_stop; ignores trailing snapshots of the same message. */
  closedMeterId: string | undefined
  readonly tools: Map<string, { title: string; toolKind: string }>
  sawText: boolean
  /** Streamed content blocks still awaiting their matching assistant snapshot, by kind. */
  readonly streamed: Map<string, number>
  readonly streamBlocks: Set<string>
}

/**
 * Build the process argv. Model, effort, and resume are appended so a profile can replace `args`
 * without restating them.
 * @param spec - engine process settings.
 * @param model - the Session's model id.
 * @param effort - the Session's effort, when chosen.
 * @param resume - recorded Claude session id, when reopening.
 * @param systemPromptFile - file holding the Session's rendered prompt, appended to Claude's own.
 * @param mcpConfigFile - file holding the MCP servers of this conversation, when the Host offers any.
 * @param isolated - disable native slash commands/skills and non-CLI MCP sources for capability-aware sessions.
 * @returns the executable followed by its arguments.
 */
export function claudeArgv(
  spec: ClaudeConversationSpec,
  model: string,
  effort: string | undefined,
  resume: string | undefined,
  systemPromptFile?: string,
  mcpConfigFile?: string,
  isolated = false,
): string[] {
  const args = [...spec.args, '--model', model]
  if (effort !== undefined) args.push('--effort', effort)
  if (resume !== undefined) args.push('--resume', resume)
  // A file keeps a long prompt off the command line, which Windows caps at about 32k characters.
  if (systemPromptFile !== undefined) args.push('--append-system-prompt-file', systemPromptFile)
  // The profile's own MCP servers stay, because the config is not declared strict.
  if (mcpConfigFile !== undefined) args.push('--mcp-config', mcpConfigFile)
  if (isolated) args.push('--disable-slash-commands', '--strict-mcp-config')
  return [spec.command, ...args]
}

/**
 * Write a temporary file holding conversation settings that must not sit on the command line.
 * @param contents - file contents.
 * @param suffix - file extension that names the format.
 * @returns the absolute file path.
 */
async function writeTemporary(contents: string, suffix: string): Promise<string> {
  const file = join(tmpdir(), `dsh-harness-${process.pid}-${randomUUID()}${suffix}`)
  await writeFile(file, contents, { encoding: 'utf8', flag: 'wx', mode: 0o600 })
  return file
}

function bridgeEntry(server: HarnessEngineMcpServer): Record<string, unknown> {
  return {
    type: 'http',
    url: server.url,
    ...server.headers === undefined ? {} : { headers: server.headers },
  }
}

/**
 * The Claude Code MCP configuration of this conversation.
 * @param servers - endpoints the Host offers, if any.
 * @returns file contents, or undefined when a conversation mounts none.
 */
function mcpConfig(servers: readonly HarnessEngineMcpServer[] | undefined): string | undefined {
  if (servers === undefined || servers.length === 0) return undefined
  return JSON.stringify({
    mcpServers: Object.fromEntries(servers.map(server => [server.name, bridgeEntry(server)])),
  })
}

/**
 * Resolve the Claude config directory from the engine's settings file, then the process environment.
 * @param settingsFile - resolved Claude settings file, when configured.
 * @param env - child environment overrides.
 * @returns the directory holding Claude's `.claude.json`.
 */
export function resolveClaudeConfigDir(
  settingsFile: string | undefined,
  env: Readonly<Record<string, string | undefined>> = process.env,
): string {
  if (settingsFile !== undefined) return dirname(settingsFile)
  return env.CLAUDE_CONFIG_DIR ?? join(homedir(), '.claude')
}

/**
 * Read native Claude MCP definitions. Missing, malformed, or unreadable files yield no entries.
 * @param configDir - directory holding `.claude.json`.
 * @returns the raw `mcpServers` object entries.
 */
export async function readClaudeMcpServers(configDir: string): Promise<Record<string, unknown>> {
  try {
    const parsed: unknown = JSON.parse(await readFile(join(configDir, '.claude.json'), 'utf8'))
    const servers = objectOf(objectOf(parsed)?.mcpServers)
    if (servers === undefined) return {}
    return Object.fromEntries(Object.entries(servers).flatMap(([name, value]) => {
      const entry = objectOf(value)
      return entry === undefined ? [] : [[name, entry] as const]
    }))
  } catch {
    return {}
  }
}

/**
 * Build the private `--mcp-config` contents for an isolated conversation. Native definitions pass
 * through unchanged; the DSH bridge wins a name collision.
 * @param servers - DSH bridge endpoints offered by the Host.
 * @param capabilities - selected native MCP servers; an omitted flag keeps the entry.
 * @param configDir - Claude config directory containing `.claude.json`.
 * @returns the JSON file contents, or undefined when no server is selected.
 */
export async function claudeIsolatedMcpConfig(
  servers: readonly HarnessEngineMcpServer[] | undefined,
  capabilities: ClaudeCapabilities,
  configDir: string,
): Promise<string | undefined> {
  const merged = new Map<string, unknown>()
  for (const [name, entry] of Object.entries(await readClaudeMcpServers(configDir))) {
    if (capabilities.nativeMcp?.[name] !== false) merged.set(name, entry)
  }
  for (const server of servers ?? []) merged.set(server.name, bridgeEntry(server))
  if (merged.size === 0) return undefined
  return JSON.stringify({ mcpServers: Object.fromEntries(merged) })
}

function capabilitiesOf(request: HarnessEngineOpenRequest): ClaudeCapabilities | undefined {
  return request.capabilities
}

/**
 * Write the Session's rendered prompt to a private file for `--append-system-prompt-file`.
 * @param instructions - rendered prompt, or undefined when the host assembled none.
 * @returns the absolute file path, or undefined.
 */
async function writeInstructions(instructions: string | undefined): Promise<string | undefined> {
  if (instructions === undefined) return undefined
  return writeTemporary(instructions, '.md')
}

/**
 * Remove a temporary file; a file already gone needs no report.
 * @param file - path written by {@link writeTemporary}.
 */
async function removeFile(file: string | undefined): Promise<void> {
  if (file === undefined) return
  await rm(file, { force: true }).catch(() => undefined)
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

function tokenCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

interface AgentTask {
  call: string | undefined
  name: string | undefined
  background: boolean
  status: Subagent['status']
}

const RECENT_LIMIT = 8

function agentName(value: unknown): string | undefined {
  const name = textOf(value)?.trim()
  return name && /^[\p{L}\p{N}_.: -]{1,64}$/u.test(name) ? name : undefined
}

function finished(status: Subagent['status']): boolean {
  return status === 'completed' || status === 'failed' || status === 'stopped'
}

/** Claude reports a tool use before assigning a task id. Only the id, display
 * name and status leave this tracker, never the tool input or task summary. */
class ClaudeSubagents {
  private readonly tasks = new Map<string, AgentTask>()

  snapshot(): Subagent[] {
    const active: Subagent[] = []
    const recent: Subagent[] = []
    for (const [id, { name, status }] of this.tasks) {
      const entries = finished(status) ? recent : active
      entries.push({ id, ...name && { name }, status })
    }
    return [...active, ...recent]
  }

  private finish(id: string, task: AgentTask, status: 'completed' | 'failed' | 'stopped'): void {
    task.status = status
    this.tasks.delete(id)
    this.tasks.set(id, task)
    if (this.tasks.size > RECENT_LIMIT) {
      const recent = [...this.tasks].filter(([, value]) => finished(value.status))
      if (recent.length > RECENT_LIMIT) this.tasks.delete(recent[0]![0])
    }
  }

  endTurn(): void {
    for (const [id, task] of this.tasks) {
      if (finished(task.status)) continue
      const unconfirmed = task.status === 'starting' && id === task.call
      if (!task.background || unconfirmed) this.finish(id, task, 'stopped')
    }
  }

  private byCall(call: string): [string, AgentTask] | undefined {
    for (const entry of this.tasks) if (entry[1].call === call) return entry
    return undefined
  }

  start(call: string, input: Record<string, unknown> | undefined): void {
    const name = agentName(input?.name) ?? agentName(input?.subagent_type)
    const existing = this.byCall(call)
    if (existing) {
      if (name) existing[1].name = name
      return
    }
    this.tasks.set(call, { call, name, background: input?.run_in_background === true, status: 'starting' })
  }

  result(call: string, failed: boolean, result: Record<string, unknown> | undefined): void {
    const entry = this.byCall(call)
    if (!entry || finished(entry[1].status)) return
    const [id, task] = entry
    if (failed) this.finish(id, task, 'failed')
    else if (result?.status === 'async_launched') {
      task.background = true
      task.status = 'running'
      const agentId = textOf(result.agentId)
      if (id === call && agentId) {
        this.tasks.delete(id)
        this.tasks.set(agentId, task)
      }
    } else if (result?.status === 'completed' || !task.background) {
      this.finish(id, task, 'completed')
    } else if (task.status === 'starting') {
      task.status = 'running'
    }
  }

  system(id: string, message: Record<string, unknown>): void {
    const call = textOf(message.tool_use_id)
    const prior = call === undefined ? undefined : this.byCall(call)
    const task = this.tasks.get(id) ?? prior?.[1]
    if (message.ambient === true || message.skip_transcript === true) {
      if (prior) this.tasks.delete(prior[0])
      this.tasks.delete(id)
      return
    }
    if (message.subtype === 'task_started' || message.subtype === 'task_progress') {
      const name = agentName(message.subagent_type)
      if (message.task_type !== 'local_agent' && (message.task_type !== undefined || (!task && !name))) return
      if (message.subtype === 'task_progress' && (!task || finished(task.status))) return
      if (prior && prior[0] !== id) this.tasks.delete(prior[0])
      this.tasks.set(id, {
        call: call ?? task?.call,
        name: task?.name ?? name,
        background: typeof message.is_backgrounded === 'boolean' ? message.is_backgrounded : task?.background ?? true,
        status: 'running',
      })
      return
    }
    if (!task || finished(task.status)) return
    const patch = message.subtype === 'task_updated' ? objectOf(message.patch) : undefined
    if (typeof patch?.is_backgrounded === 'boolean') task.background = patch.is_backgrounded
    const status = message.subtype === 'task_notification' ? message.status : patch?.status
    if (prior && prior[0] !== id) {
      this.tasks.delete(prior[0])
      this.tasks.set(id, task)
    }
    if (status === 'completed' || status === 'failed' || status === 'stopped') this.finish(id, task, status)
    else if (status === 'killed') this.finish(id, task, 'stopped')
    else if (status === 'pending') task.status = 'starting'
    else if (status === 'paused') task.status = 'waiting'
    else if (status === 'running') task.status = 'running'
  }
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
  const capabilities = capabilitiesOf(request)
  let brief: string | undefined
  let mcpFile: string | undefined
  try {
    brief = await writeInstructions(request.instructions)
    const config = capabilities === undefined
      ? mcpConfig(request.mcpServers)
      : await claudeIsolatedMcpConfig(
          request.mcpServers,
          capabilities,
          resolveClaudeConfigDir(spec.settingsFile, { ...process.env, ...request.env }),
        )
    mcpFile = config === undefined ? undefined : await writeTemporary(config, '.json')
  } catch (error: unknown) {
    await removeFile(brief)
    throw new ClaudeEngineError(`${spec.displayName} could not prepare its conversation settings: ${detailOf(error)}`, 'HARNESS_ENGINE_START_FAILED', { cause: error })
  }
  let child: SubprocessHandle
  try {
    child = spec.spawn({
      argv: claudeArgv(spec, request.model, request.reasoningEffort, request.resume?.externalSessionId, brief, mcpFile, capabilities !== undefined),
      cwd: request.cwd,
      stdio: { stdin: 'pipe', stdout: 'pipe', stderr: 'inherit' },
      graceMs: spec.disposeGraceMs,
      env: request.env,
    })
  } catch (error: unknown) {
    await removeFile(brief)
    await removeFile(mcpFile)
    throw new ClaudeEngineError(`${spec.displayName} could not start: ${detailOf(error)}`, 'HARNESS_ENGINE_START_FAILED', { cause: error })
  }
  if (child.stdin === undefined || child.stdout === undefined) {
    throw new ClaudeEngineError(`${spec.displayName} started without protocol streams`, 'HARNESS_ENGINE_START_FAILED')
  }
  const stdin = child.stdin
  const session = new ClaudeSession(spec, child, stdin, child.stdout)
  try {
    await session.opened(request)
    const conversation: HarnessEngineConversation = {
      get externalSessionId() { return session.externalSessionId },
      get childCount() { return session.childCount },
      get subagents() { return session.subagents.snapshot() },
      get contextUsed() { return session.contextUsed },
      get contextWindow() { return session.contextWindow },
      get plan() { return session.plan },
      steer: text => session.steer(text),
      closed: session.closed,
      close: async () => {
        try {
          await session.close()
        } finally {
          await removeFile(brief)
          await removeFile(mcpFile)
        }
      },
      turn: turn => session.turn(turn),
    }
    return Object.defineProperty(conversation, 'compact', { get: () => session.supportsCompact ? () => session.compact() : undefined })
  } catch (error: unknown) {
    try {
      await session.close()
    } catch (closeError: unknown) {
      spec.warn(`${spec.displayName} startup cleanup failed`, closeError)
    }
    await removeFile(brief)
    await removeFile(mcpFile)
    throw error
  }
}

/** Stdio session for one Claude Code process. */
class ClaudeSession {
  readonly closed: Promise<void>
  readonly subagents = new ClaudeSubagents()
  contextUsed: number | undefined
  contextWindow: number | undefined
  supportsCompact = false
  plan: string[] | undefined
  private model: string | undefined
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
  private readonly shellCalls = new Set<string>()
  private readonly backgroundShells = new Map<string, string | undefined>()

  get childCount(): number {
    return this.shellCalls.size + this.backgroundShells.size
  }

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
    this.model = request.model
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

  async steer(text: string): Promise<void> {
    const current = this.active
    if (!current || current.request.signal.aborted || this.disposal || !text.trim() || !this.sessionId) throw new Error('没有可追加指令的回合')
    writeLine(this.stdin, {
      type: 'user', session_id: this.sessionId, parent_tool_use_id: null,
      message: { role: 'user', content: [{ type: 'text', text }] },
    })
  }

  async compact(): Promise<void> {
    if (this.active || !this.supportsCompact || this.disposal) throw new Error('当前无法压缩会话')
    const outcome = await this.turn({
      signal: AbortSignal.timeout(this.spec.startTimeoutMs),
      text: ['/compact'], images: [], emit: () => {}, delivered: () => {}, decide: async () => 'deny',
    })
    if (outcome.kind !== 'completed') throw new Error(outcome.kind === 'failed' ? outcome.message : '会话压缩已中止')
  }

  /**
   * Run one turn on the open process.
   * @param request - input, cancellation, and reporting callbacks.
   * @returns the turn's terminal outcome.
   */
  async turn(request: HarnessEngineTurnRequest): Promise<HarnessEngineTurnOutcome> {
    if (this.active) return { kind: 'failed', code: 'HARNESS_ENGINE_TURN_FAILED', message: '会话正在处理其他请求，请稍后再试' }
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
      this.active = { request, done, meter: undefined, closedMeterId: undefined, sawText: false, streamed: new Map(), streamBlocks: new Set(), tools: new Map() }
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
      if (this.active !== undefined) this.endRequest(this.active)
      this.active = undefined
      this.subagents.endTurn()
      this.shellCalls.clear()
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

  /** Close the previous internal request and begin one announced by `message_start`. */
  private beginStreamRequest(turn: ActiveTurn, message: Record<string, unknown> | undefined): void {
    this.endRequest(turn)
    turn.closedMeterId = undefined
    if (message?.model === '<synthetic>') return
    const id = textOf(message?.id)
    turn.meter = { startedAt: Date.now(), ...id === undefined ? {} : { messageId: id } }
  }

  /** Attach a completed assistant snapshot to its request; id-less snapshots reuse the active request. */
  private prepareAssistantRequest(turn: ActiveTurn, message: Record<string, unknown> | undefined): void {
    if (message?.model === '<synthetic>') {
      this.endRequest(turn)
      return
    }
    const id = textOf(message?.id)
    const meter = turn.meter
    if (meter === undefined) {
      if (id === undefined ? turn.closedMeterId === '' : id === turn.closedMeterId) return
      turn.meter = { startedAt: Date.now(), ...id === undefined ? {} : { messageId: id } }
      return
    }
    if (id !== undefined && meter.messageId !== undefined && id !== meter.messageId) {
      this.endRequest(turn)
      turn.meter = { startedAt: Date.now(), messageId: id }
      return
    }
    if (id !== undefined && meter.messageId === undefined) meter.messageId = id
  }

  private markFirstToken(turn: ActiveTurn): void {
    const meter = turn.meter ?? (turn.meter = {})
    if (meter.firstTokenAt === undefined) meter.firstTokenAt = Date.now()
  }

  /** Emit one completed internal request. A no-op outside an observed request. */
  private endRequest(turn: ActiveTurn, completedAt = Date.now()): void {
    const meter = turn.meter
    if (meter === undefined) return
    turn.meter = undefined
    turn.closedMeterId = meter.messageId ?? ''
    // An acknowledged message_start that produced neither a token nor usage is not a completed request.
    if (meter.firstTokenAt === undefined && meter.usage === undefined) return
    turn.request.emit({
      kind: 'step', completedAt,
      ...meter.startedAt === undefined ? {} : { startedAt: meter.startedAt },
      ...meter.firstTokenAt === undefined ? {} : { firstTokenAt: meter.firstTokenAt },
      ...meter.usage === undefined ? {} : { usage: meter.usage },
    })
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
    if (type === 'system' && typeof message.task_id === 'string') {
      this.subagents.system(message.task_id, message)
      if (message.subtype === 'task_started' && message.task_type === 'local_bash') {
        const call = textOf(message.tool_use_id)
        if (call !== undefined) this.shellCalls.delete(call)
        this.backgroundShells.set(message.task_id, call)
      }
      if (message.subtype === 'task_notification') this.backgroundShells.delete(message.task_id)
      return
    }
    if (type === 'system' && message.subtype === 'init') {
      if (Array.isArray(message.slash_commands)) this.supportsCompact = message.slash_commands.includes('compact')
      this.model = textOf(message.model) ?? this.model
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
      if (message.parent_tool_use_id == null) {
        const event = objectOf(message.event)
        if (event?.type === 'message_start') {
          const start = objectOf(event.message)
          this.beginStreamRequest(turn, start)
          turn.streamUsage = start?.model === '<synthetic>' ? undefined : objectOf(start?.usage)
          this.sampleUsage(turn, turn.streamUsage, textOf(start?.model))
        } else if (event?.type === 'message_delta' && turn.streamUsage) {
          // The delta reports cumulative output for this one message.
          this.sampleUsage(turn, { ...turn.streamUsage, ...objectOf(event.usage) })
        } else if (event?.type === 'message_stop') {
          this.endRequest(turn)
        } else if (event?.type === 'content_block_start') {
          if (objectOf(event.content_block)?.type === 'tool_use') this.markFirstToken(turn)
        } else if (event?.type === 'content_block_delta') {
          const delta = objectOf(event.delta)
          if (delta?.type === 'input_json_delta' && textOf(delta.partial_json) !== undefined) this.markFirstToken(turn)
        }
      }
      if (message.parent_tool_use_id == null) this.onStream(turn, message.event)
      return
    }
    if (type === 'assistant') {
      if (message.parent_tool_use_id == null) {
        const assistant = objectOf(message.message)
        if (assistant?.model !== '<synthetic>') {
          this.prepareAssistantRequest(turn, assistant)
          this.sampleUsage(turn, objectOf(assistant?.usage), textOf(assistant?.model))
        } else {
          this.endRequest(turn)
        }
      }
      if (message.parent_tool_use_id == null) this.onAssistant(turn, message.message)
      return
    }
    if (type === 'user') {
      const content = objectOf(message.message)?.content
      if (Array.isArray(content)) {
        for (const block of content) {
          const item = objectOf(block)
          if (item?.type !== 'tool_result' || typeof item.tool_use_id !== 'string') continue
          const tool = turn.tools.get(item.tool_use_id)
          if (tool) {
            turn.request.emit({ kind: 'tool', ...tool, callId: item.tool_use_id, status: item.is_error === true ? 'failed' : 'completed' })
            turn.tools.delete(item.tool_use_id)
          }
          this.shellCalls.delete(item.tool_use_id)
          this.subagents.result(item.tool_use_id, item.is_error === true, objectOf(message.tool_use_result))
        }
      }
      return
    }
    if (type === 'result') this.onResult(turn, message)
  }

  private onStream(turn: ActiveTurn, event: unknown): void {
    const record = objectOf(event)
    if (record?.type === 'message_start') {
      turn.streamed.clear()
      turn.streamBlocks.clear()
    }
    const delta = objectOf(record?.delta)
    if (record?.type !== 'content_block_delta' || delta === undefined) return
    const index = typeof record.index === 'number' ? record.index : '*'
    if (delta.type === 'text_delta') {
      const text = textOf(delta.text)
      if (text === undefined) return
      this.markFirstToken(turn)
      turn.sawText = true
      this.markStreamed(turn, 'text', index)
      turn.request.emit({ kind: 'text', text })
      return
    }
    if (delta.type === 'thinking_delta') {
      const text = textOf(delta.thinking) ?? textOf(delta.text)
      if (text === undefined) return
      this.markFirstToken(turn)
      this.markStreamed(turn, 'reasoning', index)
      turn.request.emit({ kind: 'reasoning', text })
    }
  }

  /** Count each streamed block once per model message; CLI snapshots index blocks locally. */
  private markStreamed(turn: ActiveTurn, kind: string, index: number | '*'): void {
    const key = `${kind}:${index}`
    if (turn.streamBlocks.has(key)) return
    turn.streamBlocks.add(key)
    turn.streamed.set(kind, (turn.streamed.get(kind) ?? 0) + 1)
  }

  /** CLI snapshots can restart local indexes per content block, so match the next streamed block of that kind. */
  private consumeStreamed(turn: ActiveTurn, kind: string): boolean {
    const remaining = turn.streamed.get(kind) ?? 0
    if (remaining === 0) return false
    if (remaining === 1) turn.streamed.delete(kind)
    else turn.streamed.set(kind, remaining - 1)
    return true
  }

  private onAssistant(turn: ActiveTurn, message: unknown): void {
    const record = objectOf(message)
    const content = record?.content
    if (!Array.isArray(content)) return
    for (const block of content) {
      const item = objectOf(block)
      if (item === undefined) continue
      if (item.type === 'text') {
        if (this.consumeStreamed(turn, 'text')) continue
        const text = textOf(item.text)
        if (text !== undefined) {
          turn.sawText = true
          turn.request.emit({ kind: 'text', text })
        }
      } else if (item.type === 'thinking' || item.type === 'reasoning') {
        if (this.consumeStreamed(turn, 'reasoning')) continue
        const text = textOf(item.thinking) ?? textOf(item.text)
        if (text !== undefined) turn.request.emit({ kind: 'reasoning', text })
      } else if (item.type === 'tool_use') {
        const callId = textOf(item.id) ?? randomUUID()
        const name = textOf(item.name) ?? 'tool'
        if ((name === 'Bash' || name === 'PowerShell') && ![...this.backgroundShells.values()].includes(callId)) {
          this.shellCalls.add(callId)
        }
        if ((name === 'Agent' || name === 'Task') && textOf(item.id)) this.subagents.start(callId, objectOf(item.input))
        const todos = objectOf(item.input)?.todos
        if (name === 'TodoWrite' && Array.isArray(todos)) {
          this.plan = todos.flatMap((todo: unknown) => {
            const entry = objectOf(todo)
            if (!entry || typeof entry.content !== 'string') return []
            const status = entry.status === 'completed' ? '已完成' : entry.status === 'in_progress' ? '进行中' : '待处理'
            return [status + ' · ' + entry.content]
          })
        }
        const toolKind = name.startsWith('mcp__') ? 'mcp' : name === 'Read' ? 'read' : ['Edit', 'Write'].includes(name) ? 'edit' : 'execute'
        const tool = { title: name, toolKind }
        turn.tools.set(callId, tool)
        turn.request.emit({ kind: 'tool', ...tool, callId, status: 'in_progress' })
      }
    }
  }

  /** Each assistant request replaces the preceding sample, including after a tool call. */
  private sampleUsage(turn: ActiveTurn, sample: Record<string, unknown> | undefined, model?: string): void {
    if (!sample) return
    const {
      input_tokens: inputTokens, output_tokens: outputTokens = 0,
      cache_read_input_tokens: cacheReadTokens = 0, cache_creation_input_tokens: cacheWriteTokens = 0,
    } = sample
    if (!tokenCount(inputTokens) || !tokenCount(outputTokens)
      || !tokenCount(cacheReadTokens) || !tokenCount(cacheWriteTokens)) return
    const totalTokens = inputTokens + cacheReadTokens + cacheWriteTokens + outputTokens
    if (!tokenCount(totalTokens)) return
    if (model && model !== this.model) {
      this.model = model
      this.contextWindow = undefined
    }
    // Only the prompt occupies the window; output tokens are not input yet.
    this.contextUsed = inputTokens + cacheReadTokens + cacheWriteTokens
    turn.usage = { inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens, totalTokens }
    if (turn.meter !== undefined) turn.meter.usage = turn.usage
    turn.request.emit({ kind: 'usage', usage: turn.usage })
  }

  private onResult(turn: ActiveTurn, message: Record<string, unknown>): void {
    const costUsd = message.total_cost_usd
    this.endRequest(turn)
    const aggregate = objectOf(message.usage)
    const { input_tokens, output_tokens, cache_read_input_tokens: read = 0, cache_creation_input_tokens: write = 0 } = aggregate ?? {}
    const valid = tokenCount(input_tokens) && tokenCount(output_tokens) && tokenCount(read) && tokenCount(write)
      && tokenCount(input_tokens + read + write)
    const turnTotals = valid ? { input: input_tokens + read + write, output: output_tokens } : undefined
    const totalTokens = valid ? input_tokens + read + write + output_tokens : undefined
    const turnUsage = valid && tokenCount(totalTokens) ? {
      inputTokens: input_tokens, outputTokens: output_tokens, cacheReadTokens: read, cacheWriteTokens: write, totalTokens,
    } : undefined
    if (turn.usage !== undefined || turnUsage !== undefined) {
      turn.request.emit({
        kind: 'usage', ...turn.usage === undefined ? {} : { usage: turn.usage },
        ...turnTotals && { turnTotals }, ...turnUsage && { turnUsage },
        ...typeof costUsd === 'number' && Number.isFinite(costUsd) && costUsd >= 0 && { costUsd },
      })
    }
    // Result token counts aggregate all calls. Only the matching model's capacity applies here.
    const byModel = objectOf(message.modelUsage)
    if (this.model && byModel && Object.hasOwn(byModel, this.model)) {
      const limit = objectOf(byModel[this.model])?.contextWindow
      if (tokenCount(limit) && limit > 0) this.contextWindow = limit
    }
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
      const decision = turn === undefined || turn.request.signal.aborted
        ? 'deny'
        : await turn.request.decide({
          toolName: textOf(request?.tool_name) ?? 'tool',
          title: textOf(request?.tool_name) ?? 'tool',
        }).catch(() => 'deny')
      let input: Record<string, unknown> | undefined = objectOf(request?.input) ?? {}
      if (request?.tool_name === 'AskUserQuestion' && decision === 'allow' && turn && turn === this.active && !turn.request.signal.aborted) {
        input = await this.askUser(turn, input).catch(() => undefined)
      }
      response = decision === 'allow' && input && turn !== undefined && turn === this.active && !turn.request.signal.aborted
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

  private async askUser(turn: ActiveTurn, input: Record<string, unknown>) {
    if (!turn.request.ask || !Array.isArray(input.questions) || !input.questions.length) return
    const questions = input.questions.map((value: unknown, index) => {
      const item = objectOf(value)
      const question = textOf(item?.question)
      if (!question) throw new Error('问题内容为空')
      const options = Array.isArray(item?.options)
        ? item.options.flatMap((option: unknown) => textOf(objectOf(option)?.label) ?? [])
        : []
      return { id: String(index), question, multiSelect: item?.multiSelect === true, ...options.length ? { options } : {} }
    })
    const response = await turn.request.ask(questions)
    if (questions.some(q => !response[q.id]?.length)) return
    const answers = Object.fromEntries(questions.map(q => [q.question, response[q.id]!.join(', ')]))
    return { ...input, answers }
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
