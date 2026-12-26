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
  HarnessEngineToolDetail,
  HarnessEngineToolDiff,
  HarnessEngineToolLocation,
  HarnessEngineTurnOutcome,
  HarnessEngineTurnRequest,
  HarnessSubagent as Subagent,
  HarnessSubagentSessionEvent,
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
  /** Tool calls of this turn keyed by Claude's tool_use id; input stays sanitized for subagent tools. */
  readonly tools: Map<string, ActiveTool>
  sawText: boolean
  /** Streamed content blocks still awaiting their matching assistant snapshot, by kind. */
  readonly streamed: Map<string, number>
  readonly streamBlocks: Set<string>
  /** Streamed tool_use blocks whose input is still arriving as input_json_delta, by stream index. */
  readonly streamTools: Map<number, StreamedTool>
  /**
   * Narration held until it may leave in order: either because its message's phase is still being
   * proven by the protocol, or because a tool call it follows is still unsettled. The host closes a
   * step at text after tools and fails its open cards, so words Claude wrote around a call wait for
   * that call's result; cancellation and failure release every held word before the turn settles.
   */
  readonly held: HeldNarration[]
  /** The parent model message whose text is currently being classified, when any. */
  message?: MessageState
}

/** Proven semantic role of parent text: intermediate narration or the trailing final answer. */
type TextPhase = 'commentary' | 'answer'

/** One ordered piece of parent narrative, emitted once released. */
interface HeldNarration {
  readonly kind: 'text' | 'reasoning'
  text: string
  /** Proven phase of a text fragment; absent while unproven or when the turn was interrupted first. */
  phase?: TextPhase
  readonly blockers: ReadonlySet<string>
  /** Unproven text stays held; reasoning and classified text are resolved immediately. */
  resolved: boolean
}

/**
 * Classification of one parent model message by Claude's block order. A message that carries a
 * tool_use block is intermediate commentary; a complete message without one is the trailing answer
 * unless a later model message proves it was narration after all.
 */
interface MessageState {
  id: string | undefined
  /** stream: opened by message_start; loose: stream deltas without message_start; snapshot: a complete assistant snapshot. */
  kind: 'stream' | 'loose' | 'snapshot'
  /** True between a streamed message_start and its message_stop. */
  streaming: boolean
  /** Set once a loose message consumed its assistant snapshot. */
  sealed: boolean
  toolUse: boolean
  phase?: TextPhase
  /** stop_reason of the streamed message_delta, when reported. */
  stopReason?: string
  /** Whether the strong closed-step boundary for this message's tool request was already emitted. */
  boundarySent?: boolean
  /** Held text fragments of this message awaiting proof of their phase. */
  readonly pending: HeldNarration[]
}

interface ActiveTool {
  readonly title: string
  readonly toolKind: string
  readonly name: string
  readonly input: unknown
  readonly description?: string
}

