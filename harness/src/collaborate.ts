import { z } from 'zod'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { TurnMetrics } from './preferences.ts'

const label = z.string().trim().min(1).max(256)
const taskTypes = ['code', 'review', 'docs', 'general'] as const
type TaskType = typeof taskTypes[number]
const input = z.object({
  mode: z.enum(['compare', 'assign', 'relay']),
  prompt: z.string().trim().min(1).max(12000),
  routes: z.array(z.object({ provider: label, model: label, prefer: z.enum(taskTypes).optional() }).strict()).min(2).max(4),
  sessionId: z.string().min(1).max(512),
}).strict()

interface Activation {
  result: Promise<{ stopReason: string; diagnostic?: string; output: readonly { type: string; text?: string }[] }>
  dispose(): Promise<void>
}

function taskType(text: string): TaskType {
  const tag = /^\[(代码|code|文档|docs|审查|review|通用|general)\]/iu.exec(text)?.[1]?.toLowerCase()
  if (tag) return ({ 代码: 'code', 文档: 'docs', 审查: 'review', 通用: 'general' } as Record<string, TaskType>)[tag] ?? tag as TaskType
  if (/审查|复核|评审|review/iu.test(text)) return 'review'
  if (/文档|说明书|README|release notes|documentation/iu.test(text)) return 'docs'
  if (/实现|编写|修复|重构|单测|implement|fix|refactor|write tests/iu.test(text)) return 'code'
  return 'general'
}

export async function collaborate(ctx: Context, parent: Agent, payload: unknown, signal: AbortSignal, metrics: readonly TurnMetrics[]) {
  const { prompt, mode, routes, sessionId } = input.parse(payload)
  signal.throwIfAborted()
  const subagents = ctx.get('subagents' as never) as {
    startActivation(request: unknown): Promise<Activation>
    resolveMaxDepth?(): number
  } | undefined
  if (!subagents?.startActivation) throw new Error('subagents-unavailable')
  if (sessionId !== parent.id || new Set(routes.map(r => JSON.stringify([r.provider, r.model]))).size !== routes.length) throw new Error('invalid')
  await Promise.all(routes.map(async route => {
    if (!(await ctx.llm.listModels(route.provider)).some(m => m.id === route.model)) throw new Error('invalid')
  }))
  const run = async ({ provider, model }: typeof routes[number], text: string) => {
    signal.throwIfAborted()
    const aborted = Promise.withResolvers<never>()
    const stop = () => aborted.reject(signal.reason)
    try {
      const activation = await subagents.startActivation({
        provider: 'spawn', parent, signal, label: model, delivery: 'caller', agentOptions: { provider, model },
        maxDepth: subagents.resolveMaxDepth?.(),
        prompt: [{ type: 'text', text }],
      })
      signal.addEventListener('abort', stop, { once: true })
      if (signal.aborted) stop()
      try {
        const result = await Promise.race([activation.result, aborted.promise])
        signal.throwIfAborted()
        const reply = result.output.flatMap(block => block.type === 'text' && block.text ? [block.text] : []).join('\n')
        return { provider, model, status: result.stopReason,
          text: (reply || result.diagnostic || '未收到文字回复。').slice(0, 32000) }
      } finally {
        signal.removeEventListener('abort', stop)
        if (signal.aborted) await activation.dispose().catch(() => {})
      }
    } catch {
      signal.throwIfAborted()
      return { provider, model, status: 'error', text: '子代理执行失败，请检查模型、权限和并发上限。' }
    }
  }
  if (mode === 'relay') {
    const rows = []
    let previous = ''
    for (const route of routes) {
      const row = await run(route, previous ? prompt + '\n请复核上一个模型的结果并给出修订。\n' + previous : prompt)
      rows.push(row)
      if (row.status !== 'completed') break
      previous = row.text
    }
    return rows
  }
  const tasks = mode === 'assign' ? prompt.split(/\r?\n/u).map(value => value.trim()).filter(Boolean) : routes.map(() => prompt)
  if (tasks.length > 16) throw new Error('invalid')
  const assignments = routes.map((): number[] => [])
  if (mode === 'assign') {
    const durations = routes.map(route => {
      const recent = metrics.filter(m => m.provider === route.provider && m.model === route.model).slice(-6)
      return recent.length ? recent.reduce((total, m) => total + (m.status === 'completed' ? m.durationMs : 120000), 0) / recent.length : 60000
    })
    for (const [index, task] of tasks.entries()) {
      const kind = taskType(task)
      const matches = routes.flatMap((route, i) => route.prefer === kind ? [i] : [])
      const flexible = routes.flatMap((route, i) => !route.prefer ? [i] : [])
      const eligible = matches.length ? matches : flexible.length ? flexible : routes.map((_, i) => i)
      eligible.sort((a, b) => (assignments[a]!.length + 1) * durations[a]! - (assignments[b]!.length + 1) * durations[b]!)
      assignments[eligible[0]!]!.push(index)
    }
  } else {
    for (const [i, queue] of assignments.entries()) queue.push(i)
  }
  const results = new Array<Awaited<ReturnType<typeof run>> & { task: string }>(tasks.length)
  await Promise.all(routes.map(async (route, index) => {
    for (const i of assignments[index]!) {
      signal.throwIfAborted()
      const task = tasks[i]!
      results[i] = { ...await run(route, task), task }
    }
  }))
  return results
}
