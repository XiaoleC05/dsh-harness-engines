/**
 * Read-only child Sessions for external-engine subagents, plus their parent catalog metadata.
 *
 * The parent log receives only identity and coarse metadata. Private prompts, reasoning, replies,
 * and tool activity travel over the optional adapter event channel and are written exclusively to
 * the child Session's own native durable log as `turn/step/assistant/message/tool` events.
 * Children are `one-shot`: the host never resumes them or sends model input to them.
 * @module
 */

import { createHash, randomUUID } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { brandString } from '@deepseek-ai/dsh-brand'
import { createAssistantMessage, createToolResultMessage, createUserMessage, type ToolCallId } from '@deepseek-ai/dsh-llm'
import { sanitizeToolDetail } from './native-tools.ts'
import type { HarnessSubagent } from './preferences.ts'
import type { HarnessEngineToolDetail, HarnessSubagentSessionEvent } from './types.ts'

interface SessionHeaderFace {
  readonly id: string
  readonly createdAt: number
}

interface SessionDataFace {
  readonly header: SessionHeaderFace
  close(): Promise<void>
}

interface SessionDataServiceFace {
  create(id: string, meta: Record<string, unknown>, options?: { readonly signal?: AbortSignal }): Promise<SessionDataFace>
  open(id: string, options: { readonly mode: 'read' | 'write'; readonly signal?: AbortSignal }): Promise<SessionDataFace>
}

interface SessionFace {
  readonly id: string
  readonly header: SessionHeaderFace
  append(type: string, data: unknown, options?: unknown): { readonly seq: number }
  readEvents(from?: unknown, toExclusive?: unknown): Promise<readonly { readonly type: string; readonly data: unknown }[]>
}

interface SessionsFace {
  prepare(data: unknown, options: { readonly mode: 'create' | 'restore' }): SessionFace
  enter(session: SessionFace): () => void
  announce(session: SessionFace): void
  flush?(session: SessionFace): Promise<boolean>
}

const CATALOG_EVENT = 'subagent/catalog'
const DESCRIPTOR_EVENT = 'subagent/descriptor'
const LABEL_LIMIT = 96
/** Combined prompt, reasoning, reply, and tool-text budget persisted per read-only child. */
export const SUBAGENT_TRANSCRIPT_TEXT_LIMIT = 256 * 1024
/** Tool cards persisted per read-only child; later observations are dropped. */
export const SUBAGENT_TRANSCRIPT_TOOL_LIMIT = 128
/** Durable events persisted per read-only child, excluding its descriptor. */
export const SUBAGENT_TRANSCRIPT_EVENT_LIMIT = 4096

/** Stable UUID-shaped child identity: same parent, engine, and engine subagent id always resolve alike. */
export function subagentChildId(parentId: string, engineId: string, subagentId: string): SessionId {
  const digest = createHash('sha256').update(`dsh-harness/subagent/v1\0${parentId}\0${engineId}\0${subagentId}`).digest('hex')
  const hex = digest.slice(0, 32).split('')
  // Version 5-style (name-based) and RFC 4122 variant nibbles keep the id shaped like native Session ids.
  hex[12] = '5'
  hex[16] = ((Number.parseInt(hex[16] ?? '0', 16) & 0x3) | 0x8).toString(16)
  const joined = hex.join('')
  return brandString<SessionId>(`${joined.slice(0, 8)}-${joined.slice(8, 12)}-${joined.slice(12, 16)}-${joined.slice(16, 20)}-${joined.slice(20, 32)}`)
}

/** Coarse display label: a short single line, never a control character or unbounded prompt. */
export function subagentCatalogLabel(subagent: Pick<HarnessSubagent, 'name' | 'role'>): string | undefined {
  for (const candidate of [subagent.name, subagent.role]) {
    if (typeof candidate !== 'string') continue
    const clean = candidate.replace(/[\u0000-\u001f\u007f]+/gu, ' ').replace(/\s+/gu, ' ').trim()
    if (clean !== '') return clean.length <= LABEL_LIMIT ? clean : clean.slice(0, LABEL_LIMIT - 1) + '…'
  }
  return undefined
}

