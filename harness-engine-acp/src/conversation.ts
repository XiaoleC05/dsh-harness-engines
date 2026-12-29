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
  type SessionModeState,
  type SessionUpdate,
  type StopReason,
  type ToolCallContent,
  type ToolCallLocation,
  type ToolCallUpdate,
  type Usage,
} from '@agentclientprotocol/sdk'
import { HarnessError } from '@deepseek-ai/dsh-error'
import { z } from 'zod'
import type { TokenUsage } from '@deepseek-ai/dsh-llm/types'
import type {
  HarnessEngineConversation,
  HarnessEngineEvent,
  HarnessEngineOpenRequest,
  HarnessEngineToolDetail,
  HarnessEngineToolDiff,
  HarnessEngineToolLocation,
  HarnessEngineToolStatus,
  HarnessEngineTurnOutcome,
  HarnessEngineTurnRequest,
} from 'dsh-harness'
import type { SubprocessHandle, SubprocessOutcome, SubprocessSpawnSpec } from '@deepseek-ai/dsh-subprocess'
import { AcpTurnNarrative, type AcpNarrativeSegment } from './narrative.ts'
import { AcpSubagents } from './subagent-tracker.ts'
import { KimiWireStats, type WireStepRecord } from './wire-stats.ts'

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

/** Longest first-line failure summary carried in tool detail. */
const MAX_ERROR_SUMMARY_CHARS = 500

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
  readonly discoverModel?: boolean
  /** Receives the agent's advertised `models` catalog from session/new, resume, or load; with `modelsFromAcpConfigOptions`, also the final `{ configOptions }` snapshot after startup model selection. */
  readonly onModels?: (models: unknown) => void
  /** Submit the final startup `configOptions` snapshot to `onModels` for agents that advertise models only as a model config option. */
  readonly modelsFromAcpConfigOptions?: boolean
  /** Read per-request usage and timings from the Kimi CLI wire.jsonl when ACP omits usage and step events. */
  readonly wireStats?: boolean
  /** Override KIMI_CODE_HOME when `wireStats` is enabled (for custom layouts and tests). */
  readonly wireStatsHomeDir?: string
  /** Poll interval in milliseconds for live wireStats step and context updates during a turn; defaults to 500. */
  readonly wirePollIntervalMs?: number
  /** Maximum wait for Kimi background notification cycles to settle before a new prompt; defaults to 30 minutes. */
  readonly wireBackgroundWaitMs?: number
  /** Poll interval while waiting for Kimi background notification cycles to settle; defaults to 100 ms. */
  readonly wireBackgroundPollMs?: number
  /** Treat `session/prompt` `response.usage` as whole-turn billing totals, never single-request context occupancy. */
  readonly cumulativePromptUsage?: boolean
  /** A projection seed that carries usage but does not supersede the model or a confirmed live limit. */
  readonly placeholderContextWindow?: number
  /** Whether a model id is already in the engine's live catalog; an initially unadvertised catalog model may still be requested and is verified by the echoed value. */
  readonly isCatalogModel?: (value: string) => boolean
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
  /** Optional observer for the model selection receipt stages (`accepted`, then `completed`). */
  readonly onModelReceipt?: (receipt: AcpModelSelectionReceipt) => void
}

/** Evidence recorded for one model selection attempt; `upstreamConfirmed` is never inferred from ACP RPC success. */
export interface AcpModelPlan {
  /** `config` means an ACP config option was echoed; `argv` means the value only reached process arguments. */
  readonly transport: 'config' | 'argv'
  readonly modelOptionId?: string
  readonly modelValue?: string
  readonly effortOptionId?: string
  readonly effortValue?: string
}

export interface AcpModelSelectionReceipt {
  readonly provider: string
  readonly requested: { readonly model: string; readonly reasoningEffort?: string }
  /** The validated plan before sending `session/set_config_option`. */
  readonly accepted: AcpModelPlan
  /** Set only after the CLI response (or an allowed argv-only admission) has been checked. */
  readonly completed: AcpModelPlan | null
  /** No ACP config echo can prove the upstream provider used this model. */
  readonly upstreamConfirmed: false
}

/** ACP conversation handle exposing its startup model receipt for diagnostics/tests. */
export interface AcpConversation extends HarnessEngineConversation {
  readonly modelReceipt: AcpModelSelectionReceipt | undefined
}

/** The active turn that receives session updates and permission requests. */
interface ActiveTurn {
  readonly request: HarnessEngineTurnRequest
  costUsd?: number
}

const formSchema = z.object({
  type: z.literal('object').optional(),
  required: z.array(z.string()).nullish(),
  properties: z.record(z.string().min(1), z.object({
    type: z.enum(['string', 'integer', 'number', 'boolean']),
    title: z.string().nullish(), description: z.string().nullish(),
    enum: z.array(z.string().min(1)).nullish(),
    minimum: z.number().nullish(), maximum: z.number().nullish(),
    minLength: z.number().nullish(), maxLength: z.number().nullish(),
    format: z.null().optional(), pattern: z.null().optional(), oneOf: z.null().optional(),
  })),
})

async function askForm(turn: ActiveTurn, message: string, schema: unknown) {
  const result = formSchema.safeParse(schema)
  if (!result.success || !turn.request.ask) return
  const fields = Object.entries(result.data.properties)
  const required = new Set(result.data.required)
  if (!fields.length || fields.length > 32 || [...required].some(id => !Object.hasOwn(result.data.properties, id))) return
  const questions = fields.map(([id, field]) => {
    const options = field.type === 'boolean' ? ['是', '否'] : field.enum
    const question = [message, field.title ?? id, field.description].filter(Boolean).join(' · ')
    return { id, question, ...options?.length ? { options } : {} }
  })
  const answers = await turn.request.ask(questions)
  const content = new Map<string, string | number | boolean>()
  for (const [id, field] of fields) {
    const values = Object.hasOwn(answers, id) ? answers[id] : undefined
    if (!values?.length && !required.has(id)) continue
    if (!values || values.length !== 1 || typeof values[0] !== 'string') return
    const value = values[0]
    if (field.type === 'string') {
      if (field.enum && !field.enum.includes(value) || [...value].length < (field.minLength ?? 0)
        || [...value].length > (field.maxLength ?? Infinity)) return
      content.set(id, value)
    } else if (field.type === 'boolean') {
      if (!['是', '否', 'true', 'false'].includes(value)) return
      content.set(id, value === '是' || value === 'true')
    } else {
      const number = Number(value)
      if (!value.trim() || !Number.isFinite(number) || field.type === 'integer' && !Number.isSafeInteger(number)
        || number < (field.minimum ?? -Infinity) || number > (field.maximum ?? Infinity)) return
      content.set(id, number)
    }
  }
  if (content.size) return Object.fromEntries(content)
}

