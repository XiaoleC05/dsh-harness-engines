import { randomUUID } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { brandString } from '@deepseek-ai/dsh-brand'
import { createAssistantMessage, createToolResultMessage, type ToolCallBlock, type ToolCallId } from '@deepseek-ai/dsh-llm'
import type { Session, SessionEvent } from '@deepseek-ai/dsh-session'
import type { ToolDefinition, ToolExecutionResult } from '@deepseek-ai/dsh-tools'
import type { JsonValue } from '@deepseek-ai/dsh-util-values'
import { executeToolBatch, ToolExecutionPipeline } from '@deepseek-ai/dsh-tools/pipeline'
import type { EngineTool } from './preferences.ts'
import type { HarnessEngineToolDetail } from './types.ts'

type Step = { turn: number; step: number }
const steps = new WeakMap<Session, Step>()

// 只走宿主执行流程，不加入模型的工具列表。
const snapshot: ToolDefinition = {
  name: 'harness_workspace_snapshot',
  description: '等待 DSH 完成本轮工作区快照，不读写文件。',
  parameters: { type: 'object', properties: {} },
  output: { schema: { type: 'boolean' }, render: () => [{ type: 'text', text: 'ready' }] },
  async execute() { return true },
}

export async function waitForSnapshot(ctx: Context, agent: Agent, signal: AbortSignal): Promise<void> {
  const { cwd, origin, delegationDepth } = agent.session.header
  if (!cwd || origin === 'subagent' || (delegationDepth ?? 0) > 0
    || !ctx.get('workspaceChanges' as never) || !ctx.get('tools')) return
  // DSH 在 tools/pre-execute 等待基线。
  const pipeline = new ToolExecutionPipeline(ctx, { get: name => name === snapshot.name ? snapshot : undefined })
  const batch = await executeToolBatch({ agent, signal, calls: [toolCall(snapshot.name, {})] }, pipeline)
  signal.throwIfAborted()
  const result = batch.results[0]?.result
  if (!result || result.isError) {
    throw new Error('未能准备 DSH 工作区快照。' + (result?.error?.message ?? '请检查工具权限。'))
  }
}

export function trackStep(session: Session, event: SessionEvent): void {
  if (event.type === 'step/start') steps.set(session, event.data)
  if (event.type === 'step/end' || event.type === 'turn/end') steps.delete(session)
}

/** The step currently open for a Session, when one has started and has not ended. */
export function currentStep(session: Session): Step | undefined {
  return steps.get(session)
}

export function toolCall(name: string, args: unknown): ToolCallBlock {
  return { type: 'tool-call', id: brandString<ToolCallId>('dsh-' + randomUUID()), name, arguments: JSON.stringify(args) }
}

// 让分叉到原生模型时仍有成对的调用和结果。
export function recordCalls(session: Session, calls: ToolCallBlock[]): Step | undefined {
  const log = steps.get(session)
  const route = session.requestContext()
  if (!log || !route || !calls.length) return
  const source = { provider: route.provider, model: route.model }
  session.append('assistant/message', {
    ...log, message: createAssistantMessage({ content: calls, source }), stream: [],
  }, { surfaceOp: 'append' })
  return log
}

/** 先显示活动，完成时把调用和结果一起写入对话。 */
export function beginTool(session: Session, call: ToolCallBlock) {
  const step = steps.get(session)
  if (!step || !session.requestContext()) return
  // The stored lifecycle requires an advertising assistant message before tool/call.
  if (!recordCalls(session, [call])) return
  const { seq } = session.append('tool/call', {
    ...step, callId: call.id, name: call.name, arguments: call.arguments,
  })
  return (result?: ToolExecutionResult) => {
    if (steps.get(session) !== step) return
    const message = createToolResultMessage({
      callId: call.id,
      content: result?.content ?? [{ type: 'text', text: '工具未返回结果，请先核对执行状态。' }],
      isError: result?.isError ?? true,
    })
    session.append('tool/result', {
      ...step, message,
      ...result?.error?.info && { error: result.error.info },
      ...result?.meta !== undefined && { meta: result.meta },
    }, { surfaceOp: 'append', sourceEventSeqs: [seq] })
  }
}

export interface ExternalTool {
  readonly callId: string
  readonly title: string
  readonly toolKind?: string | undefined
  readonly status: EngineTool['status']
  /** Display name of the engine, carried into the card when detail is present. */
  readonly engineName?: string | undefined
  /** Engine tool name, input, output, exit status, and diffs for this state. */
  readonly detail?: HarnessEngineToolDetail | undefined
}