function errorName(error: unknown): string | undefined {
  return error instanceof Error ? error.name : undefined
}

/** Later sanitized tool observations refine earlier ones without erasing already known fields. */
function mergeDetail(base: HarnessEngineToolDetail | undefined, extra: HarnessEngineToolDetail): HarnessEngineToolDetail {
  const merged: Record<string, unknown> = { ...base }
  for (const [key, value] of Object.entries(extra)) if (value !== undefined) merged[key] = value
  return merged as HarnessEngineToolDetail
}

interface LiveChild {
  readonly session: SessionFace
  readonly data: SessionDataFace
  readonly detach: () => void
}

/** Text and tool-output characters already persisted by a child, for budget restore on reopen. */
function persistedTextSize(data: unknown): number {
  const record = data as { readonly content?: readonly unknown[]; readonly message?: { readonly content?: readonly unknown[] }; readonly arguments?: unknown } | null
  let size = 0
  if (typeof record?.arguments === 'string') size += record.arguments.length
  for (const raw of record?.message?.content ?? record?.content ?? []) {
    const block = raw as { readonly text?: unknown; readonly arguments?: unknown } | null
    if (typeof block?.text === 'string') size += block.text.length
    if (typeof block?.arguments === 'string') size += block.arguments.length
  }
  return size
}

interface ToolState {
  readonly blockId: ToolCallId
  readonly step: number
  readonly callSeq: number
  pending: HarnessEngineToolDetail | undefined
  closed: boolean
}

/**
 * Writes one subagent's transcript into its own read-only child Session using native durable events.
 * Consecutive text/reasoning deltas are buffered into one assistant message per step; a tool card is
 * advertised by a synthetic assistant message before its call and settled once by its result.
 */
class ChildTranscriptWriter {
  private turn = 0
  private step = 0
  private turnOpen = false
  private stepOpen = false
  private buffer: Array<{ readonly kind: 'text' | 'reasoning'; readonly text: string }> = []
  private readonly tools = new Map<string, ToolState>()
  private readonly closedCalls = new Set<string>()
  private stepHasTool = false
  private stepHasAssistant = false
  private chars = 0
  private eventCount = 0
  private toolCount = 0
  private finished = false

  constructor(
    private readonly session: SessionFace,
    private readonly engineId: string,
    private readonly subagentId: string,
    existing: readonly { readonly type: string; readonly data: unknown }[] = [],
  ) {
    // Reopening a persisted child replays the same stable identity. Existing transcript content is
    // never duplicated; an orphaned open turn is closed as interrupted. Later start/prompt events
    // may still begin a new flight (turn) on this same child without rewriting its history.
    let lastTurn = 0
    let lastStep = 0
    let lastType = ''
    for (const event of existing) {
      if (event.type === DESCRIPTOR_EVENT) continue
      this.eventCount += 1
      lastType = event.type
      if (event.type === 'tool/call') this.toolCount += 1
      const data = event.data as { readonly turn?: unknown; readonly step?: unknown } | null
      if (typeof data?.turn === 'number') lastTurn = Math.max(lastTurn, data.turn)
      if (typeof data?.step === 'number') lastStep = Math.max(lastStep, data.step)
      this.chars = Math.min(SUBAGENT_TRANSCRIPT_TEXT_LIMIT, this.chars + persistedTextSize(event.data))
    }
    this.turn = lastTurn
    this.step = lastStep
    if (this.eventCount === 0) return
    if (lastType !== 'turn/end' && lastTurn > 0) this.push('turn/end', { turn: lastTurn, reason: { kind: 'interrupted' } })
    this.finished = true
  }

  /** Whether this writer already ended its child turn. */
  get done(): boolean {
    return this.finished
  }

  private clip(text: string): string {
    const remaining = SUBAGENT_TRANSCRIPT_TEXT_LIMIT - this.chars
    if (remaining <= 0) return ''
    if (text.length <= remaining) { this.chars += text.length; return text }
    this.chars += remaining
    return text.slice(0, remaining)
  }