interface StreamedTool {
  readonly id: string | undefined
  readonly name: string
  readonly initial: unknown
  json: string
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
  // Claude Code sends foreground subagent text/thinking only when asked; the adapter's own default
  // makes it request them as parent_tool_use_id messages. A profile that already passes the flag
  // keeps its own argument, and every user argument stays in place.
  const args = [...spec.args]
  if (!args.includes('--forward-subagent-text')) args.push('--forward-subagent-text')
  args.push('--model', model)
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

const PRIVATE_AGENT_TOOLS = new Set(['Agent', 'Task'])
const AGENT_INPUT_KEYS = ['name', 'subagent_type', 'agent_type', 'model', 'run_in_background', 'resume', 'max_turns', 'mode', 'isolation', 'team_name', 'cwd', 'effort'] as const
const RAW_OUTPUT_CLIP = 2_000
const RAW_OUTPUT_TOTAL = 4_000
const RAW_OUTPUT_ITEMS = 40
const RAW_OUTPUT_DEPTH = 5
const DIFF_CLIP = 12_000
const DIFF_LIMIT = 20
const ERROR_CLIP = 500
const DESCRIPTION_CLIP = 500
/** Adapter-side bound for a child's prompt or final reply; the child log clips further. */
const CHILD_TEXT_CLIP = 64_000

function clipped(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max)}…[已截断 ${text.length - max} 字符]`
}

function firstLine(text: string | undefined, max: number): string | undefined {
  if (text === undefined) return undefined
  const line = text.split(/\r?\n/u).map(part => part.trim()).find(Boolean)
  return line === undefined ? undefined : clipped(line, max)
}

function numericField(source: Record<string, unknown> | undefined, keys: readonly string[]): number | undefined {
  if (source === undefined) return undefined
  for (const key of keys) {
    const value = source[key]
    if (typeof value === 'number' && Number.isFinite(value)) return value
  }
  return undefined
}

function countField(source: Record<string, unknown> | undefined, keys: readonly string[]): number | undefined {
  const value = numericField(source, keys)
  return value !== undefined && Number.isSafeInteger(value) && value >= 0 ? value : undefined
}

function exitCodeOf(raw: Record<string, unknown> | undefined): number | undefined {
  if (raw === undefined) return undefined
  return numericField(raw, ['exitCode', 'exit_code', 'returnCode', 'return_code'])
    ?? numericField(objectOf(raw.result), ['exitCode', 'exit_code', 'returnCode', 'return_code'])
}

/** Copy engine payload into bounded, JSON-safe data for rawOutput snapshots. */
function compactRaw(value: unknown, depth = 0, budget: { chars: number } = { chars: 0 }): unknown {
  if (value === null || typeof value === 'boolean') return value
  if (typeof value === 'number') return Number.isFinite(value) ? value : String(value)
  if (typeof value === 'string') {
    const remaining = Math.max(0, RAW_OUTPUT_TOTAL - budget.chars)
    const text = clipped(value, Math.min(RAW_OUTPUT_CLIP, remaining))
    budget.chars += text.length
    return text
  }
  if (typeof value !== 'object' || budget.chars >= RAW_OUTPUT_TOTAL) return undefined
  if (depth >= RAW_OUTPUT_DEPTH) return '[嵌套过深]'
  try {
    if (Array.isArray(value)) {
      const out: unknown[] = []
      for (const item of value.slice(0, RAW_OUTPUT_ITEMS)) {
        if (budget.chars >= RAW_OUTPUT_TOTAL) break
        const clean = compactRaw(item, depth + 1, budget)
        if (clean !== undefined) out.push(clean)
      }
      if (value.length > RAW_OUTPUT_ITEMS) out.push(`…[其余 ${value.length - RAW_OUTPUT_ITEMS} 项已省略]`)
      return out
    }
    const source = value as Record<string, unknown>
    const out: Record<string, unknown> = {}
    for (const key of Object.keys(source).slice(0, RAW_OUTPUT_ITEMS)) {
      if (PRIVATE_RAW_KEYS.has(key)) continue
      if (budget.chars >= RAW_OUTPUT_TOTAL) { out['…'] = '[内容已截断]'; break }
      let item: unknown
      try { item = source[key] } catch { continue }
      if (item === undefined || typeof item === 'function' || typeof item === 'symbol') continue
      const clean = compactRaw(item, depth + 1, budget)
      if (clean !== undefined) out[clipped(key, 100)] = clean
    }
    return out
  } catch {
    return '[无法序列化]'
  }
}

function pickRaw(source: Record<string, unknown>, keys: readonly string[]): Record<string, unknown> | undefined {
  const out: Record<string, unknown> = {}
  const budget = { chars: 0 }
  for (const key of keys) {
    if (!Object.hasOwn(source, key)) continue
    let value: unknown
    try { value = source[key] } catch { continue }
    if (value === undefined || typeof value === 'function' || typeof value === 'symbol') continue
    const clean = compactRaw(value, 0, budget)
    if (clean !== undefined) out[clipped(key, 100)] = clean
  }
  return Object.keys(out).length > 0 ? out : undefined
}

// Never copy private task text, file bodies already carried by diffs, or inline image/base64 payloads.
const PRIVATE_RAW_KEYS = new Set(['prompt', 'description', 'summary', 'result', 'originalFile', 'outputFile', 'data'])

/** Keep only safe routing metadata of a subagent tool input; task prompts and descriptions never leave. */
function safeAgentInput(value: unknown): Record<string, unknown> {
  const source = objectOf(value) ?? {}
  const out: Record<string, unknown> = {}
  for (const key of AGENT_INPUT_KEYS) {
    const item = source[key]
    if (typeof item === 'string') {
      const safe = key === 'name' ? agentName(item) : clipped(item, 500)
      if (safe !== undefined) out[key] = safe
    } else if (typeof item === 'boolean' || typeof item === 'number') out[key] = item
  }
  return out
}

/** Bounded, non-private metadata of a subagent tool result. */
function agentRawOutput(raw: Record<string, unknown>): Record<string, unknown> | undefined {
  const out: Record<string, unknown> = {}
  for (const key of ['status', 'agentId', 'isAsync', 'totalDurationMs', 'totalTokens', 'totalToolUseCount']) {
    const value = raw[key]
    if (typeof value === 'string') out[key] = clipped(value, 200)
    else if (typeof value === 'number' && Number.isFinite(value)) out[key] = value
    else if (typeof value === 'boolean') out[key] = value
  }
  const usage = objectOf(raw.usage)
  if (usage !== undefined) {
    const picked = pickRaw(usage, ['total_tokens', 'totalTokens', 'duration_ms', 'durationMs', 'tool_uses', 'toolUses'])
    if (picked !== undefined) out.usage = picked
  }
  return Object.keys(out).length > 0 ? out : undefined
}

interface ToolResultContent {
  text: string
  imageMediaTypes: string[]
}

/** Readable result text from a string or an array of text/image/resource blocks; image bytes are never copied. */
function toolResultText(content: unknown): ToolResultContent {
  const parts: string[] = []
  const imageMediaTypes: string[] = []
  const pushBlock = (block: unknown): void => {
    if (typeof block === 'string') { if (block) parts.push(block); return }
    const item = objectOf(block)
    if (item === undefined) return
    if (item.type === 'text' && typeof item.text === 'string') { if (item.text) parts.push(item.text); return }
    if (item.type === 'image') {
      const source = objectOf(item.source)
      const media = textOf(source?.media_type) ?? textOf(source?.mediaType) ?? 'image'
      imageMediaTypes.push(media)
      parts.push(`[图片: ${media}]`)
      return
    }
    if (item.type === 'resource' || item.type === 'resource_link') {
      const resource = objectOf(item.resource)
      const uri = textOf(resource?.uri) ?? textOf(item.uri)
      if (uri !== undefined) parts.push(`[资源: ${uri}]`)
      return
    }
    if (typeof item.type === 'string') parts.push(`[${clipped(item.type, 40)}]`)
  }
  if (typeof content === 'string') {
    if (content) parts.push(content)
  } else if (Array.isArray(content)) {
    for (const block of content) pushBlock(block)
  } else {
    const item = objectOf(content)
    if (item?.type === 'text' && typeof item.text === 'string' && item.text) parts.push(item.text)
  }
  return { text: parts.join('\n'), imageMediaTypes }
}

function fallbackOutput(raw: Record<string, unknown> | undefined): string | undefined {
  if (raw === undefined) return undefined
  const pieces: string[] = []
  for (const key of ['stdout', 'stderr']) {
    const value = textOf(raw[key])
    if (value !== undefined) pieces.push(value)
  }
  if (pieces.length > 0) return pieces.join('\n')
  for (const key of ['result', 'output']) {
    const value = textOf(raw[key])
    if (value !== undefined) return value
  }
  return textOf(objectOf(raw.file)?.content)
}

function filePathOf(raw: Record<string, unknown> | undefined, input: Record<string, unknown> | undefined): string | undefined {
  const file = objectOf(raw?.file)
  return textOf(raw?.filePath) ?? textOf(raw?.file_path) ?? textOf(file?.filePath) ?? textOf(file?.file_path)
    ?? textOf(input?.file_path) ?? textOf(input?.filePath) ?? textOf(input?.path)
}

function readRawOutput(raw: Record<string, unknown>): Record<string, unknown> | undefined {
  const out: Record<string, unknown> = {}
  if (typeof raw.type === 'string') out.type = clipped(raw.type, 40)
  if (typeof raw.isImage === 'boolean') out.isImage = raw.isImage
  const file = objectOf(raw.file)
  if (file !== undefined) {
    const meta: Record<string, unknown> = {}
    for (const key of ['filePath', 'numLines', 'startLine', 'totalLines', 'endLine']) {
      const value = file[key]
      if (typeof value === 'string') meta[key] = clipped(value, 500)
      else if (typeof value === 'number' && Number.isFinite(value)) meta[key] = value
    }
    if (Object.keys(meta).length > 0) out.file = meta
  }
  return Object.keys(out).length > 0 ? out : undefined
}

/** Compact structured result per tool; large or private fields are omitted rather than duplicated. */
function rawOutputOf(name: string, raw: Record<string, unknown> | undefined): unknown {
  if (raw === undefined) return undefined
  switch (name) {
    case 'Bash':
    case 'PowerShell':
      return pickRaw(raw, ['stdout', 'stderr', 'interrupted', 'isImage', 'backgroundTaskId', 'exitCode', 'exit_code', 'returnCode', 'signal'])
    case 'Read':
      return readRawOutput(raw)
    case 'Edit':
    case 'MultiEdit':
    case 'NotebookEdit':
      return pickRaw(raw, ['filePath', 'file_path', 'userModified', 'replaceAll', 'type'])
    case 'Write':
      return pickRaw(raw, ['type', 'filePath', 'file_path'])
    case 'Grep':
    case 'Glob':
      return pickRaw(raw, ['filenames', 'numFiles', 'numLines', 'durationMs', 'mode'])
    case 'WebFetch':
      return pickRaw(raw, ['bytes', 'code', 'codeText', 'durationMs', 'url'])
    default:
      return pickRaw(raw, Object.keys(raw).filter(key => !PRIVATE_RAW_KEYS.has(key)))
  }
}

/** Rebuild the old and new text of a Claude structuredPatch, dropping hunk structure and newline notes. */
function reconstructPatch(value: unknown): { oldText: string | null; newText: string } | undefined {
  if (!Array.isArray(value)) return undefined
  let oldText = ''
  let newText = ''
  let changed = false
  const limit = DIFF_CLIP * 2
  for (const hunk of value.slice(0, 40)) {
    const lines = objectOf(hunk)?.lines
    if (!Array.isArray(lines)) continue
    for (const line of lines) {
      if (typeof line !== 'string') continue
      if (line.startsWith('\\')) continue
      if (line.startsWith('+')) { newText += `${line.slice(1)}\n`; changed = true }
      else if (line.startsWith('-')) { oldText += `${line.slice(1)}\n`; changed = true }
      else if (line.startsWith(' ')) { const body = `${line.slice(1)}\n`; oldText += body; newText += body }
      else if (line === '') { oldText += '\n'; newText += '\n' }
      if (oldText.length + newText.length > limit) break
    }
    if (oldText.length + newText.length > limit) break
  }
  if (!changed) return undefined
  return { oldText: oldText.length > 0 ? clipped(oldText, DIFF_CLIP) : null, newText: clipped(newText, DIFF_CLIP) }
}

function diffOf(name: string, input: Record<string, unknown> | undefined, raw: Record<string, unknown> | undefined): HarnessEngineToolDiff[] | undefined {
  const path = filePathOf(raw, input) ?? ''
  if (name === 'Edit' || name === 'MultiEdit' || name === 'NotebookEdit') {
    if (name === 'MultiEdit' && Array.isArray(input?.edits)) {
      const diffs: HarnessEngineToolDiff[] = []
      for (const edit of input.edits.slice(0, DIFF_LIMIT)) {
        const entry = objectOf(edit)
        const oldText = textOf(entry?.old_string)
        const newText = typeof entry?.new_string === 'string' ? entry.new_string : undefined
        if (oldText === undefined || newText === undefined) continue
        diffs.push({ path, oldText: clipped(oldText, DIFF_CLIP), newText: clipped(newText, DIFF_CLIP) })
      }
      if (diffs.length > 0) return diffs
    }
    const patched = reconstructPatch(raw?.structuredPatch)
    if (patched !== undefined) return [{ path, ...patched }]
    const oldText = textOf(raw?.oldString) ?? textOf(input?.old_string)
    const newText = typeof raw?.newString === 'string' ? raw.newString : typeof input?.new_string === 'string' ? input.new_string : undefined
    if (oldText !== undefined && newText !== undefined) {
      return [{ path, oldText: clipped(oldText, DIFF_CLIP), newText: clipped(newText, DIFF_CLIP) }]
    }
    return undefined
  }
  if (name === 'Write') {
    const patched = reconstructPatch(raw?.structuredPatch)
    if (patched !== undefined && patched.newText.length > 0) return [{ path, ...patched }]
    const newText = typeof raw?.content === 'string' ? raw.content : typeof input?.content === 'string' ? input.content : undefined
    if (newText === undefined) return undefined
    const original = typeof raw?.originalFile === 'string' ? clipped(raw.originalFile, DIFF_CLIP) : null
    return [{ path, oldText: original, newText: clipped(newText, DIFF_CLIP) }]
  }
  const patched = reconstructPatch(raw?.structuredPatch)
  return patched === undefined ? undefined : [{ path, ...patched }]
}

function locationsOf(name: string, input: Record<string, unknown> | undefined, raw: Record<string, unknown> | undefined): HarnessEngineToolLocation[] | undefined {
  const filenames = raw?.filenames
  if (Array.isArray(filenames)) {
    const paths = filenames.filter((value): value is string => typeof value === 'string' && value.length > 0).slice(0, 40)
    if (paths.length > 0) return paths.map(entry => ({ path: clipped(entry, 500) }))
  }
  const fileTool = name === 'Read' || name === 'Edit' || name === 'MultiEdit' || name === 'Write' || name === 'NotebookEdit'
  const path = fileTool ? filePathOf(raw, input) : undefined
  if (path === undefined) return undefined
  let line: number | undefined
  if (name === 'Read') {
    for (const value of [objectOf(raw?.file)?.startLine, raw?.startLine, raw?.start_line, raw?.line]) {
      if (typeof value === 'number' && Number.isFinite(value) && value > 0) { line = Math.trunc(value); break }
    }
  }
  return [{ path: clipped(path, 500), ...line === undefined ? {} : { line } }]
}

/** Engine tool name to a card category; only terminal-style tools fall back to execute. */
function toolKindOf(name: string): string {
  if (name.startsWith('mcp__')) return 'mcp'
  switch (name) {
    case 'Read': return 'read'
    case 'Edit':
    case 'Write':
    case 'MultiEdit':
    case 'NotebookEdit': return 'edit'
    case 'Grep':
    case 'Glob': return 'search'
    case 'WebFetch':
    case 'WebSearch': return 'web'
    case 'Agent':
    case 'Task': return 'tool'
    default: return 'execute'
  }
}

function toolStart(name: string, rawInput: unknown): { tool: ActiveTool; detail: HarnessEngineToolDetail } {
  const agent = PRIVATE_AGENT_TOOLS.has(name)
  const input: unknown = agent ? safeAgentInput(rawInput) : rawInput === undefined ? {} : rawInput
  const description = agent ? undefined : textOf(objectOf(input)?.description)
  const clippedDescription = description === undefined ? undefined : clipped(description, DESCRIPTION_CLIP)
  const toolKind = toolKindOf(name)
  const tool: ActiveTool = {
    title: name, toolKind, name, input,
    ...clippedDescription === undefined ? {} : { description: clippedDescription },
  }
  const detail: HarnessEngineToolDetail = {
    name, input,
    ...clippedDescription === undefined ? {} : { description: clippedDescription },
  }
  return { tool, detail }
}

/** Combine the accumulated tool_use snapshot with one tool_result; name and input are always repeated. */
function toolResultDetail(tool: ActiveTool, block: Record<string, unknown>, raw: Record<string, unknown> | undefined): HarnessEngineToolDetail {
  const failed = block.is_error === true
  const detail: { -readonly [K in keyof HarnessEngineToolDetail]?: HarnessEngineToolDetail[K] } = { name: tool.name, input: tool.input }
  if (tool.description !== undefined) detail.description = tool.description
  if (PRIVATE_AGENT_TOOLS.has(tool.name)) {
    if (failed) detail.error = '子代理执行失败'
    const agentRaw = raw === undefined ? undefined : agentRawOutput(raw)
    if (agentRaw !== undefined) detail.rawOutput = agentRaw
    return detail
  }
  const content = toolResultText(block.content)
  const rawOutput = rawOutputOf(tool.name, raw)
  if (rawOutput !== undefined) detail.rawOutput = rawOutput
  const output = content.text.length > 0 ? content.text : fallbackOutput(raw)
  if (output !== undefined && output.length > 0) detail.output = output
  const exitCode = exitCodeOf(raw)
  if (exitCode !== undefined) detail.exitCode = exitCode
  const signal = textOf(raw?.signal) ?? textOf(raw?.signalName)
  if (signal !== undefined) detail.signal = clipped(signal, 80)
  const input = objectOf(tool.input)
  // A failed file tool never applied its request or patch, so no diff or line-change stats are shown.
  if (!failed) {
    const diffs = diffOf(tool.name, input, raw)
    if (diffs !== undefined && diffs.length > 0) detail.diffs = diffs
  }
  const locations = locationsOf(tool.name, input, raw)
  if (locations !== undefined && locations.length > 0) detail.locations = locations
  if (failed) {
    const structuredError = textOf(raw?.error) ?? textOf(raw?.message) ?? textOf(raw?.stderr)
    detail.error = firstLine(content.text, ERROR_CLIP) ?? firstLine(structuredError, ERROR_CLIP) ?? '工具执行失败'
  }
  return detail
}

function sameJson(left: unknown, right: unknown): boolean {
  try {
    return JSON.stringify(left) === JSON.stringify(right)
  } catch {
    return false
  }
}

function activityLabel(value: unknown): string | undefined {
  const text = textOf(value)?.trim()
  return text && /^[\p{L}\p{N}_.:/-]{1,64}$/u.test(text) ? text : undefined
}

function modelName(value: unknown): string | undefined {
  const text = textOf(value)?.trim()
  return text && /^[\p{L}\p{N}_.:/@[\]-]{1,120}$/u.test(text) ? text : undefined
}

interface AgentTask {
  call: string | undefined
  name: string | undefined
  /** Lifecycle default: background tasks survive a turn boundary, others stop with it. */
  background: boolean
  /** Real run_in_background/is_backgrounded value the engine supplied, when any. */
  reportedBackground?: boolean
  status: Subagent['status']
  role?: string
  model?: string
  startedAt: number
  finishedAt?: number
  reportedDurationMs?: number
  tokens?: number
  parentId?: string
  lastActivity?: string
  /** The child's task text, held until its stable identity is known; it never enters the parent. */
  pendingPrompt?: string
  /** Whether the read-only child log already received its `start` event. */
  announced?: boolean
  /** This flight forwarded the child's own text over the sidechain; launch/notification text must not repeat it. */
  forwardedText?: boolean
  /** This flight already emitted a fallback final answer from its launch result or notification. */
  answered?: boolean
  /** The launching tool_result arrived; background completion notifications are final from here on. */
  launchResolved?: boolean
  /** A terminal notification arrived before its launching tool_result; the flight ends after that result or at teardown. */
  pendingTerminal?: 'completed' | 'failed' | 'stopped'
  /** The child's own tool calls still awaiting results, keyed by their tool_use id. */
  readonly childTools: Map<string, ActiveTool>
}

const RECENT_LIMIT = 8

function agentName(value: unknown): string | undefined {
  const name = textOf(value)?.trim()
  return name && /^[\p{L}\p{N}_.: -]{1,64}$/u.test(name) ? name : undefined
}

function finished(status: Subagent['status']): boolean {
  return status === 'completed' || status === 'failed' || status === 'stopped'
}

/** Claude reports a tool use before assigning a task id. The tracker owns the subagent identity:
 * status metadata feeds the parent panel, while prompts, reasoning, words, and tool activity of a
 * child travel only to its read-only child session, never into parent events, cards, or logs. */
class ClaudeSubagents {
  private readonly tasks = new Map<string, AgentTask>()

  constructor(private readonly sink: (event: HarnessSubagentSessionEvent) => void) {}

  snapshot(): Subagent[] {
    const active: Subagent[] = []
    const recent: Subagent[] = []
    for (const [id, task] of this.tasks) {
      const settled = finished(task.status)
      let durationMs: number | undefined
      if (settled) {
        const derived = task.finishedAt === undefined ? undefined : task.finishedAt - task.startedAt
        const value = task.reportedDurationMs ?? derived
        if (value !== undefined && Number.isFinite(value) && value >= 0) durationMs = value
      }
      const entry: Subagent = {
        id,
        ...task.name === undefined ? {} : { name: task.name },
        status: task.status,
        ...task.role === undefined ? {} : { role: task.role },
        ...task.model === undefined ? {} : { model: task.model },
        startedAt: task.startedAt,
        ...task.finishedAt === undefined ? {} : { finishedAt: task.finishedAt },
        ...durationMs === undefined ? {} : { durationMs },
        ...task.tokens === undefined ? {} : { tokens: task.tokens },
        ...task.parentId === undefined ? {} : { parentId: task.parentId },
        ...task.status === 'running' && task.lastActivity !== undefined ? { lastActivity: task.lastActivity } : {},
        ...task.reportedBackground === undefined ? {} : { background: task.reportedBackground },
      }
      const entries = settled ? recent : active
      entries.push(entry)
    }
    return [...active, ...recent]
  }

  private finish(id: string, task: AgentTask, status: 'completed' | 'failed' | 'stopped'): void {
    if (finished(task.status)) return
    task.status = status
    task.finishedAt = Date.now()
    delete task.lastActivity
    delete task.pendingTerminal
    this.fire(task, id, {
      kind: 'end', subagentId: id, status,
      finishedAt: task.finishedAt,
      ...task.tokens === undefined ? {} : { tokens: task.tokens },
    })
    this.tasks.delete(id)
    this.tasks.set(id, task)
    if (this.tasks.size > RECENT_LIMIT) {
      const recent = [...this.tasks].filter(([, value]) => finished(value.status))
      if (recent.length > RECENT_LIMIT) this.tasks.delete(recent[0]![0])
    }
  }

  /** Emit a fallback final answer once per flight, and never beside text the child already forwarded. */
  private answer(id: string, task: AgentTask, text: string): void {
    if (text.length === 0 || task.forwardedText === true || task.answered === true) return
    task.answered = true
    this.fire(task, id, { kind: 'text', subagentId: id, text: clipped(text, CHILD_TEXT_CLIP), phase: 'answer' })
  }

  endTurn(): void {
    for (const [id, task] of [...this.tasks]) {
      if (finished(task.status)) continue
      // A terminal notification already proved how this flight ended; only its launch result was pending.
      if (task.pendingTerminal !== undefined) {
        this.finish(id, task, task.pendingTerminal)
        continue
      }
      const unconfirmed = task.status === 'starting' && id === task.call
      // Background tasks survive a turn boundary; they are closed when the process is disposed or gone.
      if (!task.background || unconfirmed) this.finish(id, task, 'stopped')
    }
  }

  /** Close every still-active flight when the process is released or gone: proven terminals keep their status. */
  close(): void {
    for (const [id, task] of [...this.tasks]) {
      if (finished(task.status)) continue
      this.finish(id, task, task.pendingTerminal ?? 'stopped')
    }
  }

  private byCall(call: string): [string, AgentTask] | undefined {
    for (const entry of this.tasks) if (entry[1].call === call) return entry
    return undefined
  }

  /** The task keyed by an engine task id, or still by its launching tool call. */
  private locate(call: string): [string, AgentTask] | undefined {
    const direct = this.tasks.get(call)
    if (direct !== undefined) return [call, direct]
    return this.byCall(call)
  }

  /** Emit one child event, announcing `start` and the held prompt before the first content. */
  private fire(task: AgentTask, id: string, event: HarnessSubagentSessionEvent): void {
    if (!task.announced) {
      task.announced = true
      this.sink({
        kind: 'start', subagentId: id, startedAt: task.startedAt,
        ...task.name === undefined ? {} : { name: task.name },
        ...task.role === undefined ? {} : { role: task.role },
        ...task.model === undefined ? {} : { model: task.model },
      })
    }
    if (event.kind !== 'prompt' && task.pendingPrompt !== undefined) {
      const prompt = task.pendingPrompt
      delete task.pendingPrompt
      this.sink({ kind: 'prompt', subagentId: id, text: prompt })
    }
    this.sink(event)
  }

  /** Read only safe metadata fields (role, model, usage, activity label) from a lifecycle message. */
  private meta(task: AgentTask, message: Record<string, unknown>): void {
    const role = agentName(message.subagent_type) ?? agentName(message.agentType) ?? agentName(message.agent_type)
    if (role !== undefined) task.role = role
    const model = modelName(message.model)
    if (model !== undefined) task.model = model
    const parent = textOf(message.parent_agent_id) ?? textOf(message.parent_task_id) ?? textOf(message.parentId) ?? textOf(message.parent_id)
    if (parent !== undefined && parent !== task.call) task.parentId = clipped(parent, 120)
    const activity = activityLabel(message.last_tool_name) ?? activityLabel(message.lastToolName)
      ?? activityLabel(message.last_activity) ?? activityLabel(message.lastActivity)
    if (activity !== undefined) task.lastActivity = activity
  }

  private usage(task: AgentTask, source: Record<string, unknown> | undefined): void {
    if (source === undefined) return
    const usage = objectOf(source.usage)
    const tokens = countField(usage, ['total_tokens', 'totalTokens', 'tokens', 'total'])
      ?? countField(source, ['total_tokens', 'totalTokens', 'tokens'])
    if (tokens !== undefined) task.tokens = tokens
    const duration = numericField(usage, ['duration_ms', 'durationMs', 'duration'])
      ?? numericField(source, ['duration_ms', 'durationMs', 'totalDurationMs'])
    if (duration !== undefined && duration >= 0) task.reportedDurationMs = duration
  }

  /** One of the child's own messages (`parent_tool_use_id` set): words, reasoning, and tool calls
   * flow only to its read-only child session; the serving model and activity label stay as the
   * parent-visible metadata. Nothing from the sidechain reaches the parent body. */
  sidechain(call: string | undefined, message: Record<string, unknown>): void {
    if (call === undefined) return
    const located = this.locate(call)
    if (located === undefined) return
    const [id, task] = located
    // Late sidechain traffic of an ended flight never reopens or pollutes a later flight.
    if (finished(task.status)) return
    const assistant = objectOf(message.message)
    const model = modelName(assistant?.model)
    if (model !== undefined) task.model = model
    const content = assistant?.content
    if (!Array.isArray(content)) return
    for (const block of content) {
      const item = objectOf(block)
      if (item === undefined) continue
      if (item.type === 'text') {
        const text = textOf(item.text)
        if (text !== undefined) {
          task.forwardedText = true
          this.fire(task, id, { kind: 'text', subagentId: id, text: clipped(text, CHILD_TEXT_CLIP) })
        }
      } else if (item.type === 'thinking' || item.type === 'reasoning') {
        const text = textOf(item.thinking) ?? textOf(item.text)
        if (text !== undefined) this.fire(task, id, { kind: 'reasoning', subagentId: id, text: clipped(text, CHILD_TEXT_CLIP) })
      } else if (item.type === 'tool_use') {
        const callId = textOf(item.id)
        if (callId === undefined) continue
        const name = textOf(item.name) ?? 'tool'
        const activity = activityLabel(name)
        if (activity !== undefined) task.lastActivity = activity
        const { tool, detail } = toolStart(name, item.input)
        task.childTools.set(callId, tool)
        this.fire(task, id, {
          kind: 'tool', subagentId: id, callId, status: 'in_progress',
          title: tool.title, toolKind: tool.toolKind, detail,
        })
      }
    }
  }

  /** One of the child's own tool results; only a call whose tool_use was seen settles a card. */
  sidechainResult(call: string | undefined, message: Record<string, unknown>): void {
    if (call === undefined) return
    const located = this.locate(call)
    if (located === undefined) return
    const [id, task] = located
    if (finished(task.status)) return
    const content = objectOf(message.message)?.content
    if (!Array.isArray(content)) return
    const blocks = content
      .map(block => objectOf(block))
      .filter((item): item is Record<string, unknown> => item?.type === 'tool_result' && typeof item.tool_use_id === 'string')
    const structured = blocks.length === 1 ? objectOf(message.tool_use_result) : undefined
    for (const item of blocks) {
      const callId = item.tool_use_id as string
      const tool = task.childTools.get(callId)
      if (tool === undefined) continue
      task.childTools.delete(callId)
      const failed = item.is_error === true
      this.fire(task, id, {
        kind: 'tool', subagentId: id, callId, status: failed ? 'failed' : 'completed',
        title: tool.title, toolKind: tool.toolKind,
        detail: toolResultDetail(tool, item, structured),
      })
    }
  }

  start(call: string, input: Record<string, unknown> | undefined): void {
    const name = agentName(input?.name) ?? agentName(input?.subagent_type)
    const role = agentName(input?.subagent_type) ?? agentName(input?.agent_type)
    const model = modelName(input?.model)
    const reported = typeof input?.run_in_background === 'boolean' ? input.run_in_background : undefined
    const existing = this.byCall(call)
    if (existing && !finished(existing[1].status)) {
      if (name) existing[1].name = name
      if (existing[1].role === undefined && role !== undefined) existing[1].role = role
      if (existing[1].model === undefined && model !== undefined) existing[1].model = model
      if (reported !== undefined) { existing[1].background = reported; existing[1].reportedBackground = reported }
      return
    }
    // The child's task text waits for its stable identity; it travels only to the child's own log.
    const prompt = clipped(textOf(input?.prompt) ?? textOf(input?.description) ?? '', CHILD_TEXT_CLIP)
    this.tasks.set(call, {
      call, name, background: reported === true, status: 'starting', startedAt: Date.now(),
      childTools: new Map(),
      ...prompt.length > 0 ? { pendingPrompt: prompt } : {},
      ...role === undefined ? {} : { role },
      ...model === undefined ? {} : { model },
      ...reported === undefined ? {} : { reportedBackground: reported },
    })
  }

  /** Settle one child's launching call. `answer` is the child's final report text, when settled. */
  result(call: string, failed: boolean, result: Record<string, unknown> | undefined, answer = ''): void {
    const entry = this.locate(call)
    if (!entry || finished(entry[1].status)) return
    const [id, task] = entry
    this.usage(task, result)
    task.launchResolved = true
    if (failed) {
      this.finish(id, task, 'failed')
      return
    }
    if (result?.status === 'async_launched') {
      task.background = true
      task.reportedBackground = true
      task.status = 'running'
      const agentId = textOf(result.agentId)
      if (id === call && agentId) {
        this.tasks.delete(id)
        this.tasks.set(agentId, task)
      }
      return
    }
    if (task.pendingTerminal !== undefined || result?.status === 'completed' || !task.background) {
      // A terminal notification that arrived before this launching result only settles here. Its status
      // wins over the launch's generic success, and the launch text is the fallback final report.
      const status = task.pendingTerminal ?? 'completed'
      if (status === 'completed') this.answer(id, task, answer)
      this.finish(id, task, status)
      return
    }
    if (task.status === 'starting') task.status = 'running'
  }

  system(id: string, message: Record<string, unknown>): void {
    const call = textOf(message.tool_use_id)
    const prior = call === undefined ? undefined : this.byCall(call)
    const existing = this.tasks.get(id)
    const known = existing ?? prior?.[1]
    if (message.ambient === true || message.skip_transcript === true) {
      if (prior) this.tasks.delete(prior[0])
      this.tasks.delete(id)
      return
    }
    if (message.subtype === 'task_started' || message.subtype === 'task_progress') {
      const name = agentName(message.subagent_type)
      if (message.task_type !== 'local_agent' && (message.task_type !== undefined || (!known && !name))) return
      if (message.subtype === 'task_progress' && (!known || finished(known.status))) return
      let entry: AgentTask
      if (message.subtype === 'task_started') {
        // A launching call seen in the parent's assistant message owns this run's fresh state
        // (prompt, flags, child tools). A finished entry with the same stable task id is only history.
        const launching = prior !== undefined && prior[1] !== existing && !finished(prior[1].status) ? prior[1] : undefined
        if (launching !== undefined) {
          entry = launching
          if (existing !== undefined) {
            if (!finished(existing.status)) this.finish(id, existing, 'stopped')
            if (entry.name === undefined && existing.name !== undefined) entry.name = existing.name
            if (entry.role === undefined && existing.role !== undefined) entry.role = existing.role
            if (entry.model === undefined && existing.model !== undefined) entry.model = existing.model
            if (entry.parentId === undefined && existing.parentId !== undefined) entry.parentId = existing.parentId
          }
        } else if (existing !== undefined && !finished(existing.status)) {
          // Repeated start/progress for the flight already running under this id.
          entry = existing
        } else {
          // No fresh launching call (an engine-started or externally resumed task): new run state,
          // carrying only the stable identity metadata of its previous flight.
          entry = {
            call: undefined, name: undefined, background: true, status: 'running',
            startedAt: Date.now(), childTools: new Map(),
          }
          const identity = existing ?? prior?.[1]
          if (identity !== undefined) {
            if (identity.name !== undefined) entry.name = identity.name
            if (identity.role !== undefined) entry.role = identity.role
            if (identity.model !== undefined) entry.model = identity.model
            if (identity.parentId !== undefined) entry.parentId = identity.parentId
          }
        }
      } else {
        // task_progress only annotates a known running flight.
        entry = existing !== undefined && !finished(existing.status) ? existing : prior![1]
      }
      if (call !== undefined) entry.call = call
      if (entry.name === undefined && name !== undefined) entry.name = name
      if (typeof message.is_backgrounded === 'boolean') {
        entry.background = message.is_backgrounded
        entry.reportedBackground = message.is_backgrounded
      }
      entry.status = 'running'
      this.meta(entry, message)
      this.usage(entry, message)
      if (prior !== undefined && prior[0] !== id && prior[1] === entry) this.tasks.delete(prior[0])
      this.tasks.set(id, entry)
      // The task id is the stable child identity: release the held prompt under it, which also
      // emits this flight's `start` on the same child session for a resumed run.
      if (message.subtype === 'task_started' && entry.pendingPrompt !== undefined) {
        const prompt = entry.pendingPrompt
        delete entry.pendingPrompt
        this.fire(entry, id, { kind: 'prompt', subagentId: id, text: prompt })
      }
      return
    }
    const task = existing ?? prior?.[1]
    if (!task || finished(task.status)) return
    const patch = message.subtype === 'task_updated' ? objectOf(message.patch) : undefined
    const flag = typeof patch?.is_backgrounded === 'boolean' ? patch.is_backgrounded
      : typeof message.is_backgrounded === 'boolean' ? message.is_backgrounded : undefined
    if (flag !== undefined) { task.background = flag; task.reportedBackground = flag }
    this.meta(task, patch ?? {})
    this.meta(task, message)
    this.usage(task, patch)
    this.usage(task, message)
    const status = message.subtype === 'task_notification' ? message.status : patch?.status
    if (prior && prior[0] !== id && prior[1] === task) {
      this.tasks.delete(prior[0])
      this.tasks.set(id, task)
    }
    // A notification with waiting_on_agents reports a finished turn, not a finished child:
    // the wait is over at the task's next task_started, task_notification, or killed update.
    if (status === 'completed' && message.waiting_on_agents === true) task.status = 'running'
    else if (status === 'completed' || status === 'failed' || status === 'stopped') {
      // The notification's result is the child's final report only as a fallback when its own words
      // were never forwarded, and at most once for this flight.
      const answer = status === 'completed' ? textOf(message.result) ?? '' : ''
      if (answer.length > 0) {
        this.answer(id, task, answer)
        this.finish(id, task, status)
        return
      }
      // Without a report, a launching tool_result may still be on its way with the child's answer.
      // When the launch already settled (a background task), this notification itself is final.
      if (task.launchResolved === true) this.finish(id, task, status)
      else task.pendingTerminal = status
    }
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
      observeSubagentSessions: listener => session.observeSubagentSessions(listener),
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
  readonly subagents = new ClaudeSubagents(event => this.dispatchSubagentEvent(event))
  private readonly subagentListeners = new Set<(event: HarnessSubagentSessionEvent) => void>()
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

  /**
   * Subscribe to the read-only transcript events of this conversation's subagents. The host writes
   * them only to each child Session's own durable log; a broken sink never breaks the engine stream.
   */
  observeSubagentSessions(listener: (event: HarnessSubagentSessionEvent) => void): () => void {
    this.subagentListeners.add(listener)
    return () => { this.subagentListeners.delete(listener) }
  }

  private dispatchSubagentEvent(event: HarnessSubagentSessionEvent): void {
    for (const listener of this.subagentListeners) {
      try { listener(event) } catch { /* one broken child log must not break the stream */ }
    }
  }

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
      // The child process is gone: no background subagent can still be running under it.
      this.subagents.close()
      const turn = this.active
      if (turn !== undefined) {
        // The process ended the turn before any result: keep every held word as its interrupted prefix.
        this.settleNarrative(turn, false)
        turn.done.resolve(this.closedOutcome(turn.request))
      }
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
      // forwardSubagentText is the CLI's initialize member for forwarding subagent text and
      // thinking as parent_tool_use_id messages. The argv flag carries the same request for CLI
      // launches whose profile kept the flag; declaring it here also covers SDK-style startups.
      request: { subtype: 'initialize', protocolVersion: '1.0', forwardSubagentText: true },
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
      // Cancellation is observable before the grace timer and before any result arrives: release
      // what the turn already produced while the host can still attach it to the interrupted step.
      if (this.active !== undefined) this.settleNarrative(this.active, false)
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
      this.active = { request, done, meter: undefined, closedMeterId: undefined, sawText: false, streamed: new Map(), streamBlocks: new Set(), tools: new Map(), streamTools: new Map(), held: [] }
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
      // The cancellation grace elapsed: release the held prefix before the process is torn down.
      if (this.active !== undefined) this.settleNarrative(this.active, false)
      await this.close()
      return { kind: 'cancelled' }
    } finally {
      // Safety net for every failure path: nothing held may be dropped before the terminal outcome.
      if (this.active !== undefined) {
        this.settleNarrative(this.active, false)
        this.endRequest(this.active)
      }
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
      // Close still-running background subagents before the transport (and their stdin) goes away.
      this.subagents.close()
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

  /**
   * Emit one completed internal request. A no-op outside an observed request, except a proven
   * tool_use boundary, which is emitted even when the request had no usage or first-token sample.
   */
  private endRequest(turn: ActiveTurn, completedAt = Date.now(), closed = false): void {
    const meter = turn.meter
    if (meter === undefined) {
      if (closed) turn.request.emit({ kind: 'step', completedAt, closed: true })
      return
    }
    turn.meter = undefined
    turn.closedMeterId = meter.messageId ?? ''
    // An acknowledged message_start that produced neither a token nor usage is not a completed request.
    if (meter.firstTokenAt === undefined && meter.usage === undefined && !closed) return
    turn.request.emit({
      kind: 'step', completedAt,
      ...meter.startedAt === undefined ? {} : { startedAt: meter.startedAt },
      ...meter.firstTokenAt === undefined ? {} : { firstTokenAt: meter.firstTokenAt },
      ...meter.usage === undefined ? {} : { usage: meter.usage },
      ...closed ? { closed: true } : {},
    })
  }

  /** End a request proven complete by a tool_use response: every text, reasoning, and tool block was emitted. */
  private closeStepBoundary(turn: ActiveTurn, state: MessageState): void {
    if (!state.toolUse || state.boundarySent === true) return
    state.boundarySent = true
    this.endRequest(turn, Date.now(), true)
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
    // A background child keeps talking after its launching turn ended, so its sidechain
    // messages route even while no turn is active. The child's own words and calls stay in
    // its sidechain; only safe metadata reaches the tracker, never the parent body.
    if (message.parent_tool_use_id != null && (type === 'assistant' || type === 'user')) {
      if (type === 'assistant') this.subagents.sidechain(textOf(message.parent_tool_use_id), message)
      else this.subagents.sidechainResult(textOf(message.parent_tool_use_id), message)
      return
    }
    const turn = this.active
    if (turn === undefined) return
    if (type === 'stream_event') {
      // Sidechain deltas are the child's partial output; nothing in them is safe metadata.
      if (message.parent_tool_use_id != null) return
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
        const state = turn.message
        const toolBoundary = state?.stopReason === 'tool_use' && turn.streamTools.size === 0
        if (toolBoundary && state !== undefined) state.boundarySent = true
        this.endRequest(turn, Date.now(), toolBoundary)
      } else if (event?.type === 'content_block_start') {
        if (objectOf(event.content_block)?.type === 'tool_use') this.markFirstToken(turn)
      } else if (event?.type === 'content_block_delta') {
        const delta = objectOf(event.delta)
        if (delta?.type === 'input_json_delta' && textOf(delta.partial_json) !== undefined) this.markFirstToken(turn)
      }
      this.onStream(turn, message.event)
      return
    }
    if (type === 'assistant') {
      const assistant = objectOf(message.message)
      if (assistant?.model !== '<synthetic>') {
        this.prepareAssistantRequest(turn, assistant)
        this.sampleUsage(turn, objectOf(assistant?.usage), textOf(assistant?.model))
      } else {
        this.endRequest(turn)
      }
      this.onAssistant(turn, message.message)
      return
    }
    if (type === 'user') {
      const content = objectOf(message.message)?.content
      if (Array.isArray(content)) {
        const results = content
          .map(block => objectOf(block))
          .filter((item): item is Record<string, unknown> => item?.type === 'tool_result' && typeof item.tool_use_id === 'string')
        // One structured result belongs to the single tool_result of its user message.
        const structured = results.length === 1 ? objectOf(message.tool_use_result) : undefined
        for (const item of results) {
          const callId = item.tool_use_id as string
          const failed = item.is_error === true
          const tool = turn.tools.get(callId)
          if (tool) {
            turn.request.emit({
              kind: 'tool', title: tool.title, toolKind: tool.toolKind, callId,
              status: failed ? 'failed' : 'completed',
              detail: toolResultDetail(tool, item, structured),
            })
            turn.tools.delete(callId)
          }
          this.shellCalls.delete(callId)
          // Only an Agent/Task call settles a tracked child; the result text is that child's reply.
          this.subagents.result(callId, failed, structured, failed ? '' : toolResultText(item.content).text)
        }
        // Words Claude wrote around a settled call continue the parent body in order.
        this.releaseNarration(turn)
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
      turn.streamTools.clear()
      this.startMessage(turn, textOf(objectOf(record.message)?.id), 'stream', true)
    }
    if (record?.type === 'message_delta') {
      const stop = textOf(objectOf(record.delta)?.stop_reason)
      const state = turn.message
      if (stop !== undefined && state !== undefined) state.stopReason = stop
      return
    }
    if (record?.type === 'message_stop') {
      this.finishStreamMessage(turn)
      return
    }
    const streamIndex = typeof record?.index === 'number' ? record.index : undefined
    if (record?.type === 'content_block_start' && streamIndex !== undefined) {
      const block = objectOf(record.content_block)
      if (block?.type === 'tool_use') {
        // A tool_use block in this model message proves all text it carries is narration.
        this.markToolUse(turn, this.proseState(turn))
        turn.streamTools.set(streamIndex, {
          id: textOf(block.id), name: textOf(block.name) ?? 'tool', initial: block.input, json: '',
        })
      }
      return
    }
    const delta = objectOf(record?.delta)
    if (record?.type === 'content_block_delta' && streamIndex !== undefined && delta?.type === 'input_json_delta') {
      const pending = turn.streamTools.get(streamIndex)
      const partial = delta.partial_json
      if (pending !== undefined && typeof partial === 'string') pending.json += partial
      return
    }
    if (record?.type === 'content_block_stop' && streamIndex !== undefined) {
      const pending = turn.streamTools.get(streamIndex)
      if (pending === undefined) return
      turn.streamTools.delete(streamIndex)
      // Without a streamed id the completed assistant snapshot records the call.
      if (pending.id === undefined || turn.tools.has(pending.id)) return
      let input = pending.initial
      if (pending.json.trim().length > 0) {
        try { input = JSON.parse(pending.json) } catch { /* the assistant snapshot carries the canonical input */ }
      }
      this.recordToolUse(turn, pending.id, pending.name, input)
      return
    }
    if (record?.type !== 'content_block_delta' || delta === undefined) return
    const index = typeof record?.index === 'number' ? record.index : '*'
    if (delta.type === 'text_delta') {
      const text = textOf(delta.text)
      if (text === undefined) return
      this.markFirstToken(turn)
      turn.sawText = true
      this.markStreamed(turn, 'text', index)
      this.emitText(turn, this.proseState(turn), text)
      return
    }
    if (delta.type === 'thinking_delta') {
      const text = textOf(delta.thinking) ?? textOf(delta.text)
      if (text === undefined) return
      this.markFirstToken(turn)
      this.markStreamed(turn, 'reasoning', index)
      this.emitReasoning(turn, text)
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

  /** Open a new parent model message; unresolved prose of the previous one was not the trailing answer. */
  private startMessage(turn: ActiveTurn, id: string | undefined, kind: MessageState['kind'], streaming: boolean): MessageState {
    const previous = turn.message
    if (previous !== undefined) {
      previous.streaming = false
      if (previous.phase === undefined) this.resolveMessage(turn, previous, 'commentary')
    }
    const next: MessageState = { id, kind, streaming, sealed: false, toolUse: false, pending: [] }
    turn.message = next
    return next
  }

  /** The model message currently receiving stream deltas, opened as a loose message when message_start was omitted. */
  private proseState(turn: ActiveTurn): MessageState {
    const current = turn.message
    if (current !== undefined && (current.kind === 'stream' || (current.kind === 'loose' && !current.sealed))) return current
    return this.startMessage(turn, undefined, 'loose', false)
  }

  /** Pick the model message an assistant snapshot belongs to; a standalone snapshot is one complete message. */
  private snapshotState(turn: ActiveTurn, id: string | undefined, hasToolUse: boolean): MessageState {
    const current = turn.message
    const attached = current !== undefined && (
      current.kind === 'stream'
        ? id === undefined || current.id === undefined || id === current.id
        : current.kind === 'loose' && !current.sealed && (id === undefined || current.id === undefined || id === current.id)
    )
    let state: MessageState
    if (attached) {
      state = current
      if (state.id === undefined && id !== undefined) state.id = id
    } else {
      state = this.startMessage(turn, id, 'snapshot', false)
      state.sealed = true
    }
    if (hasToolUse) this.markToolUse(turn, state)
    // A standalone snapshot carries a whole model response; without a tool_use block it is the reply.
    else if (state.kind === 'snapshot') this.resolveMessage(turn, state, 'answer')
    return state
  }

  /** A tool_use block in this message proves every text block it carries is progress narration. */
  private markToolUse(turn: ActiveTurn, state: MessageState): void {
    state.toolUse = true
    if (state.phase === undefined) this.resolveMessage(turn, state, 'commentary')
  }

  /** Assign a proven phase to a message's pending text and release whatever is now in order. */
  private resolveMessage(turn: ActiveTurn, state: MessageState, phase: TextPhase): void {
    if (state.phase !== undefined) return
    state.phase = phase
    for (const item of state.pending.splice(0)) {
      if (item.resolved) continue
      item.resolved = true
      item.phase = phase
    }
    this.releaseNarration(turn)
  }

  /** A streamed model message ended: without tool_use and a non-final stop reason, its text is the answer. */
  private finishStreamMessage(turn: ActiveTurn): void {
    const state = turn.message
    if (state === undefined || state.kind !== 'stream' || !state.streaming) return
    state.streaming = false
    if (state.phase !== undefined) return
    const stop = state.stopReason
    if (stop !== undefined && stop !== 'end_turn' && stop !== 'stop_sequence') return
    this.resolveMessage(turn, state, 'answer')
  }

  /** Queue parent text until its message's phase is proven, then in order behind any unsettled tool call. */
  private emitText(turn: ActiveTurn, state: MessageState, text: string): void {
    if (text.length === 0) return
    const item: HeldNarration = { kind: 'text', text, blockers: new Set(turn.tools.keys()), resolved: false }
    turn.held.push(item)
    if (state.phase !== undefined) {
      item.resolved = true
      item.phase = state.phase
    } else {
      state.pending.push(item)
    }
    this.releaseNarration(turn)
  }

  /** Reasoning streams as received, or waits in order behind unsettled tools; it is never text or narration. */
  private emitReasoning(turn: ActiveTurn, text: string): void {
    if (text.length === 0) return
    turn.held.push({ kind: 'reasoning', text, blockers: new Set(turn.tools.keys()), resolved: true })
    this.releaseNarration(turn)
  }

  /** Release held narration whose message phase is proven and whose tool calls have all settled, in held order. */
  private releaseNarration(turn: ActiveTurn, all = false): void {
    while (turn.held.length > 0) {
      const item = turn.held[0]!
      if (!all && (!item.resolved || [...item.blockers].some(id => turn.tools.has(id)))) return
      turn.held.shift()
      turn.request.emit({
        kind: item.kind, text: item.text,
        ...item.kind === 'text' && item.phase !== undefined ? { phase: item.phase } : {},
      })
    }
  }

  /**
   * Settle parent narrative before the terminal outcome. A completed turn proves its open trailing
   * text is the answer. A failed, cancelled, or closed turn releases everything already received in
   * order: proven phases stay, while text interrupted before its proof is emitted untagged.
   */
  private settleNarrative(turn: ActiveTurn, completed: boolean): void {
    const state = turn.message
    if (completed) {
      if (state !== undefined && state.phase === undefined) this.resolveMessage(turn, state, 'answer')
    } else if (state !== undefined) {
      // Leave unresolved items unresolved so no phase is claimed, and stop waiting for proof.
      state.pending.length = 0
    }
    this.releaseNarration(turn, true)
  }

  private onAssistant(turn: ActiveTurn, message: unknown): void {
    const record = objectOf(message)
    const content = record?.content
    if (!Array.isArray(content)) return
    const hasToolUse = content.some(block => objectOf(block)?.type === 'tool_use')
    const state = this.snapshotState(turn, textOf(record?.id), hasToolUse)
    for (const block of content) {
      const item = objectOf(block)
      if (item === undefined) continue
      if (item.type === 'text') {
        if (this.consumeStreamed(turn, 'text')) continue
        const text = textOf(item.text)
        if (text !== undefined) {
          turn.sawText = true
          this.emitText(turn, state, text)
        }
      } else if (item.type === 'thinking' || item.type === 'reasoning') {
        if (this.consumeStreamed(turn, 'reasoning')) continue
        const text = textOf(item.thinking) ?? textOf(item.text)
        if (text !== undefined) this.emitReasoning(turn, text)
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
        this.recordToolUse(turn, callId, name, item.input)
      }
    }
    if (state.kind === 'loose') state.sealed = true
    // The assistant snapshot is the whole response: its tool_use blocks prove the request closed
    // even when the CLI sent no message_delta/message_stop for it (older or snapshot-only streams).
    this.closeStepBoundary(turn, state)
  }

  /** Record one tool_use input and emit its in-progress snapshot; a repeated snapshot with the same input is not re-emitted. */
  private recordToolUse(turn: ActiveTurn, callId: string, name: string, rawInput: unknown): void {
    const { tool, detail } = toolStart(name, rawInput)
    const previous = turn.tools.get(callId)
    if (previous !== undefined && sameJson(previous.input, tool.input)) return
    turn.tools.set(callId, tool)
    turn.request.emit({ kind: 'tool', title: tool.title, toolKind: tool.toolKind, callId, status: 'in_progress', detail })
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
      // Cancellation keeps every held word as the interrupted prefix before the turn settles.
      this.settleNarrative(turn, false)
      turn.done.resolve({ kind: 'cancelled' })
      return
    }
    const failed = message.is_error === true || (typeof message.subtype === 'string' && message.subtype.startsWith('error'))
    // The turn is over: held words still belong to the parent body, before the result's own text.
    // A successful result proves any open trailing text is the answer; a failed one claims no phase.
    this.settleNarrative(turn, !failed)
    if (!failed) {
      if (!turn.sawText) {
        const text = textOf(message.result)
        if (text !== undefined) turn.request.emit({ kind: 'text', text, phase: 'answer' })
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
    this.subagents.close()
    if (!this.protocolSettled) {
      this.protocolSettled = true
      this.protocolReady.reject(error)
    }
    const turn = this.active
    if (turn !== undefined) {
      this.settleNarrative(turn, false)
      turn.done.resolve({
        kind: 'failed',
        code: 'HARNESS_ENGINE_TURN_FAILED',
        message: `${this.spec.displayName} ${detailOf(error)}`,
      })
    }
  }
}
