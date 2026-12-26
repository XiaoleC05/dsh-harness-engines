/** Pi Coding Agent JSONL RPC. Each open conversation owns one persistent child process. */
import { randomUUID } from 'node:crypto'
import { readFile, unlink, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import type { Readable, Writable } from 'node:stream'
import { HarnessError } from '@deepseek-ai/dsh-error'
import type { SubprocessHandle, SubprocessSpawnSpec } from '@deepseek-ai/dsh-subprocess'
import type { TokenUsage } from '@deepseek-ai/dsh-llm/types'
import type {
  HarnessEngineCapabilities, HarnessEngineConversation, HarnessEngineOpenRequest, HarnessEngineToolDetail,
  HarnessEngineToolDiff, HarnessEngineToolLocation, HarnessEngineTurnOutcome, HarnessEngineTurnRequest,
} from 'dsh-harness'

export interface PiConversationSpec {
  readonly displayName: string
  readonly command: string
  readonly args: readonly string[]
  readonly provider?: string
  readonly tools?: readonly string[]
  /** DSH-managed Pi agent directory; its `mcp.json` overrides same-named native entries. */
  readonly agentDir?: string
  /** Original Pi agent directory before DSH overrides `PI_CODING_AGENT_DIR`. */
  readonly nativeAgentDir?: string
  readonly startTimeoutMs: number
  readonly cancelGraceMs: number
  readonly disposeEofGraceMs: number
  readonly disposeGraceMs: number
  readonly spawn: (spec: SubprocessSpawnSpec) => SubprocessHandle
  readonly warn: (message: string, error: unknown) => void
}

/** Capability selection supplied by a harness core that supports engine isolation. */
export type PiCapabilities = HarnessEngineCapabilities

/** One native Pi MCP server converted for `pi.registerMcpServer`. */
export interface PiMcpRegistration {
  readonly name: string
  readonly config: Readonly<Record<string, unknown>>
}

type Row = Record<string, unknown>

function object(value: unknown): Row | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Row : undefined
}