  private canAppend(): boolean {
    if (this.finished) return false
    if (this.eventCount >= SUBAGENT_TRANSCRIPT_EVENT_LIMIT) return false
    return true
  }

  private push(type: string, data: unknown, options?: unknown): number | undefined {
    if (!this.canAppend()) return undefined
    const seq = this.session.append(type, data, options).seq
    this.eventCount += 1
    return seq
  }

  private openTurn(): void {
    if (this.turnOpen) return
    if (!this.canAppend()) return
    this.turn += 1
    // Native step numbers restart in every turn; per-flight tool settlement state must not leak into
    // a later prompt on this same child (call ids may be reused by the engine).
    this.step = 0
    this.closedCalls.clear()
    this.push('turn/start', { turn: this.turn })
    this.turnOpen = true
  }

  /** Begin a new flight after end: keep durable history, reset only transient per-flight state. */
  private reopen(): void {
    this.finished = false
    this.turnOpen = false
    this.stepOpen = false
    this.buffer = []
    this.tools.clear()
    this.closedCalls.clear()
    this.stepHasTool = false
    this.stepHasAssistant = false
  }

  private openStep(): void {
    this.openTurn()
    if (this.stepOpen) return
    if (!this.canAppend()) return
    this.step += 1
    this.push('step/start', { turn: this.turn, step: this.step })
    this.stepOpen = true
    this.stepHasTool = false
    this.stepHasAssistant = false
  }

  private source(): { readonly provider: string; readonly model: string } {
    return { provider: 'harness-engine', model: this.engineId }
  }

  private flushBuffer(): void {
    if (this.buffer.length === 0) return
    this.openStep()
    if (!this.stepOpen) { this.buffer = []; return }
    const content = this.buffer.map(entry => entry.kind === 'reasoning'
      ? { type: 'reasoning' as const, text: entry.text }
      : { type: 'text' as const, text: entry.text })
    this.buffer = []
    const message = createAssistantMessage({ content, source: this.source() })
    if (this.push('assistant/message', { turn: this.turn, step: this.step, message, stream: [] }, { surfaceOp: 'append' }) !== undefined) {
      this.stepHasAssistant = true
    }
  }

  private closeStep(): void {
    if (!this.stepOpen) return
    this.push('step/end', { turn: this.turn, step: this.step })
    this.stepOpen = false
    this.stepHasTool = false
    this.stepHasAssistant = false
  }

  private closeTurn(status: 'completed' | 'failed' | 'stopped'): void {
    if (!this.turnOpen) return
    const reason = status === 'completed'
      ? { kind: 'completed' as const }
      : status === 'failed'
        ? { kind: 'error' as const, error: { message: `subagent ${this.engineId} failed`, code: 'HARNESS_SUBAGENT_FAILED' } }
        : { kind: 'aborted' as const, reason: { kind: 'user' as const } }
    this.push('turn/end', { turn: this.turn, reason })
    this.turnOpen = false
  }

  private appendText(kind: 'text' | 'reasoning', raw: string): void {
    if (this.finished || raw.length === 0) return
    this.openStep()
    // Content after settled tool activity is a new model request inside the child transcript.
    if (this.stepOpen && this.stepHasTool && this.tools.size === 0 && this.stepHasAssistant) {
      this.flushBuffer()
      this.closeStep()
      this.openStep()
    }
    const text = this.clip(raw)
    if (text.length === 0) return
    const last = this.buffer.at(-1)
    if (last !== undefined && last.kind === kind) this.buffer[this.buffer.length - 1] = { kind, text: last.text + text }
    else this.buffer.push({ kind, text })
  }