export interface ExternalToolRecord {
  /** Replace the pending detail snapshot with a newer engine state; appends nothing. */
  update(detail: HarnessEngineToolDetail): void
  /** Append the result once; later states of the same call are ignored. */
  finish(status: 'completed' | 'failed' | 'unreported', detail?: HarnessEngineToolDetail): void
}

/** Keep live status and the tool result consistent when a backend omits the terminal update. */
export function unfinishedToolFailed(completed: boolean, detail?: { readonly error?: string; readonly exitCode?: number }): boolean {
  return !completed || !!detail?.error || (detail?.exitCode !== undefined && detail.exitCode !== 0)
}

const INPUT_CLIP = 24_000
const OUTPUT_CLIP = 32_000
const STRING_CLIP = 8_000
const DEPTH_CLIP = 8
const ITEMS_CLIP = 100

function clipText(text: string, max: number): string {
  if (text.length <= max) return text
  return text.slice(0, max) + `\n…[已截断 ${text.length - max} 字符]`
}

interface Budget { chars: number }

/** Copy an engine payload into JSON-safe, bounded data so a synthetic card never carries cycles or megabytes. */
function jsonSafe(value: unknown, depth: number, budget: Budget, ancestors = new WeakSet<object>()): unknown {
  if (value === null || typeof value === 'boolean') return value
  if (typeof value === 'number') return Number.isFinite(value) ? value : String(value)
  if (typeof value === 'bigint') return value.toString()
  if (typeof value === 'string') {
    const remaining = Math.max(0, INPUT_CLIP - budget.chars)
    const text = clipText(value, Math.min(STRING_CLIP, remaining))
    budget.chars += text.length
    return text
  }
  if (typeof value !== 'object' || value === undefined) return undefined
  if (depth >= DEPTH_CLIP) return '[嵌套过深]'
  if (ancestors.has(value)) return '[循环引用]'
  ancestors.add(value)
  try {
    if (Array.isArray(value)) {
      const out: unknown[] = []
      for (const item of value.slice(0, ITEMS_CLIP)) {
        if (budget.chars >= INPUT_CLIP) { out.push('[内容已截断]'); break }
        const clean = jsonSafe(item, depth + 1, budget, ancestors)
        if (clean !== undefined) out.push(clean)
      }
      if (value.length > ITEMS_CLIP) out.push(`…[其余 ${value.length - ITEMS_CLIP} 项已省略]`)
      return out
    }
    const source = value as Record<string, unknown>
    const out: Record<string, unknown> = {}
    const keys = Object.keys(source)
    for (const key of keys.slice(0, ITEMS_CLIP)) {
      if (budget.chars >= INPUT_CLIP) { out['…'] = '[内容已截断]'; break }
      let item: unknown
      try { item = source[key] } catch { continue }
      if (item === undefined || typeof item === 'function' || typeof item === 'symbol') continue
      const clean = jsonSafe(item, depth + 1, budget, ancestors)
      if (clean !== undefined) out[clipText(key, 200)] = clean
    }
    if (keys.length > ITEMS_CLIP) out['…'] = `[其余 ${keys.length - ITEMS_CLIP} 项已省略]`
    return out
  } catch {
    return '[无法序列化]'
  } finally {
    ancestors.delete(value)
  }
}

function mergeDetail(previous: HarnessEngineToolDetail | undefined, next: HarnessEngineToolDetail): HarnessEngineToolDetail {
  const defined = Object.fromEntries(Object.entries(next).filter(([, value]) => value !== undefined)) as Partial<HarnessEngineToolDetail>
  return { ...previous, ...defined }
}

/** Bound and copy the latest engine tool snapshot; undefined when the engine supplied nothing structured. */
export function sanitizeToolDetail(detail: HarnessEngineToolDetail | undefined): HarnessEngineToolDetail | undefined {
  if (!detail) return undefined
  const out: { -readonly [K in keyof HarnessEngineToolDetail]?: HarnessEngineToolDetail[K] } = {}
  if (typeof detail.name === 'string' && detail.name) out.name = clipText(detail.name, 200)
  if (detail.input !== undefined) out.input = jsonSafe(detail.input, 0, { chars: 0 })
  if (typeof detail.output === 'string') out.output = clipText(detail.output, OUTPUT_CLIP)
  if (detail.rawOutput !== undefined) out.rawOutput = jsonSafe(detail.rawOutput, 0, { chars: 0 })
  if (typeof detail.exitCode === 'number' && Number.isFinite(detail.exitCode)) out.exitCode = detail.exitCode
  if (typeof detail.signal === 'string' && detail.signal) out.signal = clipText(detail.signal, 80)
  if (Array.isArray(detail.diffs)) {
    out.diffs = detail.diffs.slice(0, 40).map(diff => ({
      path: clipText(String(diff?.path ?? ''), 500),
      oldText: typeof diff?.oldText === 'string' ? clipText(diff.oldText, 12_000) : null,
      newText: clipText(String(diff?.newText ?? ''), 12_000),
    }))
  }
  if (Array.isArray(detail.locations)) {
    out.locations = detail.locations.slice(0, 40).map(location => ({
      path: clipText(String(location?.path ?? ''), 500),
      ...typeof location?.line === 'number' && Number.isFinite(location.line) ? { line: location.line } : {},
    }))
  }
  if (typeof detail.description === 'string' && detail.description) out.description = clipText(detail.description, 500)
  if (typeof detail.error === 'string' && detail.error) out.error = clipText(detail.error, 2_000)
  return Object.keys(out).length ? out : undefined
}