function count(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

function failure(error: unknown): HarnessEngineTurnOutcome {
  if (typeof error === 'string' && /no api key|unauthorized|authentication|sign in|log.?in|401\b/i.test(error)) {
    return { kind: 'failed', code: 'HARNESS_ENGINE_AUTH_REQUIRED', message: 'Sign in to the selected provider in Pi and retry.' }
  }
  // Provider errors can include headers and response bodies. Keep them out of the transcript.
  return { kind: 'failed', code: 'HARNESS_ENGINE_TURN_FAILED', message: 'Pi could not complete this turn. Check the selected model and Pi configuration.' }
}


/** Cached start facts of one running Pi tool call, keyed by toolCallId. */
interface PiToolCall {
  readonly name: string
  readonly input?: unknown
}

interface PiResultFacts {
  readonly output?: string
  readonly rawOutput?: unknown
  readonly details?: Row
  readonly result?: Row
  readonly structured?: Row
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined
}

function textBlocks(content: unknown): string | undefined {
  if (!Array.isArray(content)) return undefined
  const texts: string[] = []
  for (const block of content) {
    if (typeof block === 'string') texts.push(block)
    else {
      const part = object(block)
      if (part?.type === 'text' && typeof part.text === 'string') texts.push(part.text)
    }
  }
  return texts.length > 0 ? texts.join('\n') : undefined
}

function structuredFields(result: Row): Row | undefined {
  const fields: Row = {}
  let found = false
  for (const [key, value] of Object.entries(result)) {
    if (key === 'content' || value === undefined) continue
    fields[key] = value
    found = true
  }
  return found ? fields : undefined
}

/** Read visible text and structured facts from a Pi tool result or partialResult. */
function resultFacts(value: unknown, partial: boolean): PiResultFacts {
  if (typeof value === 'string') return { output: value }
  const result = object(value)
  if (result === undefined) return value === undefined || value === null ? {} : { rawOutput: value }
  const output = textBlocks(result.content)
  const details = object(result.details)
  const structured = object(result.structuredContent)
  // Partial snapshots keep only their own details payload; completed results without details
  // fall back to the remaining structured fields, so nothing is invented for the engine.
  const rawOutput = result.details !== undefined ? result.details : partial ? undefined : structuredFields(result)
  return {
    ...output === undefined ? {} : { output },
    ...rawOutput === undefined ? {} : { rawOutput },
    ...details === undefined ? {} : { details },
    ...structured === undefined ? {} : { structured },
    result,
  }
}

function numberField(record: Row | undefined, keys: readonly string[]): number | undefined {
  if (record === undefined) return undefined
  for (const key of keys) {
    const value = record[key]
    if (typeof value === 'number' && Number.isFinite(value)) return value
  }
  return undefined
}

interface PiPatchFile {
  oldPath?: string | undefined
  newPath?: string | undefined
  oldLines: string[]
  newLines: string[]
  hunks: number
}

function patchPath(line: string): string | undefined {
  let value = line.replace(/\t.*$/u, '').trim()
  if (value.length >= 2 && value.startsWith('"') && value.endsWith('"')) value = value.slice(1, -1)
  return value.length > 0 ? value : undefined
}

/**
 * Parse a standard unified patch into per-file hunk content. Pi's `edit` details carry a numbered
 * display `diff` beside a unified `patch`; only hunks with `@@` headers produce diffs.
 */
function parseUnifiedPatch(text: string, fallbackPath?: string): HarnessEngineToolDiff[] {
  const files: PiPatchFile[] = []
  let current: PiPatchFile | undefined
  let oldRemain = 0
  let newRemain = 0
  const start = (): PiPatchFile => {
    const file: PiPatchFile = { oldLines: [], newLines: [], hunks: 0 }
    files.push(file)
    return file
  }
  for (const line of text.split(/\r?\n/u)) {
    if (oldRemain > 0 || newRemain > 0) {
      if (line.startsWith('\\')) continue
      const marker = line[0]
      if (marker === '-' && oldRemain > 0) {
        current!.oldLines.push(line.slice(1)); oldRemain--
        continue
      }
      if (marker === '+' && newRemain > 0) {
        current!.newLines.push(line.slice(1)); newRemain--
        continue
      }
      if ((marker === ' ' || line === '') && oldRemain > 0 && newRemain > 0) {
        const content = line.slice(1)
        current!.oldLines.push(content); current!.newLines.push(content)
        oldRemain--; newRemain--
        continue
      }
      // A truncated or malformed hunk ends here; let the header checks below inspect the line.
      oldRemain = 0; newRemain = 0
    }
    if (line.startsWith('@@ ')) {
      const header = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/u.exec(line)
      if (header === null) continue
      current ??= start()
      current.hunks++
      oldRemain = header[2] === undefined ? 1 : Number(header[2])
      newRemain = header[4] === undefined ? 1 : Number(header[4])
    } else if (line.startsWith('diff --git ')) {
      current = undefined
    } else if (line.startsWith('--- ')) {
      if (current === undefined || current.oldPath !== undefined || current.newPath !== undefined || current.hunks > 0) current = start()
      current.oldPath = patchPath(line.slice(4))
    } else if (line.startsWith('+++ ')) {
      current ??= start()
      current.newPath = patchPath(line.slice(4))
    }
  }
  const diffs: HarnessEngineToolDiff[] = []
  for (const file of files) {
    if (file.hunks === 0) continue
    let oldPath = file.oldPath
    let newPath = file.newPath
    if (oldPath?.startsWith('a/') && newPath?.startsWith('b/') && oldPath.slice(2) === newPath.slice(2)) {
      oldPath = oldPath.slice(2)
      newPath = newPath.slice(2)
    }
    const created = oldPath === '/dev/null'
    const deleted = newPath === '/dev/null'
    const path = deleted ? oldPath : newPath ?? oldPath ?? fallbackPath
    if (path === undefined || path === '' || path === '/dev/null') continue
    diffs.push({ path, oldText: created ? null : file.oldLines.join('\n'), newText: deleted ? '' : file.newLines.join('\n') })
  }
  return diffs
}

function appendChange(diffs: HarnessEngineToolDiff[], value: unknown, fallbackPath?: string): void {
  const entry = object(value)
  if (entry === undefined) return
  const path = nonEmptyString(entry.path) ?? fallbackPath
  if (path !== undefined && typeof entry.newText === 'string') {
    diffs.push({ path, oldText: typeof entry.oldText === 'string' ? entry.oldText : null, newText: entry.newText })
    return
  }
  for (const key of ['patch', 'diff'] as const) {
    const patch = entry[key]
    if (typeof patch !== 'string' || !patch) continue
    const parsed = parseUnifiedPatch(patch, path)
    if (parsed.length > 0) { diffs.push(...parsed); return }
  }
  if (Array.isArray(entry.changes)) for (const nested of entry.changes) appendChange(diffs, nested, path)
  if (Array.isArray(entry.diffs)) for (const nested of entry.diffs) appendChange(diffs, nested, path)
}

/** Extract only file changes Pi actually attached to `result.details`; unknown payloads yield none. */
function collectDiffs(details: Row): HarnessEngineToolDiff[] | undefined {
  const diffs: HarnessEngineToolDiff[] = []
  const fallback = nonEmptyString(details.path)
  if (Array.isArray(details.diffs)) for (const item of details.diffs) appendChange(diffs, item, fallback)
  if (Array.isArray(details.changes)) for (const item of details.changes) appendChange(diffs, item, fallback)
  else {
    const changes = object(details.changes)
    if (changes !== undefined) for (const [path, item] of Object.entries(changes)) appendChange(diffs, item, path)
  }
  if (fallback !== undefined && typeof details.newText === 'string' && diffs.length === 0) {
    diffs.push({ path: fallback, oldText: typeof details.oldText === 'string' ? details.oldText : null, newText: details.newText })
  }
  // `patch` is a unified diff in Pi's edit details; `diff` is its numbered display form (no hunks).
  for (const key of ['patch', 'diff'] as const) {
    const patch = details[key]
    if (typeof patch !== 'string' || !patch) continue
    const parsed = parseUnifiedPatch(patch, fallback)
    if (parsed.length > 0) { diffs.push(...parsed); break }
  }
  const unique = new Map<string, HarnessEngineToolDiff>()
  for (const diff of diffs) unique.set(JSON.stringify([diff.path, diff.oldText, diff.newText]), diff)
  return unique.size > 0 ? [...unique.values()] : undefined
}

function collectLocations(details: Row, diffs: readonly HarnessEngineToolDiff[] | undefined): HarnessEngineToolLocation[] | undefined {
  const locations: HarnessEngineToolLocation[] = []
  if (Array.isArray(details.locations)) {
    for (const value of details.locations) {
      const entry = object(value)
      const path = nonEmptyString(entry?.path)
      if (entry === undefined || path === undefined) continue
      const line = numberField(entry, ['line'])
      locations.push({ path, ...line === undefined ? {} : { line } })
    }
  }
  const path = nonEmptyString(details.path)
  if (locations.length === 0 && path !== undefined) {
    const line = numberField(details, ['line', 'firstChangedLine'])
    locations.push({ path, ...line === undefined ? {} : { line } })
  }
  // Pi's edit details name the first changed line; only the patch header tells which file it is.
  if (locations.length === 0) {
    const first = diffs?.[0]
    const line = numberField(details, ['firstChangedLine'])
    if (first !== undefined && line !== undefined) locations.push({ path: first.path, line })
  }
  return locations.length > 0 ? locations : undefined
}

function summarizeError(text: string): string | undefined {
  const line = text.split(/\r?\n/u).map(part => part.trim()).find(Boolean)
  if (line === undefined) return undefined
  return line.length > 500 ? `${line.slice(0, 500)}…` : line
}

function errorOf(facts: PiResultFacts): string | undefined {
  for (const record of [facts.details, facts.structured, facts.result]) {
    if (record === undefined) continue
    for (const key of ['error', 'errorMessage']) {
      const text = nonEmptyString(record[key])
      const summary = text === undefined ? undefined : summarizeError(text)
      if (summary !== undefined) return summary
    }
  }
  return facts.output === undefined ? undefined : summarizeError(facts.output)
}

function exitCodeOf(facts: PiResultFacts): number | undefined {
  for (const record of [facts.details, facts.structured, facts.result]) {
    const value = numberField(record, ['exitCode', 'exit_code'])
    if (value !== undefined) return value
  }
  return undefined
}

function signalOf(facts: PiResultFacts): string | undefined {
  for (const record of [facts.details, facts.structured, facts.result]) {
    const signal = nonEmptyString(record?.signal)
    if (signal !== undefined) return signal
  }
  return undefined
}

function toolNameOf(row: Row): string | undefined {
  return nonEmptyString(row.toolName)
}

/** Pi tool name to a card category, mirroring the other adapters; unknown names stay generic. */
function toolKindOf(name: string): string {
  if (name.startsWith('mcp__')) return 'mcp'
  switch (name) {
    case 'read':
    case 'find':
    case 'ls': return 'read'
    case 'grep': return 'search'
    case 'edit':
    case 'write': return 'edit'
    case 'bash': return 'execute'
    default: return 'tool'
  }
}

function startDetail(name: string, args: unknown): HarnessEngineToolDetail {
  return { name, ...args === undefined ? {} : { input: args } }
}

function updateDetail(call: PiToolCall, row: Row): HarnessEngineToolDetail {
  const facts = resultFacts(row.partialResult, true)
  const input = call.input !== undefined ? call.input : row.args
  return {
    name: call.name,
    ...input === undefined ? {} : { input },
    ...facts.output === undefined ? {} : { output: facts.output },
    ...facts.rawOutput === undefined ? {} : { rawOutput: facts.rawOutput },
  }
}

function endDetail(call: PiToolCall | undefined, row: Row, failed: boolean): HarnessEngineToolDetail {
  const name = call?.name ?? toolNameOf(row) ?? 'tool'
  const input = call?.input !== undefined ? call.input : row.args
  const facts = resultFacts(row.result, false)
  // A failed edit never applied its request, so a carried patch must not present as an applied change.
  const diffs = failed || facts.details === undefined ? undefined : collectDiffs(facts.details)
  const locations = facts.details === undefined ? undefined : collectLocations(facts.details, diffs)
  const exitCode = exitCodeOf(facts)
  const signal = signalOf(facts)
  const error = failed ? errorOf(facts) : undefined
  return {
    name,
    ...input === undefined ? {} : { input },
    ...facts.output === undefined ? {} : { output: facts.output },
    ...facts.rawOutput === undefined ? {} : { rawOutput: facts.rawOutput },
    ...exitCode === undefined ? {} : { exitCode },
    ...signal === undefined ? {} : { signal },
    ...diffs === undefined ? {} : { diffs },
    ...locations === undefined ? {} : { locations },
    ...error === undefined ? {} : { error },
  }
}
// Pi tools run in the CLI. A tool_call extension is the pre-execution hook,
// unlike tool_execution_start, which is an observation only. The handshake
// below refuses to send prompts when the extension has not registered.
type EngineMcpServer = NonNullable<HarnessEngineOpenRequest['mcpServers']>[number]

function capabilitiesOf(request: HarnessEngineOpenRequest): PiCapabilities | undefined {
  return request.capabilities
}

/**
 * Explicit skill paths for capability-aware sessions. Virtual or pathless entries cannot be passed
 * to Pi's CLI and are skipped; enabled file-backed skills keep their original order.
 * @param capabilities - skills selected by the Host.
 * @returns non-empty paths to pass as repeated `--skill` arguments.
 */
export function piSkillPaths(capabilities: PiCapabilities): string[] {
  const paths: string[] = []
  for (const skill of capabilities.skills ?? []) {
    if (skill.virtual === true) continue
    if (typeof skill.path !== 'string' || skill.path.trim() === '') continue
    paths.push(skill.path)
  }
  return paths
}

async function readPiMcpServers(dir: string): Promise<Map<string, Row>> {
  const servers = new Map<string, Row>()
  try {
    const parsed: unknown = JSON.parse(await readFile(join(dir, 'mcp.json'), 'utf8'))
    const entries = object(object(parsed)?.mcpServers)
    if (entries === undefined) return servers
    for (const [name, value] of Object.entries(entries)) {
      const entry = object(value)
      if (entry !== undefined) servers.set(name, entry)
    }
  } catch {
    // Missing or malformed user configuration contributes no native servers.
  }
  return servers
}

function piMcpConfig(entry: Row): Row | undefined {
  if (entry.enabled === false) return undefined
  if (typeof entry.url === 'string' && entry.url.length > 0) {
    const headers = object(entry.headers)
    return {
      url: entry.url,
      ...headers === undefined ? {} : { headers },
      exposure: 'direct',
    }
  }
  if (typeof entry.command === 'string' && entry.command.length > 0) {
    const config: Row = { command: entry.command }
    if (Array.isArray(entry.args)) config.args = entry.args
    const env = object(entry.env)
    if (env !== undefined) config.env = env
    if (typeof entry.cwd === 'string') config.cwd = entry.cwd
    config.exposure = 'direct'
    return config
  }
  return undefined
}

/**
 * Select native Pi MCP servers. The original agent directory supplies the base entries, the
 * DSH-managed directory overrides same-named entries, and an omitted capability flag keeps a
 * server. Only transports and fields accepted by `pi.registerMcpServer` are emitted.
 * @param capabilities - selected native server names.
 * @param nativeAgentDir - original Pi agent directory.
 * @param agentDir - DSH-managed Pi agent directory whose entries win name collisions.
 * @returns registration objects in source order.
 */
export async function selectPiNativeMcpServers(
  capabilities: PiCapabilities,
  nativeAgentDir: string,
  agentDir: string,
): Promise<PiMcpRegistration[]> {
  const merged = await readPiMcpServers(nativeAgentDir)
  for (const [name, entry] of await readPiMcpServers(agentDir)) merged.set(name, entry)
  const selected: PiMcpRegistration[] = []
  for (const [name, entry] of merged) {
    if (capabilities.nativeMcp?.[name] === false) continue
    if (!/^[A-Za-z0-9_-]+$/u.test(name)) continue
    const config = piMcpConfig(entry)
    if (config !== undefined) selected.push({ name, config })
  }
  return selected
}

function sessionExtension(server: EngineMcpServer | undefined, name: string, native: readonly PiMcpRegistration[] = []): string {
  return `
export default function (pi) {
  const dsh = ${JSON.stringify(server ? { name, url: server.url, headers: server.headers } : null)}
  if (dsh) pi.registerMcpServer(dsh.name, { url: dsh.url, headers: dsh.headers, exposure: "direct" })
  const native = ${JSON.stringify(native)}
  for (const entry of native) pi.registerMcpServer(entry.name, entry.config)
  pi.on("tool_call", async (event, ctx) => {
    if (dsh && event.toolName.startsWith("mcp__" + dsh.name + "__")) return
    const input = event.input || {}
    const detail = input.command ?? input.path ?? input.pattern ?? event.toolName
    const allowed = await ctx.ui.confirm(event.toolName, String(detail), { signal: ctx.signal })
    if (!allowed || ctx.signal?.aborted) return { block: true, reason: "Denied by the session permission policy" }
  })
  pi.on("session_start", (_event, ctx) => ctx.ui.setStatus("dsh-permissions", "ready"))
}`
}

/** Keep the potentially large instruction text off the process command line. */
export async function openPiConversation(
  spec: PiConversationSpec,
  request: HarnessEngineOpenRequest,
): Promise<HarnessEngineConversation> {
  request.signal.throwIfAborted()
  const files: string[] = []
  const temporary = async (suffix: string, text: string): Promise<string> => {
    const file = join(tmpdir(), `dsh-pi-${randomUUID()}.${suffix}`)
    await writeFile(file, text, { flag: 'wx', mode: 0o600 })
    files.push(file)
    return file
  }
  const resume = request.resume?.externalSessionId
  const capabilities = capabilitiesOf(request)
  const args = [spec.command, ...spec.args, '--mode', 'rpc', '--offline', '--no-approve', '--no-extensions',
    '--no-prompt-templates', '--no-skills', '--model', request.model]
  if (capabilities !== undefined) {
    for (const path of piSkillPaths(capabilities)) args.push('--skill', path)
  }
  const server = request.mcpServers?.find(entry => entry.name === 'dsh')
  const serverName = server ? 'dsh_' + randomUUID().replaceAll('-', '').slice(0, 12) : ''
  const nativeAgentDir = resolve(spec.nativeAgentDir ?? process.env.PI_CODING_AGENT_DIR ?? join(homedir(), '.pi', 'agent'))
  const agentDir = resolve(spec.agentDir ?? request.env.PI_CODING_AGENT_DIR ?? process.env.PI_CODING_AGENT_DIR ?? join(homedir(), '.pi', 'agent'))
  const nativeMcp = capabilities === undefined ? [] : await selectPiNativeMcpServers(capabilities, nativeAgentDir, agentDir)
  const hasMcp = server !== undefined || nativeMcp.length > 0
  if (hasMcp) args.push('--extension', 'builtin:mcp')
  if (spec.provider) args.push('--provider', spec.provider)
  if (request.reasoningEffort) args.push('--thinking', request.reasoningEffort)
  if (resume !== undefined) {
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/u.test(resume)) {
      throw new HarnessError('Invalid recorded Pi session id.', 'HARNESS_ENGINE_SESSION_LOST')
    }
    args.push('--session', resume)
  }
  const mcpPatterns = [
    ...server ? ['mcp__' + serverName + '__*'] : [],
    ...nativeMcp.map(entry => 'mcp__' + entry.name.replace(/[^A-Za-z0-9_]/gu, '_') + '__*'),
  ]
  const needsExtension = Boolean(spec.tools?.length || hasMcp)
  let session: PiSession | undefined
  try {
    if (needsExtension) args.push('--extension', await temporary('js', sessionExtension(server, serverName, nativeMcp)))
    if (spec.tools?.length) args.push('--tools', [...spec.tools, ...mcpPatterns].join(','))
    else args.push(hasMcp ? '--no-builtin-tools' : '--no-tools')
    if (request.instructions) args.push('--append-system-prompt', await temporary('md', request.instructions))
    request.signal.throwIfAborted()
    const child = spec.spawn({
      argv: args, cwd: request.cwd, env: request.env,
      stdio: { stdin: 'pipe', stdout: 'pipe', stderr: 'inherit' }, graceMs: spec.disposeGraceMs,
    })
    if (!child.stdin || !child.stdout) {
      child.terminate()
      await child.done.catch(() => {})
      throw new Error('Missing Pi RPC streams')
    }
    session = new PiSession(spec, child, child.stdin, child.stdout, needsExtension)
    await session.open(request)
    return session
  } catch (error: unknown) {
    await session?.close().catch((reason: unknown) => spec.warn('Pi startup cleanup failed', reason))
    request.signal.throwIfAborted()
    if (error instanceof HarnessError) throw error
    throw new HarnessError(
      resume ? 'Pi could not resume the recorded session. Verify its session directory.' : 'Pi did not start in RPC mode. Check the CLI path, provider and model.',
      resume ? 'HARNESS_ENGINE_SESSION_LOST' : 'HARNESS_ENGINE_START_FAILED', { cause: error },
    )
  } finally {
    // Both files have already been read when the startup snapshot arrives.
    await Promise.all(files.map(file => unlink(file).catch((error: unknown) => spec.warn('Pi temporary file cleanup failed', error))))
  }
}