  private appendTool(event: Extract<HarnessSubagentSessionEvent, { kind: 'tool' }>): void {
    if (this.finished) return
    const terminal = event.status === 'completed' || event.status === 'failed'
    const existing = this.tools.get(event.callId)
    if (existing === undefined) {
      if (terminal && this.closedCalls.has(event.callId)) return
      if (this.toolCount >= SUBAGENT_TRANSCRIPT_TOOL_LIMIT) return
      this.flushBuffer()
      this.openStep()
      if (!this.stepOpen) return
      if (this.stepHasTool && this.tools.size === 0 && this.stepHasAssistant) { this.closeStep(); this.openStep() }
      const detail = sanitizeToolDetail(event.detail)
      const title = (event.title ?? detail?.name ?? event.toolKind ?? '工具').slice(0, 256)
      // Tool facts only; engine identity stays out of the child transcript's call record.
      const actionArgs: Record<string, unknown> = { action: title }
      if (event.toolKind !== undefined) actionArgs.kind = event.toolKind
      if (detail !== undefined) {
        if (detail.name !== undefined) actionArgs.tool = detail.name
        if (detail.input !== undefined) actionArgs.input = detail.input
        if (detail.description !== undefined) actionArgs.description = detail.description
      }
      const args = JSON.stringify(actionArgs)
      this.chars += args.length
      const blockId = brandString<ToolCallId>('sub-' + randomUUID())
      const call = { type: 'tool-call' as const, id: blockId, name: 'harness_external', arguments: args }
      const advertisement = createAssistantMessage({ content: [call], source: this.source() })
      this.push('assistant/message', { turn: this.turn, step: this.step, message: advertisement, stream: [] }, { surfaceOp: 'append' })
      const callSeq = this.push('tool/call', { turn: this.turn, step: this.step, callId: blockId, name: 'harness_external', arguments: args })
      if (callSeq === undefined) return
      this.toolCount += 1
      const state: ToolState = { blockId, step: this.step, callSeq, pending: detail, closed: false }
      this.tools.set(event.callId, state)
      this.stepHasTool = true
      if (terminal) this.finishTool(event.callId, state, event.status === 'failed', event.detail)
      return
    }
    if (existing.closed) return
    if (existing.step !== this.step) return
    const extra = sanitizeToolDetail(event.detail)
    if (extra !== undefined) existing.pending = mergeDetail(existing.pending, extra)
    if (terminal) this.finishTool(event.callId, existing, event.status === 'failed', undefined)
  }

  private finishTool(callKey: string, state: ToolState, failed: boolean, detail: HarnessEngineToolDetail | undefined): void {
    if (state.closed) return
    state.closed = true
    this.tools.delete(callKey)
    this.closedCalls.add(callKey)
    const extra = sanitizeToolDetail(detail)
    if (extra !== undefined) state.pending = mergeDetail(state.pending, extra)
    const pending = state.pending
    const rawOutput = pending?.output || pending?.error || (failed ? '执行失败' : '已完成')
    const output = this.clip(rawOutput)
    const message = createToolResultMessage({
      callId: state.blockId,
      content: [{ type: 'text', text: output || (failed ? '执行失败' : '已完成') }],
      isError: failed,
    })
    this.push('tool/result', {
      turn: this.turn, step: state.step, message,
      ...pending === undefined ? {} : { meta: { harnessExternal: { detail: pending } } },
    }, { surfaceOp: 'append', sourceEventSeqs: [state.callSeq] })
  }

  private settleOpenTools(status: 'completed' | 'failed' | 'stopped'): void {
    const failed = status !== 'completed'
    for (const [key, state] of [...this.tools]) this.finishTool(key, state, failed, undefined)
  }

  /** Apply one adapter event to the child log, preserving order and idempotence at settlement. */
  apply(event: HarnessSubagentSessionEvent): void {
    if (this.finished) {
      // Only an explicit start/prompt begins another flight on the same deterministic child. Late
      // text/reasoning/tool/end events from the finished flight are ignored and never reopen it.
      if (event.kind !== 'start' && event.kind !== 'prompt') return
      this.reopen()
    }
    switch (event.kind) {
      case 'start':
        return
      case 'prompt': {
        if (event.text.length === 0) return
        if (this.turnOpen) {
          this.flushBuffer()
          this.settleOpenTools('stopped')
          this.closeStep()
          this.closeTurn('completed')
        }
        this.openTurn()
        const text = this.clip(event.text)
        if (text.length === 0) return
        const message = createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } })
        this.push('user/message', message, { surfaceOp: 'append' })
        return
      }
      case 'text':
        this.appendText('text', event.text)
        return
      case 'reasoning':
        this.appendText('reasoning', event.text)
        return
      case 'tool':
        this.appendTool(event)
        return
      case 'end': {
        const status = event.status
        this.flushBuffer()
        this.settleOpenTools(status)
        this.closeStep()
        this.closeTurn(status)
        this.finished = true
        return
      }
      default: {
        const unknown: never = event
        throw new Error(`harness: unknown subagent session event ${JSON.stringify(unknown)}`)
      }
    }
  }

  /** Close an unfinished child turn when its host conversation is released. */
  dispose(): void {
    if (!this.finished && this.turnOpen) this.apply({ kind: 'end', subagentId: this.subagentId, status: 'stopped' })
  }
}