export function turnUsage(usage: Usage | null | undefined): TokenUsage | undefined {
  if (!usage) return
  const { inputTokens, outputTokens, totalTokens } = usage
  const read = usage.cachedReadTokens ?? 0
  const write = usage.cachedWriteTokens ?? 0
  const thought = usage.thoughtTokens ?? 0
  if (![inputTokens, outputTokens, totalTokens, read, write, thought].every(n => Number.isSafeInteger(n) && n >= 0)) return
  // Some agents split cache and reasoning counts out of the totals.
  const extra = totalTokens - inputTokens - outputTokens
  const cache = read + write
  const separateCache = cache > 0 && (extra === cache || extra === cache + thought)
  const separateThought = extra - (separateCache ? cache : 0)
  if (separateThought !== 0 && separateThought !== thought) return
  const input = inputTokens - (separateCache ? 0 : cache)
  const output = outputTokens + separateThought
  if (input < 0 || thought > output) return
  return {
    inputTokens: input, outputTokens: output, totalTokens,
    cacheReadTokens: read, cacheWriteTokens: write,
    ...usage.thoughtTokens == null ? {} : { reasoningTokens: thought },
  }
}

/**
 * Read token usage from a prompt response. Standard ACP carries `usage`; Grok 2.x puts the same reading under
 * `_meta.usage` (or flat in `_meta`) with `cacheCreationTokens` and `reasoningTokens` names.
 * @param response - settled `session/prompt` response.
 * @returns the provider reading in standard ACP field names, before normalization.
 */
export function promptUsage(response: { readonly usage?: Usage | null; readonly _meta?: unknown }): Usage | undefined {
  return promptUsageReading(response)?.usage
}

function metaRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * Distinguish one model call from a multi-call turn aggregate. The aggregate sums every call's prompt and
 * must never be published as the latest context reading. Besides Grok's `_meta.modelCalls > 1`, ZCode's
 * `turnResult` (`_meta.zcode.usage`) and MiniMax Code's `_meta["minimax-code/turn"]` always sum the whole turn.
 * @param response - settled `session/prompt` response.
 * @returns the provider reading and whether it aggregates several model calls.
 */
export function promptUsageReading(response: { readonly usage?: Usage | null; readonly _meta?: unknown }): { readonly usage: Usage; readonly aggregated: boolean } | undefined {
  if (response.usage != null) {
    const meta = response._meta
    const zcode = metaRecord(meta) ? meta.zcode : undefined
    const nested = metaRecord(meta) && metaRecord(meta.usage) ? meta.usage : undefined
    const calls = nested?.modelCalls ?? (metaRecord(meta) ? meta.modelCalls : undefined)
    const aggregated = (metaRecord(zcode) && metaRecord(zcode.usage)) || (metaRecord(meta) && metaRecord(meta['minimax-code/turn']))
      || (typeof calls === 'number' && Number.isSafeInteger(calls) && calls > 1)
    return { usage: response.usage, aggregated }
  }
  const meta = response._meta
  if (typeof meta !== 'object' || meta === null || Array.isArray(meta)) return undefined
  const nested: unknown = Reflect.get(meta, 'usage')
  const fromNested = typeof nested === 'object' && nested !== null && !Array.isArray(nested)
  const raw: unknown = fromNested ? nested : meta
  if (typeof raw !== 'object' || raw === null) return undefined
  const number = (key: string): number | undefined => {
    const value: unknown = Reflect.get(raw, key)
    return typeof value === 'number' ? value : undefined
  }
  const inputTokens = number('inputTokens')
  const outputTokens = number('outputTokens')
  const totalTokens = number('totalTokens')
  if (inputTokens === undefined || outputTokens === undefined || totalTokens === undefined) return undefined
  const read = number('cachedReadTokens') ?? number('cached_read_tokens')
  const write = number('cachedWriteTokens') ?? number('cacheCreationTokens') ?? number('cached_write_tokens')
  const thought = number('thoughtTokens') ?? number('reasoningTokens')
  const modelCalls = number('modelCalls')
  return {
    aggregated: modelCalls !== undefined && Number.isSafeInteger(modelCalls) && modelCalls > 1,
    usage: {
      inputTokens, outputTokens, totalTokens,
      ...read === undefined ? {} : { cachedReadTokens: read },
      ...write === undefined ? {} : { cachedWriteTokens: write },
      ...thought === undefined ? {} : { thoughtTokens: thought },
    },
  }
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

/** Flatten the selectable string values of a select config option. */
function selectValues(option: SessionConfigOption | undefined): string[] | undefined {
  if (option?.type !== 'select') return undefined
  return option.options.flatMap(item => 'options' in item ? item.options.map(entry => entry.value) : [item.value])
}

/** Whether the snapshot advertises a config option with this id. */
function advertises(options: readonly SessionConfigOption[] | null | undefined, id: string): boolean {
  return Array.isArray(options) && options.some(option => option.id === id)
}

/** Check that an advertised option is a select and offers the exact target value. */
function advertisedIssue(
  options: readonly SessionConfigOption[] | null | undefined,
  id: string,
  value: string,
  isCatalogModel?: (value: string) => boolean,
): string | undefined {
  if (!Array.isArray(options)) return `advertised configOptions are missing; cannot verify option "${id}"`
  const option = options.find(item => item.id === id)
  if (option === undefined) return `option "${id}" was not advertised`
  if (option.type !== 'select') return `option "${id}" is not a select`
  const values = selectValues(option)
  if (values === undefined || !values.includes(value)) {
    // A live catalog may list models the agent only advertises after the session is materialized.
    if (values !== undefined && isCatalogModel?.(value) === true) return undefined
    return `option "${id}" does not offer "${value}"`
  }
  return undefined
}

/** Check a CLI response's full snapshot echoes the exact target option value. */
function echoIssue(
  options: readonly SessionConfigOption[] | null | undefined,
  id: string,
  value: string,
): string | undefined {
  if (!Array.isArray(options)) return `setting "${id}" returned no complete configOptions`
  const option = options.find(item => item.id === id)
  if (option === undefined) return `setting "${id}" returned configOptions without that option`
  if (option.type !== 'select') return `setting "${id}" returned a non-select option`
  if (option.currentValue !== value) {
    return `setting "${id}" returned currentValue "${String(option.currentValue)}", expected "${value}"`
  }
  return undefined
}

/** Bounded engine-provided text for a failure message. */
function detailOf(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error)
  return message.length <= MAX_DETAIL_CHARS ? message : `${message.slice(0, MAX_DETAIL_CHARS - 1)}…`
}