interface Turn {
  input: number
  output: number
  inputUncached: number
  cacheRead: number
  cacheWrite: number
  costUsd: number | undefined
  request: HarnessEngineTurnRequest
  id: string
  done: PromiseWithResolvers<HarnessEngineTurnOutcome>
  streamed: Set<number>
  requestStartedAt: number | undefined
  requestFirstTokenAt: number | undefined
  usageSeen: boolean
  usageComplete: boolean
  outcome: HarnessEngineTurnOutcome
  accepted: boolean
}

/** Pi's RPC prompt has a single text field and an array of ordered images. */
function prompt(request: HarnessEngineTurnRequest): Row {
  const parts = request.content ?? [...request.text, ...request.images]
  const images = []
  const text: string[] = []
  const lastText = parts.findLastIndex(part => typeof part === 'string')
  for (const [index, part] of parts.entries()) {
    if (typeof part === 'string') text.push(part)
    else {
      images.push({ type: 'image', data: Buffer.from(part.data).toString('base64'), mimeType: part.mediaType })
      if (index < lastText) text.push(`[Image ${images.length}]`)
    }
  }
  return { type: 'prompt', message: text.join('\n'), ...images.length && { images } }
}

/**
 * Pi's RPC event stream (AgentSessionEvent, verified against the installed SDK) has no subagent,
 * sub-session, or subtask records: the only nesting is `parentToolCallId` on tool_execution_*
 * events of calls another tool made through `ctx.executeTool()`, which stay in this one
 * conversation. So there is no readable child conversation to report and `subagents` stays
 * unset — nested calls surface as ordinary tool calls instead of invented agent rows.
 */