/**
 * Bridges engine subagent snapshots and transcript events into durable one-shot child Sessions.
 * Parent logs receive only `{childId, childCreatedAt, mode, label}`; all transcript content lands in
 * the child's own log. Work is serialized per parent, deduplicated by deterministic child id, and
 * failure-contained so an unavailable or broken persistence layer never breaks the status poll.
 */
export class SubagentSessionBridge {
  private readonly chains = new Map<string, Promise<void>>()
  private readonly catalogs = new Map<string, Set<string>>()
  private readonly live = new Map<string, LiveChild>()
  private readonly metas = new Map<string, HarnessSubagent>()
  private readonly writers = new Map<string, { readonly parentId: string; readonly writer: ChildTranscriptWriter }>()
  private disposed = false

  constructor(private readonly ctx: Context, private readonly engineId: string) {}

  /** Deterministic child Session id reported on the engine snapshot row. */
  childIdOf(parentId: string, subagentId: string): SessionId {
    return subagentChildId(parentId, this.engineId, subagentId)
  }

  private metaKey(parentId: string, subagentId: string): string {
    return `${parentId}\0${subagentId}`
  }

  /** Observe a status snapshot: remember coarse metadata and ensure its read-only child exists. */
  observe(parent: Agent, subagents: readonly HarnessSubagent[] | undefined): void {
    if (this.disposed || subagents === undefined || subagents.length === 0) return
    for (const subagent of subagents) {
      if (typeof subagent?.id !== 'string' || subagent.id === '') continue
      const key = this.metaKey(parent.id, subagent.id)
      const previous = this.metas.get(key)
      // Only coarse presentation fields are read from a snapshot; arbitrary adapter fields are ignored.
      this.metas.set(key, {
        ...previous === undefined ? {} : previous,
        id: subagent.id,
        status: subagent.status,
        ...typeof subagent.name === 'string' ? { name: subagent.name } : {},
        ...typeof subagent.role === 'string' ? { role: subagent.role } : {},
        ...typeof subagent.model === 'string' ? { model: subagent.model } : {},
        ...typeof subagent.startedAt === 'number' ? { startedAt: subagent.startedAt } : {},
        ...typeof subagent.finishedAt === 'number' ? { finishedAt: subagent.finishedAt } : {},
        ...typeof subagent.durationMs === 'number' ? { durationMs: subagent.durationMs } : {},
        ...typeof subagent.tokens === 'number' ? { tokens: subagent.tokens } : {},
        ...typeof subagent.parentId === 'string' ? { parentId: subagent.parentId } : {},
        ...typeof subagent.background === 'boolean' ? { background: subagent.background } : {},
      })
      const meta = this.metas.get(key)!
      this.enqueue(parent, () => this.ensure(parent, meta))
    }
  }