/** A one-line, bounded summary for status rows; falls back to the engine title. */
export function summarizeToolDetail(detail: HarnessEngineToolDetail | undefined, fallback: string): string {
  const first = (value: string): string => value.split(/\r?\n/u).map(line => line.trim()).find(Boolean) ?? ''
  const text = (value: unknown): string | undefined => typeof value === 'string' && value.trim() ? first(value) : undefined
  let summary: string | undefined
  if (detail?.description) summary = first(detail.description)
  const input = detail?.input && typeof detail.input === 'object' && !Array.isArray(detail.input)
    ? detail.input as Record<string, unknown> : undefined
  if (!summary && input) {
    const command = input.command ?? input.cmd ?? input.commandLine ?? input.script
    if (typeof command === 'string') summary = first(command)
    else if (Array.isArray(command)) summary = command.map(part => String(part)).join(' ').trim()
    else {
      for (const key of ['file_path', 'filePath', 'path', 'target_file', 'pattern', 'query', 'url', 'uri', 'q']) {
        const picked = text(input[key])
        if (picked) { summary = picked; break }
      }
    }
  }
  if (!summary && detail?.diffs?.length) summary = detail.diffs.map(diff => diff.path).filter(Boolean).join(', ')
  if (!summary && detail?.locations?.length) summary = detail.locations.map(location => location.path).filter(Boolean).join(', ')
  if (!summary && detail?.name) summary = detail.name
  if (!summary) summary = fallback
  return clipText(first(summary), 160)
}

/**
 * Mirror one engine-run tool as native observation events. It never enters the model tool list,
 * so the host only renders the card and cannot execute the operation a second time.
 * @param session - active Session with a recorded request step.
 * @param engine - engine identity shown in the arguments body.
 * @param tool - engine-reported state; later states reuse the returned record.
 * @returns the result writer, or undefined outside a model step.
 */
export function beginExternalTool(session: Session, engine: string, tool: ExternalTool): ExternalToolRecord | undefined {
  const step = steps.get(session)
  const route = session.requestContext()
  if (!step || !route) return undefined
  let pending = sanitizeToolDetail(tool.detail)
  const args: Record<string, unknown> = {
    action: tool.title || tool.toolKind || '工具', engine,
    ...tool.toolKind === undefined ? {} : { kind: tool.toolKind },
  }
  if (pending) {
    if (tool.engineName) args.engineName = tool.engineName
    if (pending.name !== undefined) args.tool = pending.name
    if (pending.input !== undefined) args.input = pending.input
    if (pending.description !== undefined) args.description = pending.description
  }
  const call = toolCall('harness_external', args)
  // Advertise the call in a synthetic assistant message first; tool/call must follow it in the durable log.
  if (!recordCalls(session, [call])) return undefined
  const { seq } = session.append('tool/call', {
    ...step, callId: call.id, name: call.name, arguments: call.arguments,
  })
  let closed = false
  return {
    update(detail) {
      if (closed) return
      const clean = sanitizeToolDetail(detail)
      if (clean) pending = mergeDetail(pending, clean)
    },
    finish(status, detail) {
      if (closed) return
      closed = true
      if (detail) {
        const clean = sanitizeToolDetail(detail)
        if (clean) pending = mergeDetail(pending, clean)
      }
      const failed = status === 'failed' || (status === 'unreported' && unfinishedToolFailed(true, pending))
      const fallback = failed
        ? pending?.exitCode ? `命令退出码为 ${pending.exitCode}` : '执行失败'
        : status === 'unreported' ? '本轮已结束，引擎未报告该工具的最终结果。' : '已完成'
      const output = pending?.output || pending?.error || fallback
      const message = createToolResultMessage({
        callId: call.id, content: [{ type: 'text', text: output }],
        isError: failed,
      })
      session.append('tool/result', {
        ...step, message,
        ...pending === undefined ? {} : { meta: { harnessExternal: { detail: pending as unknown as JsonValue } } },
      }, { surfaceOp: 'append', sourceEventSeqs: [seq] })
    },
  }
}