class PiSession implements HarnessEngineConversation {
  externalSessionId = ''
  contextUsed: number | undefined
  contextWindow: number | undefined
  readonly closed: Promise<void>
  private sessionId = ''
  private active: Turn | undefined
  private disposal: Promise<void> | undefined
  private readonly commands = new Set<string>()
  private readonly toolCalls = new Map<string, PiToolCall>()
  private permissionsReady = false
  private readonly pending = new Map<string, PromiseWithResolvers<Row | undefined>>()
  private buffer = ''
  private ended = false

  get childCount(): number { return this.commands.size }

  constructor(
    private readonly spec: PiConversationSpec,
    private readonly child: SubprocessHandle,
    private readonly stdin: Writable,
    stdout: Readable,
    private readonly needsExtension = false,
  ) {
    this.closed = child.done.then(() => this.end(), (error: unknown) => {
      spec.warn('Pi process failed', error)
      this.end()
    })
    const fail = (): void => {
      this.end()
      child.terminate()
    }
    stdin.on('error', fail)
    stdout.on('error', fail)
    // Pi splits only on LF, including when a JSON string contains U+2028.
    stdout.setEncoding('utf8')
    stdout.on('data', (chunk: string) => {
      this.buffer += chunk
      let end: number
      while ((end = this.buffer.indexOf('\n')) !== -1) {
        const line = this.buffer.slice(0, end)
        this.buffer = this.buffer.slice(end + 1)
        if (!line.trim()) continue
        try {
          const row = object(JSON.parse(line))
          if (row) this.receive(row)
        } catch {
          fail()
          return
        }
      }
    })
  }