  /** Receive one incremental transcript event over the adapter's read-only child-session channel. */
  ingest(parent: Agent, event: HarnessSubagentSessionEvent): void {
    if (this.disposed || typeof event !== 'object' || event === null) return
    const subagentId = (event as { readonly subagentId?: unknown }).subagentId
    if (typeof subagentId !== 'string' || subagentId === '') return
    const key = this.metaKey(parent.id, subagentId)
    const previous = this.metas.get(key) ?? { id: subagentId, status: 'running' as const }
    let meta: HarnessSubagent = previous
    if (event.kind === 'start') {
      meta = {
        ...previous, id: subagentId, status: 'running',
        ...typeof event.name === 'string' ? { name: event.name } : {},
        ...typeof event.role === 'string' ? { role: event.role } : {},
        ...typeof event.model === 'string' ? { model: event.model } : {},
        ...typeof event.startedAt === 'number' ? { startedAt: event.startedAt } : {},
      }
    } else if (event.kind === 'end') {
      meta = {
        ...previous, id: subagentId, status: event.status,
        ...typeof event.finishedAt === 'number' ? { finishedAt: event.finishedAt } : {},
        ...typeof event.durationMs === 'number' ? { durationMs: event.durationMs } : {},
        ...typeof event.tokens === 'number' ? { tokens: event.tokens } : {},
      }
    }
    this.metas.set(key, meta)
    this.enqueue(parent, async () => {
      const live = await this.ensure(parent, meta)
      if (live === undefined) return
      let writer = this.writers.get(live.session.id)?.writer
      if (writer === undefined) {
        const existing = await live.session.readEvents().catch(() => [])
        writer = new ChildTranscriptWriter(live.session, this.engineId, subagentId, existing)
        this.writers.set(live.session.id, { parentId: parent.id, writer })
      }
      writer.apply(event)
      try { await this.sessionsFace()?.flush?.(live.session) } catch { /* flush is an optional durability hint */ }
    })
  }

  private sessionsFace(): SessionsFace | undefined {
    return this.ctx.get('sessions' as never) as unknown as SessionsFace | undefined
  }

  private enqueue(parent: Agent, task: () => Promise<unknown>): void {
    const parentId = parent.id
    const previous = this.chains.get(parentId) ?? Promise.resolve()
    const next = previous.then(task).then(() => undefined).catch((error: unknown) => {
      // A broken persistence layer must not break the status poll or the engine turn; the next event retries.
      this.loggerWarn(`subagent session bridge skipped an update: ${error instanceof Error ? error.message : String(error)}`)
    })
    this.chains.set(parentId, next)
    void next.finally(() => { if (this.chains.get(parentId) === next) this.chains.delete(parentId) })
  }

  private loggerWarn(message: string): void {
    try { this.ctx.logger.warn(message) } catch { /* logging is optional in embedded hosts */ }
  }

  private services(): { readonly data: SessionDataServiceFace; readonly sessions: SessionsFace } | undefined {
    const data = this.ctx.get('sessionData' as never) as unknown as SessionDataServiceFace | undefined
    const sessions = this.sessionsFace()
    if (data === undefined || sessions === undefined) return undefined
    if (typeof data.create !== 'function' || typeof data.open !== 'function') return undefined
    if (typeof sessions.prepare !== 'function' || typeof sessions.enter !== 'function' || typeof sessions.announce !== 'function') return undefined
    return { data, sessions }
  }

  private async knownCatalog(parent: Agent): Promise<Set<string>> {
    const cached = this.catalogs.get(parent.id)
    if (cached !== undefined) return cached
    const known = new Set<string>()
    try {
      const parentLog = parent.session as unknown as SessionFace
      const events = await parentLog.readEvents()
      for (const event of events) {
        if (event.type !== CATALOG_EVENT || typeof event.data !== 'object' || event.data === null) continue
        const childId = (event.data as { readonly childId?: unknown }).childId
        if (typeof childId === 'string') known.add(childId)
      }
    } catch (error: unknown) {
      // An unreadable parent log cannot prove absence; skip catalog writes rather than duplicate them.
      this.loggerWarn(`subagent catalog read failed for "${parent.id}": ${error instanceof Error ? error.message : String(error)}`)
      this.catalogs.set(parent.id, known)
      known.add('\u0000unreadable')
      return known
    }
    this.catalogs.set(parent.id, known)
    return known
  }

