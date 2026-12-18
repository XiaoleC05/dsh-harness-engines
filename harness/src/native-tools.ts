import { randomUUID } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { brandString } from '@deepseek-ai/dsh-brand'
import { createAssistantMessage, createToolResultMessage, type ToolCallBlock, type ToolCallId } from '@deepseek-ai/dsh-llm'
import type { Session, SessionEvent } from '@deepseek-ai/dsh-session'
import type { ToolDefinition, ToolExecutionResult } from '@deepseek-ai/dsh-tools'
import { executeToolBatch, ToolExecutionPipeline } from '@deepseek-ai/dsh-tools/pipeline'
import type { EngineTool } from './preferences.ts'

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
}

export interface ExternalToolRecord {
  /** Append the result once; later states of the same call are ignored. */
  finish(status: 'completed' | 'failed'): void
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
  const call = toolCall('harness_external', {
    action: tool.title || tool.toolKind || '工具', engine,
    ...tool.toolKind === undefined ? {} : { kind: tool.toolKind },
  })
  // Advertise the call in a synthetic assistant message first; tool/call must follow it in the durable log.
  if (!recordCalls(session, [call])) return undefined
  const { seq } = session.append('tool/call', {
    ...step, callId: call.id, name: call.name, arguments: call.arguments,
  })
  let closed = false
  return {
    finish(status) {
      if (closed) return
      closed = true
      const message = createToolResultMessage({
        callId: call.id, content: [{ type: 'text', text: status === 'completed' ? '已完成' : '执行失败' }],
        isError: status === 'failed',
      })
      session.append('tool/result', { ...step, message }, { surfaceOp: 'append', sourceEventSeqs: [seq] })
    },
  }
}