  private end(): void {
    this.ended = true
    this.toolCalls.clear()
    for (const reply of this.pending.values()) reply.reject(new Error('Pi RPC disconnected'))
    this.active?.done.resolve(failure(undefined))
  }

  private write(message: Row): void {
    if (this.ended || !this.stdin.writable) throw new Error('Pi RPC is not writable')
    this.stdin.write(`${JSON.stringify(message)}\n`)
  }

  private async query(type: string, signal: AbortSignal, params: Row = {}): Promise<Row | undefined> {
    signal.throwIfAborted()
    const id = randomUUID()
    const reply = Promise.withResolvers<Row | undefined>()
    this.pending.set(id, reply)
    const abort = (): void => reply.reject(signal.reason)
    signal.addEventListener('abort', abort, { once: true })
    try {
      this.write({ ...params, type, id })
      return await reply.promise
    } finally {
      this.pending.delete(id)
      signal.removeEventListener('abort', abort)
    }
  }

  async open(request: HarnessEngineOpenRequest): Promise<void> {
    const bound = AbortSignal.any([request.signal, AbortSignal.timeout(this.spec.startTimeoutMs)])
    const state = await this.query('get_state', bound)
    const id = state?.sessionId
    if (typeof id !== 'string' || !id || (request.resume && id !== request.resume.externalSessionId)) {
      throw new HarnessError('Pi did not open the expected session.', 'HARNESS_ENGINE_SESSION_LOST')
    }
    const model = object(state?.model)
    if (!model || (this.spec.provider && model.provider !== this.spec.provider)
      || (model.id !== request.model && `${String(model.provider)}/${String(model.id)}` !== request.model)) {
      throw new HarnessError('Pi selected a different model. Check the configured provider and model ID.', 'HARNESS_ENGINE_START_FAILED')
    }
    if (this.needsExtension && !this.permissionsReady) {
      throw new HarnessError('Pi 未加载会话扩展。请检查 Pi 版本和扩展权限。', 'HARNESS_ENGINE_START_FAILED')
    }
    this.sessionId = id
    if (count(model.contextWindow) && model.contextWindow > 0) this.contextWindow = model.contextWindow
    // Pi does not persist newly created sessions until a prompt is accepted.
    if (request.resume) {
      this.externalSessionId = id
      await this.sampleContext(bound)
    }
  }

