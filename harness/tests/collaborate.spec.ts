import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { expect, it, vi } from 'vitest'
import { collaborate } from '../src/collaborate.ts'

type Request = { prompt: { text: string }[]; agentOptions: { provider: string; model: string } }
const routes = [
  { provider: 'pi', model: 'a', prefer: 'docs' },
  { provider: 'codex', model: 'b', prefer: 'code' },
  { provider: 'claude', model: 'c', prefer: 'review' },
]
const parent = { id: 'source' } as Agent
const sample = { prompt: 'hello', sessionId: parent.id, routes, mode: 'compare' }
const complete = (text: string) => ({ stopReason: 'completed', output: [{ type: 'text', text }] })
const ready = () => new AbortController().signal

function fixture() {
  const dispose = vi.fn(async () => {})
  const startActivation = vi.fn(async (request: Request) => ({
    result: Promise.resolve(complete('reply-' + request.agentOptions.model)), dispose,
  }))
  const ctx = {
    get: () => ({ startActivation, resolveMaxDepth: () => 2 }),
    llm: { listModels: async (provider: string) => routes.filter(r => r.provider === provider).map(r => ({ id: r.model })) },
  } as unknown as Context
  return { ctx, startActivation, dispose }
}

it('compares concurrently, retains successes in selection order and isolates launch errors', async () => {
  const { ctx, startActivation, dispose } = fixture()
  const delayed = Promise.withResolvers<ReturnType<typeof complete>>()
  startActivation.mockResolvedValueOnce({ result: delayed.promise, dispose }).mockRejectedValueOnce(new Error('internal'))
  const rows = collaborate(ctx, parent, sample, ready(), [])
  await vi.waitFor(() => expect(startActivation).toHaveBeenCalledTimes(3))
  expect(startActivation.mock.calls[2]![0]).toMatchObject({
    parent, delivery: 'caller', provider: 'spawn', maxDepth: 2, agentOptions: { provider: 'claude', model: 'c' },
  })
  delayed.resolve(complete('first'))
  expect(await rows).toMatchObject([
    { text: 'first', status: 'completed' }, { status: 'error', model: 'b' }, { text: 'reply-c' },
  ])
})

it('classifies tasks, respects explicit tags and passes each only once', async () => {
  const { ctx, startActivation } = fixture()
  const tasks = ['写 README', '[代码] 修复文档示例', '审查文档', '实现单测']
  const rows = await collaborate(ctx, parent, { ...sample, mode: 'assign', prompt: tasks.join('\n\n') }, ready(), [])
  expect(rows.map(r => r.model)).toEqual(['a', 'b', 'c', 'b'])
  expect(startActivation.mock.calls.map(([r]) => r.prompt[0]!.text).sort()).toEqual(tasks.sort())
})

it('uses recent durations for equally suitable routes', async () => {
  const { ctx } = fixture()
  const rows = await collaborate(ctx, parent, { ...sample, mode: 'assign', routes: routes.map(r => ({ ...r, prefer: 'general' })) },
    ready(), [{ ...routes[1]!, status: 'completed', durationMs: 10, started: 1, sessionId: 'source', engine: 'codex' }])
  expect(rows[0]?.model).toBe('b')
})

it('relays the previous answer and stops after a failed stage without losing earlier results', async () => {
  const { ctx, startActivation, dispose } = fixture()
  startActivation.mockResolvedValueOnce({ result: Promise.resolve(complete('draft')), dispose })
    .mockRejectedValueOnce(new Error('offline'))
  const rows = await collaborate(ctx, parent, { ...sample, mode: 'relay' }, ready(), [])
  expect(rows).toMatchObject([{ text: 'draft' }, { status: 'error' }])
  expect(startActivation.mock.calls[1]![0].prompt[0]!.text).toContain('draft')
  expect(startActivation).toHaveBeenCalledTimes(2)
})

it('disposes only active children and never launches a subsequent step on cancellation', async () => {
  const { ctx, startActivation, dispose } = fixture()
  const abort = new AbortController()
  startActivation.mockResolvedValueOnce({ result: new Promise(() => {}), dispose })
  const result = collaborate(ctx, parent, { ...sample, mode: 'relay' }, abort.signal, [])
  await vi.waitFor(() => expect(startActivation).toHaveBeenCalledOnce())
  abort.abort()
  await expect(result).rejects.toBe(abort.signal.reason)
  expect(startActivation).toHaveBeenCalledOnce()
  expect(dispose).toHaveBeenCalledOnce()
})

it('rejects an invalid session, duplicate models, unlisted models and oversized task lists before starting', async () => {
  const { ctx, startActivation } = fixture()
  for (const data of [{ sessionId: 'another' }, { routes: [routes[0], routes[0]] },
    { routes: [routes[1], { provider: 'unknown', model: 'a' }] }, { mode: 'assign', prompt: 'task\n'.repeat(17) }]) {
    await expect(collaborate(ctx, parent, { ...sample, ...data }, ready(), [])).rejects.toThrow('invalid')
  }
  expect(startActivation).not.toHaveBeenCalled()
})