/** Whether Kimi rejected a prompt because a notification/background turn still owns the session. */
function busyTurnError(error: unknown): boolean {
  return /another turn is already in progress/iu.test(detailOf(error))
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

/** Accumulated ACP facts of one in-flight tool call, keyed by its protocol id. */
interface AcpToolCallState {
  title?: string
  kind?: string
  status?: HarnessEngineToolStatus
  name?: string
  rawInput?: unknown
  rawOutput?: unknown
  content?: readonly ToolCallContent[]
  locations?: readonly ToolCallLocation[]
}

/** Tool call facts of one active turn: in-flight accumulators and calls already closed by a terminal status. */
interface AcpToolCallTracker {
  readonly calls: Map<string, AcpToolCallState>
  readonly terminal: Set<string>
}

/** Per-turn tool call trackers; a finished turn drops both in-flight and terminal entries. */
const toolCallTrackers = new WeakMap<HarnessEngineTurnRequest, AcpToolCallTracker>()

/** The tracker of one active turn. */
function toolCallTrackerOf(request: HarnessEngineTurnRequest): AcpToolCallTracker {
  let tracker = toolCallTrackers.get(request)
  if (tracker === undefined) {
    tracker = { calls: new Map(), terminal: new Set() }
    toolCallTrackers.set(request, tracker)
  }
  return tracker
}

/**
 * Drop the accumulated and terminal tool call facts of a turn whose prompt settled.
 * @param request - the finished turn.
 */
export function clearToolCallState(request: HarnessEngineTurnRequest): void {
  toolCallTrackers.delete(request)
}

/** Whether a tool call already reached completed or failed during this turn; later updates for it are ignored. */
function isToolCallTerminal(request: HarnessEngineTurnRequest, toolCallId: string): boolean {
  return toolCallTrackers.get(request)?.terminal.has(toolCallId) === true
}

/** Per-turn narrative segmentation; a settled turn drops its tracker with the tool call state. */
const narratives = new WeakMap<HarnessEngineTurnRequest, AcpTurnNarrative>()

/** The narrative segmentation of one active turn, created on first prose. */
function narrativeOf(request: HarnessEngineTurnRequest): AcpTurnNarrative {
  let narrative = narratives.get(request)
  if (narrative === undefined) {
    narrative = new AcpTurnNarrative()
    narratives.set(request, narrative)
  }
  return narrative
}

/**
 * Flush any prose that straggled in after settlement as answer text — turn output is never dropped — and
 * drop the turn's narrative segmentation.
 * @param request - the finished turn.
 */
export function clearNarrativeState(request: HarnessEngineTurnRequest): void {
  emitNarrative(request, narrativeOf(request).settle())
  narratives.delete(request)
}

/**
 * Project one narrative segment onto the host contract. The trailing answer always stays a native `text`
 * block (`phase:'answer'`) — genuine final-answer prose is never collapsed. Commentary — a message run the
 * protocol interrupted with a tool event or a new message — is re-emitted as `reasoning`: ZCode-class agents
 * stream thinking-like working notes through the message channel, and those notes must collapse into the
 * reasoning block instead of rendering as answer body text (user decision 1A, superseding the old
 * "never re-emit commentary as reasoning" rule for this adapter). {@link AcpTurnNarrative} still classifies
 * the channels by protocol order; only this projection changed. The host's RoundWriter continues same-type
 * blocks, so adjacent thought and commentary segments merge into one coherent reasoning block.
 * @param segment - one classified prose segment.
 * @returns the host event.
 */
function narrativeEvent(segment: AcpNarrativeSegment): HarnessEngineEvent {
  if (segment.channel === 'answer') return { kind: 'text', text: segment.text, phase: 'answer' }
  return { kind: 'reasoning', text: segment.text }
}

/** Emit classified prose segments onto the turn in order. */
function emitNarrative(request: HarnessEngineTurnRequest, segments: readonly AcpNarrativeSegment[]): void {
  for (const segment of segments) request.emit(narrativeEvent(segment))
}

/** Wrapper keys under which structured engine output nests its exit facts. */
const OUTPUT_WRAPPERS = ['result', 'metadata', 'meta', '_meta', 'details', 'structuredContent', 'structured_content'] as const

/** Find the first value `pick` accepts in structured raw output, including JSON-encoded strings and common wrapper objects. */
function structuredOutputValue<T>(rawOutput: unknown, pick: (record: Record<string, unknown>) => T | undefined): T | undefined {
  const visit = (value: unknown, depth: number): T | undefined => {
    if (depth > 2 || typeof value !== 'object' || value === null) return undefined
    if (Array.isArray(value)) {
      for (const item of value) {
        const found = visit(item, depth + 1)
        if (found !== undefined) return found
      }
      return undefined
    }
    const record = value as Record<string, unknown>
    const direct = pick(record)
    if (direct !== undefined) return direct
    for (const key of OUTPUT_WRAPPERS) {
      const found = visit(record[key], depth + 1)
      if (found !== undefined) return found
    }
    return undefined
  }
  if (typeof rawOutput === 'string') {
    const trimmed = rawOutput.trim()
    if (!trimmed.startsWith('{') && !trimmed.startsWith('[')) return undefined
    try { return visit(JSON.parse(trimmed), 0) } catch { return undefined }
  }
  return visit(rawOutput, 0)
}

/** Explicit numeric `exitCode`/`exit_code` in structured raw output, never inferred from text. */
function exitCodeOf(rawOutput: unknown): number | undefined {
  return structuredOutputValue(rawOutput, record => {
    for (const key of ['exitCode', 'exit_code']) {
      const value = record[key]
      if (typeof value === 'number' && Number.isFinite(value)) return value
    }
    return undefined
  })
}

/** Explicit `signal` in structured raw output. */
function signalOf(rawOutput: unknown): string | undefined {
  return structuredOutputValue(rawOutput, record => typeof record.signal === 'string' && record.signal.trim().length > 0 ? record.signal : undefined)
}

/** First non-empty trimmed line, bounded for a summary. */
function firstSummaryLine(text: string): string | undefined {
  const line = text.split(/\r?\n/u).map(part => part.trim()).find(Boolean)
  if (line === undefined) return undefined
  return line.length <= MAX_ERROR_SUMMARY_CHARS ? line : `${line.slice(0, MAX_ERROR_SUMMARY_CHARS - 1)}…`
}

/** A short stand-in for non-text tool content, so binary payloads never reach the card. */
function contentPlaceholder(block: Record<string, unknown>): string | undefined {
  const described = (label: string, detail: unknown): string => typeof detail === 'string' && detail.length > 0 ? `[${label}: ${detail}]` : `[${label}]`
  switch (block.type) {
    case 'image':
    case 'audio':
      return described(block.type, block.mimeType)
    case 'resource_link':
      return described('resource_link', block.name ?? block.uri)
    case 'resource': {
      const resource = block.resource
      const details = typeof resource === 'object' && resource !== null ? resource as Record<string, unknown> : undefined
      return described('resource', details?.uri ?? details?.mimeType)
    }
    default:
      return typeof block.type === 'string' && block.type.length > 0 ? `[${block.type}]` : undefined
  }
}

/** Facts derived from one ACP content collection. */
interface AcpContentFacts {
  output?: string
  diffs?: HarnessEngineToolDiff[]
  terminalIds?: string[]
}

/** Convert ACP content blocks into result text, native diffs, and referenced terminal ids. */
function contentFacts(content: readonly ToolCallContent[] | undefined): AcpContentFacts {
  if (content === undefined) return {}
  const texts: string[] = []
  const diffs: HarnessEngineToolDiff[] = []
  const terminalIds: string[] = []
  for (const item of content as readonly unknown[]) {
    if (typeof item !== 'object' || item === null) continue
    const entry = item as Record<string, unknown>
    if (entry.type === 'content') {
      const block = entry.content
      if (typeof block !== 'object' || block === null) continue
      const inner = block as Record<string, unknown>
      if (inner.type === 'text') {
        if (typeof inner.text === 'string' && inner.text.length > 0) texts.push(inner.text)
      } else {
        const placeholder = contentPlaceholder(inner)
        if (placeholder !== undefined) texts.push(placeholder)
      }
    } else if (entry.type === 'diff') {
      if (typeof entry.path !== 'string' || entry.path.length === 0) continue
      diffs.push({
        path: entry.path,
        oldText: typeof entry.oldText === 'string' ? entry.oldText : null,
        newText: typeof entry.newText === 'string' ? entry.newText : '',
      })
    } else if (entry.type === 'terminal') {
      if (typeof entry.terminalId === 'string' && entry.terminalId.length > 0 && !terminalIds.includes(entry.terminalId)) {
        terminalIds.push(entry.terminalId)
      }
    }
  }
  return {
    ...texts.length > 0 ? { output: texts.join('\n') } : {},
    ...diffs.length > 0 ? { diffs } : {},
    ...terminalIds.length > 0 ? { terminalIds } : {},
  }
}

/** First-line failure summary from result text or structured raw output. */
function failureSummary(output: string | undefined, rawOutput: unknown): string | undefined {
  if (output !== undefined) {
    const line = firstSummaryLine(output)
    if (line !== undefined) return line
  }
  if (typeof rawOutput === 'string') return firstSummaryLine(rawOutput)
  if (rawOutput === undefined || rawOutput === null) return undefined
  if (typeof rawOutput === 'object' && !Array.isArray(rawOutput)) {
    const record = rawOutput as Record<string, unknown>
    for (const key of ['error', 'message', 'stderr', 'output', 'text', 'reason', 'detail']) {
      const candidate = record[key]
      const nested = key === 'error' && typeof candidate === 'object' && candidate !== null
        ? Reflect.get(candidate, 'message')
        : undefined
      const text = typeof candidate === 'string' ? candidate : typeof nested === 'string' ? nested : undefined
      const line = text === undefined ? undefined : firstSummaryLine(text)
      if (line !== undefined) return line
    }
  }
  try {
    const serialized = JSON.stringify(rawOutput)
    return serialized === undefined ? undefined : firstSummaryLine(serialized)
  } catch {
    return undefined
  }
}

/** Apply explicit fields of one ACP tool call or update onto its accumulated state; omitted fields keep their prior value. */
function accumulateToolCall(state: AcpToolCallState, update: ToolCallUpdate): void {
  if (typeof update.title === 'string' && update.title.length > 0) state.title = update.title
  if (typeof update.kind === 'string' && update.kind.length > 0) state.kind = update.kind
  if (typeof update.name === 'string' && update.name.trim().length > 0) state.name = update.name
  if (update.status !== undefined && update.status !== null) state.status = update.status
  if (update.rawInput !== undefined) state.rawInput = update.rawInput
  if (update.rawOutput !== undefined) state.rawOutput = update.rawOutput
  if (Array.isArray(update.content)) state.content = update.content
  if (Array.isArray(update.locations)) state.locations = update.locations
}

/** Build the current complete detail snapshot from accumulated call state, omitting absent facts. */
function toolDetailOf(state: AcpToolCallState, status: HarnessEngineToolStatus): HarnessEngineToolDetail | undefined {
  const content = contentFacts(state.content)
  const rawOutput = state.rawOutput === null ? undefined : state.rawOutput
  const detail: { -readonly [K in keyof HarnessEngineToolDetail]?: HarnessEngineToolDetail[K] } = {}
  if (state.name !== undefined) detail.name = state.name
  if (state.rawInput !== undefined && state.rawInput !== null) detail.input = state.rawInput
  if (content.output !== undefined) detail.output = content.output
  if (rawOutput !== undefined) {
    detail.rawOutput = rawOutput
    const exitCode = exitCodeOf(rawOutput)
    if (exitCode !== undefined) detail.exitCode = exitCode
    const signal = signalOf(rawOutput)
    if (signal !== undefined) detail.signal = signal
  }
  if (content.diffs !== undefined) detail.diffs = content.diffs
  if (state.locations !== undefined) {
    const locations: HarnessEngineToolLocation[] = []
    for (const location of state.locations) {
      if (typeof location?.path !== 'string' || location.path.length === 0) continue
      locations.push({
        path: location.path,
        ...typeof location.line === 'number' && Number.isFinite(location.line) ? { line: location.line } : {},
      })
    }
    if (locations.length > 0) detail.locations = locations
  }
  const base = state.title ?? state.kind
  const terminal = content.terminalIds === undefined ? undefined : `终端 ${content.terminalIds.join(', ')}`
  const description = base !== undefined && terminal !== undefined ? `${base} · ${terminal}` : base ?? terminal
  if (description !== undefined) detail.description = description
  if (status === 'failed') {
    const error = failureSummary(content.output, rawOutput)
    if (error !== undefined) detail.error = error
  }
  return Object.keys(detail).length > 0 ? detail : undefined
}

/**
 * Forward one session update of the active turn as an engine event.
 *
 * Prose is classified by protocol order, never by content: message chunks buffer into the turn's one open
 * message run (`AcpTurnNarrative`) and become the answer only when the turn settles with the run still open.
 * Thoughts stream as reasoning immediately; narration flushed ahead of a tool event keeps the protocol order
 * and is itself emitted as reasoning (collapsed, per user decision 1A), so only the trailing answer renders
 * as body text.
 * @param update - the ACP session update.
 * @param request - the active turn.
 */
export function forwardUpdate(update: SessionUpdate, request: HarnessEngineTurnRequest): void {
  switch (update.sessionUpdate) {
    case 'agent_message_chunk':
      if (update.content.type === 'text') emitNarrative(request, narrativeOf(request).message(update.content.text, update.messageId))
      return
    case 'agent_thought_chunk':
      if (update.content.type === 'text') emitNarrative(request, narrativeOf(request).thought(update.content.text))
      return
    case 'tool_call': {
      const tracker = toolCallTrackerOf(request)
      if (tracker.terminal.has(update.toolCallId)) return
      const state: AcpToolCallState = tracker.calls.get(update.toolCallId) ?? {}
      accumulateToolCall(state, update)
      const status = update.status ?? 'pending'
      state.status = status
      const detail = toolDetailOf(state, status)
      // Prose buffered before a starting tool call was progress narration; flush it first so the emitted
      // order keeps the protocol order. A late update for a closed call returns above and flushes nothing.
      emitNarrative(request, narrativeOf(request).toolInterrupt())
      request.emit({
        kind: 'tool',
        callId: update.toolCallId,
        title: update.title,
        ...update.kind === undefined ? {} : { toolKind: update.kind },
        status,
        ...detail === undefined ? {} : { detail },
      })
      if (status === 'completed' || status === 'failed') {
        tracker.calls.delete(update.toolCallId)
        tracker.terminal.add(update.toolCallId)
      } else {
        tracker.calls.set(update.toolCallId, state)
      }
      return
    }
    case 'tool_call_update': {
      const tracker = toolCallTrackerOf(request)
      // A closed call stays closed for this turn: late or repeated terminal updates emit nothing and never downgrade it.
      if (tracker.terminal.has(update.toolCallId)) return
      const changed = update.status != null || update.title != null || update.name != null || update.kind != null
        || (update.content !== undefined && update.content !== null)
        || (update.locations !== undefined && update.locations !== null)
        || update.rawInput !== undefined || update.rawOutput !== undefined
      if (!changed) return
      const state: AcpToolCallState = tracker.calls.get(update.toolCallId) ?? {}
      accumulateToolCall(state, update)
      const status = update.status ?? state.status ?? 'in_progress'
      state.status = status
      const detail = toolDetailOf(state, status)
      // Prose buffered before a live tool state was progress narration; flush it first, before the tool event.
      emitNarrative(request, narrativeOf(request).toolInterrupt())
      request.emit({
        kind: 'tool',
        callId: update.toolCallId,
        title: update.title ?? '',
        ...update.kind === undefined || update.kind === null ? {} : { toolKind: update.kind },
        status,
        ...detail === undefined ? {} : { detail },
      })
      if (status === 'completed' || status === 'failed') {
        tracker.calls.delete(update.toolCallId)
        tracker.terminal.add(update.toolCallId)
      } else {
        tracker.calls.set(update.toolCallId, state)
      }
      return
    }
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
): Promise<AcpConversation> {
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
  let plan: string[] | undefined
  let planId: string | undefined
  let supportsCompact = false
  let controlling = false
  let modes: string[] = []
  let mode: string | undefined
  let modeConfig: string | undefined
  let advertisedOptions: SessionConfigOption[] | null | undefined
  let modelReceipt: AcpModelSelectionReceipt | undefined
  const recordModelReceipt = (receipt: AcpModelSelectionReceipt): void => {
    modelReceipt = receipt
    try { spec.onModelReceipt?.(receipt) } catch (error: unknown) { spec.warn(`${spec.displayName} model receipt observer failed`, error) }
  }
  let sessionCost: number | undefined = request.resume ? undefined : 0
  const subagents = new AcpSubagents()
  const receiveModes = (options?: SessionConfigOption[] | null, legacy?: SessionModeState | null): void => {
    const selector = options?.find(option => option.category === 'mode' && option.type === 'select')
    if (selector?.type === 'select') {
      mode = selector.currentValue
      modes = selector.options.flatMap(item => 'options' in item ? item.options.map(entry => entry.value) : [item.value])
      modeConfig = selector.id
    } else if (legacy) {
      mode = legacy.currentModeId
      modes = legacy.availableModes.map(item => item.id)
      modeConfig = undefined
    }
  }
  let occupancy: { used: number; size: number | undefined } | undefined
  // Agents that never send usage_update still report the prompt side with the settled response.
  let lastPromptUsed: number | undefined
  let wireStats: KimiWireStats | undefined
  /** Whether the agent advertised image content in `session/prompt`. */
  let acceptsImages = false
  const answer = async (params: RequestPermissionRequest): Promise<RequestPermissionResponse> => {
    const turn = active
    if (turn === undefined || turn.request.signal.aborted || params.sessionId !== sessionId) return { outcome: { outcome: 'cancelled' } }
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
      if (update.sessionUpdate === 'available_commands_update') {
        supportsCompact = update.availableCommands.some(command => command.name === 'compact' || command.name === '/compact')
      }
      if (update.sessionUpdate === 'plan_removed' && update.planId === planId) plan = undefined
      if (update.sessionUpdate === 'plan' || update.sessionUpdate === 'plan_update') {
        const value = update.sessionUpdate === 'plan' ? update : update.plan
        planId = 'planId' in value ? value.planId : undefined
        plan = 'entries' in value ? value.entries.map(entry => {
          const status = entry.status === 'completed' ? '已完成' : entry.status === 'in_progress' ? '进行中' : '待处理'
          return status + ' · ' + entry.content
        }) : value.type === 'markdown' ? [value.content] : undefined
      }
      if (update.sessionUpdate === 'current_mode_update') mode = update.currentModeId
      if (update.sessionUpdate === 'config_option_update') {
        advertisedOptions = update.configOptions
        receiveModes(update.configOptions)
      }
      if (update.sessionUpdate === 'usage_update') {
        // ACP reports an absolute reading. A compaction can reduce it between turns. Keep the confirmed window
        // (or route fallback) when `size` is a placeholder or unknown, without losing a valid `used` reading.
        if (Number.isSafeInteger(update.used) && update.used >= 0) {
          const size = Number.isSafeInteger(update.size) && update.size > 0 && update.size !== spec.placeholderContextWindow
            ? update.size
            : occupancy?.size
          occupancy = { used: update.used, size }
        }
        const cost = update.cost
        if (cost?.currency === 'USD' && Number.isFinite(cost.amount) && cost.amount >= 0) {
          if (turn && sessionCost !== undefined && cost.amount >= sessionCost) {
            turn.costUsd = (turn.costUsd ?? 0) + (cost.amount - sessionCost)
          }
          sessionCost = cost.amount
        }
        return Promise.resolve()
      }
      if (update.sessionUpdate === 'tool_call' || update.sessionUpdate === 'tool_call_update') {
        // A closed call ignores late updates in the event stream too, so an execute update cannot re-add it as a child.
        if (turn !== undefined && isToolCallTerminal(turn.request, update.toolCallId)) return Promise.resolve()
        if (update.status === 'completed' || update.status === 'failed') executions.delete(update.toolCallId)
        else if (turn !== undefined && update.kind === 'execute') executions.add(update.toolCallId)
        // Agent/Task dispatches carry _meta.subagent markers; feed every live update so the tracker sees both ends.
        subagents.observe(update)
      }
      if (turn !== undefined) forwardUpdate(update, turn.request)
      return Promise.resolve()
    })
    .onRequest(methods.client.session.requestPermission, ({ params }) => answer(params))
    .onRequest(methods.client.elicitation.create, async ({ params }) => {
      const turn = active
      if (!turn || turn.request.signal.aborted || params.mode !== 'form' || !('sessionId' in params)
        || sessionId !== params.sessionId || !('requestedSchema' in params)) return { action: 'decline' }
      const content = await askForm(turn, params.message, params.requestedSchema).catch(() => undefined)
      return content && turn === active && !turn.request.signal.aborted ? { action: 'accept', content } : { action: 'decline' }
    })
    .connect(ndJsonStream(
      Writable.toWeb(child.stdin) as WritableStream<Uint8Array>,
      Readable.toWeb(child.stdout) as ReadableStream<Uint8Array>,
    ))
  const agent = connection.agent

  let disposal: Promise<void> | undefined
  const close = (): Promise<void> => (disposal ??= (async () => {
    subagents.settle()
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

  /** Forward an ACP `models` catalog without letting an observer break the conversation. */
  const reportModels = (result: unknown): void => {
    if (result === null || typeof result !== 'object') return
    const models: unknown = Reflect.get(result, 'models')
    if (models === undefined) return
    try { spec.onModels?.(models) } catch (error: unknown) {
      spec.warn(`${spec.displayName} model catalog observer failed`, error)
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
          advertisedOptions = result.configOptions ?? null
          receiveModes(result.configOptions, result.modes)
          reportModels(result)
          return result.configOptions
        } else {
          loading = true
          try {
            const result = await authenticated(() => agent.request(methods.agent.session.load, { sessionId: id, cwd: request.cwd, mcpServers }), 'session load')
            advertisedOptions = result?.configOptions ?? null
            receiveModes(result?.configOptions, result?.modes)
            reportModels(result)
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

  const mcpServers: McpServer[] = (request.mcpServers ?? []).map(server => {
    const url = new URL(server.url)
    const headers = Object.entries(server.headers ?? {}).map(([name, value]) => ({ name, value }))
    if (headers.some(h => h.name.toLowerCase() === 'authorization')) url.searchParams.delete('token')
    return { type: 'http' as const, name: server.name, url: url.href, headers }
  })
  try {
    const initialized = await during(agent.request(methods.agent.initialize, {
      protocolVersion: PROTOCOL_VERSION,
      clientCapabilities: { elicitation: { form: {} } },
    }), 'initialization')
    acceptsImages = initialized.agentCapabilities?.promptCapabilities?.image === true
    if (request.resume === undefined) {
      const created = await authenticated(() => agent.request(methods.agent.session.new, { cwd: request.cwd, mcpServers }), 'session creation')
      const id: unknown = Reflect.get(created, 'sessionId')
      if (typeof id !== 'string' || id.length === 0) {
        throw new AcpEngineError(`${spec.displayName} created a session without an id.`, 'HARNESS_ENGINE_START_FAILED')
      }
      sessionId = id
      advertisedOptions = created.configOptions ?? null
      receiveModes(created.configOptions, created.modes)
      reportModels(created)
    } else {
      await resumeSession(initialized, request.resume.externalSessionId)
      sessionId = request.resume.externalSessionId
    }
    const selectionError = (detail: string): never => {
      throw new AcpEngineError(`${spec.displayName} model selection failed: ${detail}`, 'HARNESS_ENGINE_START_FAILED')
    }
    const advertised = advertisedOptions
    const selector = spec.discoverModel ? advertised?.find(o => o.category === 'model' || o.id === 'model') : undefined
    const options = spec.configOptions ?? (selector ? { model: selector.id, effort: undefined } : undefined)
    const current = sessionId
    const modelViaArgv = spec.modelArgs !== undefined && spec.modelArgs.model.length > 0
    const effortViaArgv = spec.modelArgs !== undefined && spec.modelArgs.effort.length > 0 && request.reasoningEffort !== undefined
    const variant = options?.model === undefined ? undefined : variantFor(advertised, options.model, options.effort, request)
    let modelPlan: { id: string; value: string } | undefined
    let effortPlan: { id: string; value: string } | undefined
    if (options?.model !== undefined) {
      const value = variant ?? request.model
      const issue = advertisedIssue(advertised, options.model, value, spec.isCatalogModel)
      if (issue !== undefined) selectionError(`model: ${issue}`)
      modelPlan = { id: options.model, value }
    } else if (spec.discoverModel) {
      selectionError('no model selector (category "model" or id "model") was advertised')
    } else if (!modelViaArgv) {
      selectionError('no model selector or model arguments are configured')
    }
    if (request.reasoningEffort !== undefined && variant === undefined) {
      if (options?.effort !== undefined) {
        // A model config option can change the thought vocabulary: ZCode advertises low/high/max in session/new and
        // only after switching to GLM-5.4 replaces them with disabled/enabled. Validate against the snapshot echoed by
        // the target model selection (below) instead of the initial model's choices.
        if (modelPlan === undefined && !advertises(advertised, options.effort)) {
          // The agent advertises no effort option at all for the model argv already selected: the requested effort
          // cannot be applied. Start without it instead of failing the session; the receipt keeps the requested
          // effort while accepted/completed record no effort step.
          spec.warn(`${spec.displayName} ignored the requested effort "${request.reasoningEffort}"`, `no "${options.effort}" option advertised`)
        } else {
          if (modelPlan === undefined) {
            const issue = advertisedIssue(advertised, options.effort, request.reasoningEffort)
            if (issue !== undefined) selectionError(`effort: ${issue}`)
          }
          effortPlan = { id: options.effort, value: request.reasoningEffort }
        }
      } else if (!effortViaArgv) {
        selectionError(`no effort selector or matching model variant was advertised for "${request.reasoningEffort}"`)
      }
    }
    let acceptedPlan: AcpModelPlan = {
      transport: modelPlan === undefined ? 'argv' : 'config',
      ...modelPlan === undefined ? { modelValue: request.model } : { modelOptionId: modelPlan.id, modelValue: modelPlan.value },
      ...effortPlan === undefined ? {} : { effortOptionId: effortPlan.id, effortValue: effortPlan.value },
    }
    const baseReceipt: AcpModelSelectionReceipt = {
      provider: request.provider,
      requested: { model: request.model, ...request.reasoningEffort === undefined ? {} : { reasoningEffort: request.reasoningEffort } },
      accepted: acceptedPlan,
      completed: null,
      upstreamConfirmed: false,
    }
    recordModelReceipt(baseReceipt)
    let completedPlan: AcpModelPlan | null = null
    if (modelPlan !== undefined) {
      const result = await during(agent.request(methods.agent.session.setConfigOption, {
        sessionId: current, configId: modelPlan.id, value: modelPlan.value,
      }), `model selection (${modelPlan.value})`)
      const modelIssue = echoIssue(result.configOptions, modelPlan.id, modelPlan.value)
      if (modelIssue !== undefined) selectionError(`model: ${modelIssue}`)
      advertisedOptions = result.configOptions
      receiveModes(result.configOptions)
      if (effortPlan !== undefined) {
        const effortId = effortPlan.id
        if (!advertises(advertisedOptions, effortId)) {
          // The target model has no thought dimension: agy drops `thought_level` from the echo for models such as
          // gemini-4-helium that run at a fixed effort. Start without an effort step instead of failing the session;
          // the receipt keeps the requested effort while accepted/completed record no effort step.
          effortPlan = undefined
          acceptedPlan = { transport: 'config', modelOptionId: modelPlan.id, modelValue: modelPlan.value }
          spec.warn(`${spec.displayName} ignored the requested effort "${request.reasoningEffort}"`, `no "${effortId}" option advertised for ${modelPlan.value}`)
        } else {
          const offeredEffortIssue = advertisedIssue(advertisedOptions, effortPlan.id, effortPlan.value)
          if (offeredEffortIssue !== undefined) selectionError(`effort: ${offeredEffortIssue}`)
          const effortResult = await during(agent.request(methods.agent.session.setConfigOption, {
            sessionId: current, configId: effortPlan.id, value: effortPlan.value,
          }), `effort selection (${effortPlan.value})`)
          const modelAfterEffort = echoIssue(effortResult.configOptions, modelPlan.id, modelPlan.value)
          if (modelAfterEffort !== undefined) selectionError(`model after effort: ${modelAfterEffort}`)
          const effortIssue = echoIssue(effortResult.configOptions, effortPlan.id, effortPlan.value)
          if (effortIssue !== undefined) selectionError(`effort: ${effortIssue}`)
          advertisedOptions = effortResult.configOptions
          receiveModes(effortResult.configOptions)
        }
      }
      completedPlan = { ...acceptedPlan, transport: 'config' }
    } else if (effortPlan !== undefined) {
      const result = await during(agent.request(methods.agent.session.setConfigOption, {
        sessionId: current, configId: effortPlan.id, value: effortPlan.value,
      }), `effort selection (${effortPlan.value})`)
      const effortIssue = echoIssue(result.configOptions, effortPlan.id, effortPlan.value)
      if (effortIssue !== undefined) selectionError(`effort: ${effortIssue}`)
      advertisedOptions = result.configOptions
      receiveModes(result.configOptions)
      completedPlan = { ...acceptedPlan, transport: 'argv' }
    }
    if (completedPlan !== null) {
      recordModelReceipt({ ...baseReceipt, accepted: acceptedPlan, completed: completedPlan })
    }
    // ZCode-style adapters publish the complete model directory only after the session is materialized and the model
    // selection has been echoed. Report that final snapshot, never the incomplete session/new advertisement.
    if (spec.modelsFromAcpConfigOptions === true && Array.isArray(advertisedOptions)) {
      try { spec.onModels?.({ configOptions: advertisedOptions }) } catch (error: unknown) {
        spec.warn(`${spec.displayName} model catalog observer failed`, error)
      }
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
  const control = async (action: () => Promise<void>): Promise<void> => {
    if (active || disposal || controlling) throw new Error('会话正在处理其他请求')
    controlling = true
    const timer = setTimeout(() => { void close() }, spec.startTimeoutMs)
    try {
      await Promise.race([action(), closed.then(() => { throw new Error('引擎连接已断开') })])
    } finally {
      clearTimeout(timer)
      controlling = false
    }
  }
  const compact = () => control(async () => {
    const tracker = spec.wireStats === true && sessionId !== undefined
      ? (wireStats ??= new KimiWireStats(spec.wireStatsHomeDir ?? KimiWireStats.defaultHomeDir(), sessionId))
      : undefined
    tracker?.beginTurn()
    try {
      const result = await agent.request(methods.agent.session.prompt, {
        sessionId: externalSessionId, prompt: [{ type: 'text', text: '/compact' }],
      })
      if (result.stopReason !== 'end_turn') throw new Error('会话压缩未完成')
      if (tracker !== undefined) {
        try {
          const deadline = Date.now() + 800
          tracker.drainNew()
          while (tracker.contextTokens === undefined && Date.now() < deadline) {
            await new Promise(resolve => setTimeout(resolve, 40))
            tracker.drainNew()
          }
          const usage = tracker.summary().lastUsage
          if (usage !== undefined) lastPromptUsed = usage.inputTokens + (usage.cacheReadTokens ?? 0) + (usage.cacheWriteTokens ?? 0)
        } catch (error: unknown) {
          spec.warn(`${spec.displayName} compact wire statistics collection failed`, error)
        }
      }
    } finally {
      tracker?.endTurn()
    }
  })
  const setMode = async (value: string): Promise<void> => {
    if (active || disposal || !modes.includes(value)) throw new Error('当前无法切换到此模式')
    if (modeConfig !== undefined) {
      const result = await agent.request(methods.agent.session.setConfigOption, { sessionId: externalSessionId, configId: modeConfig, value })
      mode = value
      if (Array.isArray(result.configOptions)) advertisedOptions = result.configOptions
      receiveModes(result.configOptions)
    } else {
      await agent.request(methods.agent.session.setMode, { sessionId: externalSessionId, modeId: value })
      mode = value
    }
  }
  const conversation: AcpConversation = {
    externalSessionId,
    get plan() { return plan },
    get mode() { return mode },
    get modes() { return modes },
    get childCount() { return executions.size },
    get subagents() { return subagents.snapshot() },
    observeSubagentSessions: listener => subagents.subscribe(listener),
    get contextUsed() { return wireStats?.contextTokens ?? occupancy?.used ?? lastPromptUsed },
    get contextWindow() { return occupancy?.size },
    get modelReceipt() { return modelReceipt },
    closed,
    close,
    turn: async (turn: HarnessEngineTurnRequest): Promise<HarnessEngineTurnOutcome> => {
      if (active || controlling) return { kind: 'failed', code: 'HARNESS_ENGINE_TURN_FAILED', message: '会话正在处理其他请求，请稍后再试' }
      if (disposal !== undefined || connection.signal.aborted) {
        return { kind: 'failed', code: 'HARNESS_ENGINE_TURN_FAILED', message: `${spec.displayName} ${exitText(outcome)} before the turn started.` }
      }
      // An already cancelled step never reaches the agent, so its input stays undelivered for the next turn.
      if (turn.signal.aborted) return { kind: 'cancelled' }
      const cancelled = Promise.withResolvers<'cancel-timeout'>()
      let timer: ReturnType<typeof setTimeout> | undefined
      let wireTimer: ReturnType<typeof setInterval> | undefined
      let trackerActive = false
      let listening = false
      const onAbort = (): void => {
        agent.notify(methods.agent.session.cancel, { sessionId: externalSessionId }).catch((error: unknown) => {
          spec.warn(`${spec.displayName} cancel notification failed`, error)
        })
        timer = setTimeout(() => { cancelled.resolve('cancel-timeout') }, spec.cancelGraceMs)
      }
      try {
        // Every step that can throw runs inside the block that clears the active turn.
        const tracker = spec.wireStats === true && sessionId !== undefined
          ? (wireStats ??= new KimiWireStats(spec.wireStatsHomeDir ?? KimiWireStats.defaultHomeDir(), sessionId))
          : undefined
        if (tracker !== undefined) {
          // Kimi may start follow-up turns for background-task notifications after an ACP prompt response. Let those
          // settle first so the next user prompt neither collides with them nor loses the usage they produce.
          const idle = await tracker.waitForIdle({
            timeoutMs: spec.wireBackgroundWaitMs ?? 30 * 60_000,
            intervalMs: spec.wireBackgroundPollMs ?? 100,
            signal: turn.signal,
          })
          if (turn.signal.aborted) return { kind: 'cancelled' }
          if (!idle) {
            return {
              kind: 'failed',
              code: 'HARNESS_ENGINE_TURN_FAILED',
              message: `${spec.displayName} is still processing a background task; wait for it to finish, then send the message again.`,
            }
          }
        }
        tracker?.beginTurn()
        trackerActive = tracker !== undefined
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
        const requestPrompt = () => agent.request(methods.agent.session.prompt, { sessionId: externalSessionId, prompt: blocks })
        const prompt = (async () => {
          for (let attempt = 0; ; attempt += 1) {
            try {
              return await requestPrompt()
            } catch (error: unknown) {
              if (attempt >= 2 || tracker === undefined || turn.signal.aborted || !busyTurnError(error)) throw error
              const previous: ActiveTurn | undefined = active
              active = undefined
              let idle = false
              try {
                idle = await tracker.waitForIdle({
                  timeoutMs: spec.wireBackgroundWaitMs ?? 30 * 60_000,
                  intervalMs: spec.wireBackgroundPollMs ?? 100,
                  signal: turn.signal,
                })
              } finally {
                if (!turn.signal.aborted) active = previous
              }
              if (!idle || turn.signal.aborted) throw error
            }
          }
        })()
        if (brief !== undefined) pendingInstructions = undefined
        turn.delivered()
        turn.signal.addEventListener('abort', onAbort, { once: true })
        listening = true
        if (turn.signal.aborted) onAbort()
        const emitWireSteps = (steps: readonly WireStepRecord[]): void => {
          for (const step of steps) {
            turn.emit({ kind: 'step', ...step })
            if (step.usage !== undefined) lastPromptUsed = step.usage.inputTokens + (step.usage.cacheReadTokens ?? 0) + (step.usage.cacheWriteTokens ?? 0)
          }
        }
        if (tracker !== undefined) {
          wireTimer = setInterval(() => {
            if (active === undefined || turn.signal.aborted) return
            try { emitWireSteps(tracker.drainNew()) } catch (error: unknown) {
              spec.warn(`${spec.displayName} live wire statistics failed`, error)
            }
          }, spec.wirePollIntervalMs ?? 500)
        }
        const settled = await Promise.race([
          prompt.then(response => ({ kind: 'response' as const, response }), (error: unknown) => ({ kind: 'error' as const, error })),
          closed.then(() => ({ kind: 'closed' as const })),
          cancelled.promise.then(() => ({ kind: 'cancel-timeout' as const })),
        ])
        // The prompt settled, so the message run still open now is the trailing answer, whatever the stop
        // reason was; earlier runs were already flushed as narration when tools or new messages interrupted them.
        emitNarrative(turn, narrativeOf(turn).settle())
        switch (settled.kind) {
          case 'response': {
            if (!turn.signal.aborted && tracker !== undefined) {
              try {
                await tracker.drain({ signal: turn.signal })
                const summary = tracker.summary()
                emitWireSteps(tracker.drainNew())
                if (summary.steps.length > 0) {
                  const lastUsage = summary.lastUsage
                  if (lastUsage !== undefined) lastPromptUsed = lastUsage.inputTokens + (lastUsage.cacheReadTokens ?? 0) + (lastUsage.cacheWriteTokens ?? 0)
                  const cost = active?.costUsd === undefined ? {} : { costUsd: active.costUsd }
                  turn.emit({
                    kind: 'usage',
                    ...lastUsage === undefined ? {} : { usage: lastUsage },
                    ...summary.turnUsage === undefined ? {} : {
                      turnUsage: summary.turnUsage,
                      turnTotals: {
                        input: summary.turnUsage.inputTokens + (summary.turnUsage.cacheReadTokens ?? 0) + (summary.turnUsage.cacheWriteTokens ?? 0),
                        output: summary.turnUsage.outputTokens,
                      },
                    },
                    ...cost,
                  })
                  return turn.signal.aborted ? { kind: 'cancelled' } : stopOutcome(settled.response.stopReason, spec.displayName)
                }
              } catch (error: unknown) {
                spec.warn(`${spec.displayName} wire statistics collection failed`, error)
              }
            }
            const reading = promptUsageReading(settled.response)
            const usage = reading === undefined ? undefined : turnUsage(reading.usage)
            if (usage && !turn.signal.aborted) {
              const cost = active.costUsd === undefined ? {} : { costUsd: active.costUsd }
              const size = occupancy?.size
              const sessionWindow = request.agent?.session?.requestContext?.()?.contextWindow
              const knownWindow = size !== undefined && Number.isSafeInteger(size) && size > 0
                ? size
                : sessionWindow !== undefined && Number.isSafeInteger(sessionWindow) && sessionWindow > 0 ? sessionWindow : undefined
              const promptSide = usage.inputTokens + (usage.cacheReadTokens ?? 0) + (usage.cacheWriteTokens ?? 0)
              if (reading?.aggregated || spec.cumulativePromptUsage === true || (knownWindow !== undefined && promptSide > knownWindow)) {
                // Whole-turn sums are charges only: never publish them as latest context occupancy or attach them
                // to assistant/message.usage, where they would inflate pressure and anchor false compaction.
                lastPromptUsed = undefined
                turn.emit({
                  kind: 'usage',
                  turnUsage: usage,
                  turnTotals: {
                    input: promptSide,
                    output: usage.outputTokens,
                  }, ...cost,
                })
              } else {
                lastPromptUsed = promptSide
                turn.emit({ kind: 'usage', usage, ...cost })
              }
            }
            return turn.signal.aborted ? { kind: 'cancelled' } : stopOutcome(settled.response.stopReason, spec.displayName)
          }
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
        clearToolCallState(turn)
        clearNarrativeState(turn)
        if (timer !== undefined) clearTimeout(timer)
        if (wireTimer !== undefined) clearInterval(wireTimer)
        if (trackerActive) wireStats?.endTurn()
        if (listening) turn.signal.removeEventListener('abort', onAbort)
      }
    },
  }
  return Object.defineProperties(conversation, {
    setMode: { get: () => modes.length ? (value: string) => control(() => setMode(value)) : undefined },
    compact: { get: () => supportsCompact ? compact : undefined },
  })
}