  private async sampleContext(signal: AbortSignal): Promise<void> {
    const stats = await this.query('get_session_stats', AbortSignal.any([signal, AbortSignal.timeout(1000)])).catch(() => undefined)
    const usage = object(stats?.contextUsage)
    // stats.contextUsage.tokens is a projected next-request estimate (includes the last output); only take capacity.
    if (count(usage?.contextWindow) && usage.contextWindow > 0) this.contextWindow = usage.contextWindow
  }

  async steer(text: string): Promise<void> {
    const turn = this.active
    if (!turn?.accepted || this.ended) throw new Error('unsupported')
    await this.query('steer', AbortSignal.any([turn.request.signal, AbortSignal.timeout(5000)]), { message: text })
  }

  async compact(): Promise<void> {
    if (this.active || this.ended) throw new Error('unsupported')
    await this.query('compact', AbortSignal.timeout(this.spec.startTimeoutMs))
    // The old occupancy no longer exists; the next reported usage or the host estimate replaces it.
    this.contextUsed = undefined
    await this.sampleContext(AbortSignal.timeout(2000))
  }

  async turn(request: HarnessEngineTurnRequest): Promise<HarnessEngineTurnOutcome> {
    if (request.signal.aborted) return { kind: 'cancelled' }
    if (this.active || this.disposal || this.ended) return failure(undefined)
    const turn: Turn = { request, id: randomUUID(), done: Promise.withResolvers(), streamed: new Set(),
      input: 0, output: 0, inputUncached: 0, cacheRead: 0, cacheWrite: 0,
      requestStartedAt: undefined, requestFirstTokenAt: undefined, costUsd: 0,
      usageSeen: false, usageComplete: true,
      outcome: { kind: 'completed' }, accepted: false }
    let timer: ReturnType<typeof setTimeout> | undefined
    const interrupt = (): void => {
      timer = setTimeout(() => {
        this.child.terminate()
        turn.done.resolve({ kind: 'cancelled' })
      }, this.spec.cancelGraceMs)
      try { this.write({ type: 'abort' }) } catch { this.child.terminate() }
    }
    try {
      this.toolCalls.clear()
      this.active = turn
      request.signal.addEventListener('abort', interrupt, { once: true })
      this.write({ ...prompt(request), id: turn.id })
      const outcome = await turn.done.promise
      if (turn.accepted && !this.ended && !request.signal.aborted) await this.sampleContext(request.signal)
      if (request.signal.aborted) {
        if (outcome.kind === 'cancelled') await this.close()
        return { kind: 'cancelled' }
      }
      return outcome
    } finally {
      if (timer !== undefined) clearTimeout(timer)
      request.signal.removeEventListener('abort', interrupt)
      this.commands.clear()
      this.toolCalls.clear()
      this.active = undefined
    }
  }