  private async ensure(parent: Agent, subagent: HarnessSubagent): Promise<LiveChild | undefined> {
    if (this.disposed) return undefined
    const services = this.services()
    if (services === undefined) return undefined
    const childId = this.childIdOf(parent.id, subagent.id)
    const known = await this.knownCatalog(parent)
    const live = await this.ensureChild(parent, subagent, childId, services)
    if (live === undefined || known.has(childId) || known.has('\u0000unreadable')) return live
    const label = subagentCatalogLabel(subagent)
    try {
      // Catalog schema v1 is the current schema that admits unnamed one-shot children; v3 only names
      // continuable/external children, neither of which an external-engine child may claim to be.
      const parentFace = parent.session as unknown as SessionFace
      parentFace.append(CATALOG_EVENT, {
        version: 1,
        childId,
        childCreatedAt: live.session.header.createdAt,
        mode: 'one-shot',
        ...label === undefined ? {} : { label },
      })
      known.add(childId)
      if (typeof services.sessions.flush === 'function') await services.sessions.flush(parent.session).catch(() => false)
    } catch (error: unknown) {
      this.loggerWarn(`subagent catalog append failed for "${childId}": ${error instanceof Error ? error.message : String(error)}`)
    }
    return live
  }

  private async ensureChild(parent: Agent, subagent: HarnessSubagent, childId: SessionId, services: { readonly data: SessionDataServiceFace; readonly sessions: SessionsFace }): Promise<LiveChild | undefined> {
    const live = this.live.get(childId)
    if (live !== undefined) return live
    const { data: service, sessions } = services
    let data: SessionDataFace | undefined
    let mode: 'create' | 'restore' = 'restore'
    try {
      data = await service.open(childId, { mode: 'write' })
    } catch (error: unknown) {
      if (errorName(error) !== 'SessionPersistenceNotFoundError') throw error
      const parentHeader = parent.session.header as { readonly cwd?: string }
      data = await service.create(childId, {
        ...parentHeader.cwd === undefined ? {} : { cwd: parentHeader.cwd },
        parentSession: parent.id,
        origin: 'subagent',
        delegationDepth: 1,
      })
      mode = 'create'
    }
    let detach: (() => void) | undefined
    try {
      const session = sessions.prepare(data, { mode })
      detach = sessions.enter(session)
      sessions.announce(session)
      if (mode === 'create') {
        const label = subagentCatalogLabel(subagent)
        // The child's own log carries its read-only identity; transcript content follows only via events.
        session.append(DESCRIPTOR_EVENT, {
          version: 3,
          mode: 'one-shot',
          provider: `harness-engine:${this.engineId}`,
          ...label === undefined ? {} : { label },
        })
      }
      if (typeof sessions.flush === 'function') await sessions.flush(session).catch(() => false)
      const child: LiveChild = { session, data, detach }
      this.live.set(childId, child)
      return child
    } catch (error: unknown) {
      detach?.()
      await data.close().catch(() => {})
      throw error
    }
  }

  /**
   * Close child flights still open for one released parent conversation, after its queued events have
   * been applied. Completed writers are untouched; a later start/prompt on the same child may reopen it.
   */
  async finalizeParent(parent: Agent): Promise<void> {
    if (this.disposed) return
    this.enqueue(parent, async () => {
      const sessions = this.sessionsFace()
      for (const [childId, record] of [...this.writers]) {
        if (record.parentId !== parent.id) continue
        try { record.writer.dispose() } catch (error: unknown) {
          this.loggerWarn(`subagent transcript finalization failed for "${childId}": ${error instanceof Error ? error.message : String(error)}`)
        }
        const live = this.live.get(childId)
        if (live !== undefined) {
          try { await sessions?.flush?.(live.session) } catch { /* flush is an optional durability hint */ }
        }
      }
    })
    const queued = this.chains.get(parent.id)
    if (queued !== undefined) await queued
  }

  /** Release bridge-owned child handles when the harness unloads. Sessions stay durable on disk. */
  async dispose(): Promise<void> {
    this.disposed = true
    await Promise.allSettled([...this.chains.values()])
    for (const record of this.writers.values()) record.writer.dispose()
    this.writers.clear()
    const children = [...this.live.values()]
    this.live.clear()
    for (const child of children) {
      try { child.detach() } catch { /* already detached by host teardown */ }
    }
    await Promise.allSettled(children.map(child => child.data.close()))
  }
}