  close(): Promise<void> {
    return this.disposal ??= (async () => {
      this.stdin.end()
      const exited = await this.child.waitForExit(AbortSignal.timeout(this.spec.disposeEofGraceMs)).catch(() => false)
      if (!exited) {
        this.child.terminate()
        await this.child.waitForExit()
      }
      await this.closed
    })()
  }

  private receive(row: Row): void {
    const turn = this.active
    if (row.type === 'response' && typeof row.id === 'string') {
      if (turn && row.id === turn.id && row.command === 'prompt') {
        if (row.success !== true) turn.done.resolve(failure(row.error))
        else if (!turn.accepted) {
          turn.accepted = true
          this.externalSessionId = this.sessionId
          turn.request.delivered()
          // A handled prompt starts no run, so agent_settled never fires; settle the turn here instead.
          if (object(row.data)?.disposition === 'handled') turn.done.resolve(turn.outcome)
        }
      } else {
        const pending = this.pending.get(row.id)
        if (row.success === true) pending?.resolve(object(row.data))
        else pending?.reject(new Error('Pi rejected an RPC query'))
      }
      return
    }
    if (row.type === 'extension_ui_request') {
      if (row.method === 'setStatus' && row.statusKey === 'dsh-permissions' && row.statusText === 'ready') this.permissionsReady = true
      if (typeof row.id === 'string' && ['select', 'confirm', 'editor', 'input'].includes(String(row.method))) {
        void this.answer(row, turn).catch(() => this.child.terminate())
      }
      return
    }
    if (!turn) return
    const message = object(row.message)
    if (row.type === 'message_start' && message?.role === 'assistant') {
      turn.streamed.clear()
      turn.requestStartedAt = Date.now()
      turn.requestFirstTokenAt = undefined
    }
    if (row.type === 'message_update') {
      const delta = object(row.assistantMessageEvent)
      if ((delta?.type === 'toolcall_start' || delta?.type === 'toolcall_delta') && turn.requestFirstTokenAt === undefined) {
        turn.requestFirstTokenAt = Date.now()
      }
      if ((delta?.type === 'text_delta' || delta?.type === 'thinking_delta') && typeof delta.delta === 'string' && delta.delta) {
        if (turn.requestFirstTokenAt === undefined) turn.requestFirstTokenAt = Date.now()
        turn.streamed.add(count(delta.contentIndex) ? delta.contentIndex : 0)
        turn.request.emit({ kind: delta.type === 'thinking_delta' ? 'reasoning' : 'text', text: delta.delta })
      }
    }
    if (row.type === 'message_end' && message?.role === 'assistant') this.assistant(turn, message)
    if (typeof row.toolCallId === 'string' && (row.type === 'tool_execution_start' || row.type === 'tool_execution_update' || row.type === 'tool_execution_end')) {
      const callId = row.toolCallId
      if (row.type === 'tool_execution_start') {
        const name = toolNameOf(row) ?? 'tool'
        const input = row.args
        this.toolCalls.set(callId, input === undefined ? { name } : { name, input })
        if (name === 'bash') this.commands.add(callId)
        turn.request.emit({ kind: 'tool', callId, title: name, toolKind: toolKindOf(name), status: 'in_progress', detail: startDetail(name, input) })
      } else if (row.type === 'tool_execution_update') {
        // Updates without a partial result or for a call that never started (or already ended) carry no usable state.
        const call = this.toolCalls.get(callId)
        if (call !== undefined && row.partialResult !== undefined) {
          turn.request.emit({ kind: 'tool', callId, title: call.name, toolKind: toolKindOf(call.name), status: 'in_progress', detail: updateDetail(call, row) })
        }
      } else {
        const call = this.toolCalls.get(callId)
        this.toolCalls.delete(callId)
        this.commands.delete(callId)
        const failed = Boolean(row.isError)
        const name = call?.name ?? toolNameOf(row) ?? 'tool'
        turn.request.emit({ kind: 'tool', callId, title: name, toolKind: toolKindOf(name),
          status: failed ? 'failed' : 'completed', detail: endDetail(call, row, failed) })
      }
    }
    // agent_end precedes possible retries and compaction. Only agent_settled
    // is the terminal event for the entire RPC prompt.
    if (row.type === 'agent_settled') {
      if (turn.usageComplete && turn.usageSeen) {
        turn.request.emit({
          kind: 'usage',
          turnUsage: {
            inputTokens: turn.inputUncached, outputTokens: turn.output,
            cacheReadTokens: turn.cacheRead, cacheWriteTokens: turn.cacheWrite,
            totalTokens: turn.inputUncached + turn.output + turn.cacheRead + turn.cacheWrite,
          },
          ...turn.costUsd !== undefined && { costUsd: turn.costUsd },
        })
      }
      turn.done.resolve(turn.outcome)
    }
  }

  private assistant(turn: Turn, message: Row): void {
    if (Array.isArray(message.content)) {
      for (const [index, block] of message.content.entries()) {
        const part = object(block)
        if (turn.streamed.has(index)) continue
        if (part?.type === 'text' && typeof part.text === 'string') {
          turn.request.emit({ kind: 'text', text: part.text })
        } else if (part?.type === 'thinking' && typeof part.thinking === 'string' && part.thinking) {
          turn.request.emit({ kind: 'reasoning', text: part.thinking })
        }
      }
    }
    turn.streamed.clear()
    const { input, output, cacheRead = 0, cacheWrite = 0, cost } = object(message.usage) ?? {}
    const completedAt = Date.now()
    let stepUsage: TokenUsage | undefined
    if (count(input) && count(output) && count(cacheRead) && count(cacheWrite)) {
      const totalTokens = input + output + cacheRead + cacheWrite
      if (count(totalTokens)) {
        // Only the prompt occupies the window; output tokens are not input yet.
        this.contextUsed = input + cacheRead + cacheWrite
        turn.input += input + cacheRead + cacheWrite
        turn.output += output
        turn.inputUncached += input
        turn.cacheRead += cacheRead
        turn.cacheWrite += cacheWrite
        const usd = object(cost)?.total
        // 缺一次报价就不能显示整轮费用。
        if (typeof usd === 'number' && Number.isFinite(usd) && usd >= 0 && turn.costUsd !== undefined) {
          turn.costUsd += usd
        } else if (totalTokens) turn.costUsd = undefined
        stepUsage = { inputTokens: input, outputTokens: output, cacheReadTokens: cacheRead, cacheWriteTokens: cacheWrite, totalTokens }
        turn.usageSeen = true
      }
    }
    if (stepUsage === undefined) turn.usageComplete = false
    turn.request.emit({
      kind: 'step', completedAt,
      ...turn.requestStartedAt === undefined ? {} : { startedAt: turn.requestStartedAt },
      ...turn.requestFirstTokenAt === undefined ? {} : { firstTokenAt: turn.requestFirstTokenAt },
      ...stepUsage === undefined ? {} : { usage: stepUsage },
    })
    turn.requestStartedAt = undefined
    turn.requestFirstTokenAt = undefined
    if (stepUsage !== undefined) {
      turn.request.emit({
        kind: 'usage', usage: stepUsage, turnTotals: { input: turn.input, output: turn.output },
      })
    }
    turn.outcome = message.stopReason === 'error' ? failure(message.errorMessage)
      : message.stopReason === 'length' ? { kind: 'max-tokens' }
      : message.stopReason === 'aborted' ? { kind: 'cancelled' } : { kind: 'completed' }
  }

  private async answer(row: Row, turn: Turn | undefined): Promise<void> {
    const response = { type: 'extension_ui_response', id: row.id }
    if (turn && !turn.request.signal.aborted && row.method === 'confirm' && typeof row.title === 'string'
      && this.permissionsReady && this.spec.tools?.includes(row.title)) {
      const decision = await turn.request.decide({
        toolName: row.title, title: typeof row.message === 'string' ? row.message : row.title,
      }).catch(() => 'deny')
      this.write({ ...response, confirmed: decision === 'allow' && this.active === turn && !turn.request.signal.aborted })
    } else this.write({ ...response, cancelled: true })
  }
}
