import { existsSync } from 'node:fs'
import { afterEach, expect, it, vi } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { HarnessEngine, HarnessEngineConversation, HarnessEngineOpenRequest } from '../src/types.ts'
import { diagnose, network, probeModel, probeModelReceipt } from '../src/diagnostics.ts'

const agent = { id: 'unrelated', session: { messages: ['private'] } } as unknown as Agent
const ctx = {} as Context
const route = { provider: 'fixture', model: 'm1' }
const ready = () => new AbortController().signal

function external(turn: HarnessEngineConversation['turn']) {
  const close = vi.fn(async () => {})
  const open = vi.fn(async (_args: HarnessEngineOpenRequest) => ({
    externalSessionId: 'fixture', closed: Promise.resolve(), close, turn,
  }))
  const engine = { id: 'fixture', displayName: 'Fixture', defaultModel: route,
    launch: { command: process.execPath, args: [] },
    routes: { fixture: { models: [{ id: 'm1' }] } }, open } as unknown as HarnessEngine
  return { target: { engine, env: {} }, open, close }
}

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals() })

it('runs a temporary external probe with no history, MCP, prompts or tool grants', async () => {
  const { target, open, close } = external(async request => {
    expect(request.text).toEqual(['Reply with only OK. Do not use tools.'])
    expect(request.images).toEqual([])
    expect(await request.decide({ title: 'write', toolName: 'write' })).toBe('deny')
    request.emit({ kind: 'text', text: 'OK' })
    return { kind: 'completed' }
  })
  expect(await probeModel(ctx, agent, route, ready(), target)).toMatch(/^模型已回复/u)
  const [input] = open.mock.calls[0]!
  expect(input).toEqual({ ...route, cwd: expect.stringContaining('dsh-probe-'), signal: expect.any(AbortSignal), env: {}, agent })
  expect(close).toHaveBeenCalledOnce()
  expect(existsSync(input.cwd)).toBe(false)
})

it('sanitizes failure details, even after a partial response or failure to start', async () => {
  const { target, open, close } = external(async request => {
    request.emit({ kind: 'text', text: 'partial' })
    return { kind: 'failed', code: 'HARNESS_ENGINE_AUTH_REQUIRED', message: 'private' }
  })
  expect(await probeModel(ctx, agent, route, ready(), target)).toMatch(/^认证失败/u)
  open.mockRejectedValueOnce(Object.assign(new Error('private'), { code: 'ENOENT' }))
  expect(await probeModel(ctx, agent, route, ready(), target)).toMatch(/^启动失败/u)
  expect(close).toHaveBeenCalledOnce()
  for (const [input] of open.mock.calls) expect(existsSync(input.cwd)).toBe(false)
})

it.each([true, false])('closes even an unresponsive turn after manual cancellation or timeout (%s)', async manual => {
  const entered = Promise.withResolvers<void>()
  const { target, open, close } = external(async () => {
    entered.resolve()
    return new Promise(() => {})
  })
  const user = new AbortController()
  const timer = new AbortController()
  const timeout = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(timer.signal)
  const result = probeModel(ctx, agent, route, user.signal, target)
  await entered.promise
  expect(timeout).toHaveBeenCalledWith(45000)
  if (manual) {
    user.abort()
    await expect(result).rejects.toBe(user.signal.reason)
  } else {
    timer.abort()
    await expect(result).resolves.toMatch(/超过 45 秒/u)
  }
  expect(close).toHaveBeenCalledOnce()
  expect(existsSync(open.mock.calls[0]![0].cwd)).toBe(false)
})

it('sends one native prompt and does not treat an interrupted response as success', async () => {
  const stream = vi.fn().mockReturnValueOnce([
    { type: 'text-delta', text: 'OK' }, { type: 'finish', reason: { kind: 'stop' } },
  ]).mockReturnValueOnce([
    { type: 'text-delta', text: 'partial' }, { type: 'finish', reason: { kind: 'error', failure: { code: '401' } } },
  ]).mockReturnValueOnce([{ type: 'text-delta', text: 'partial' }])
  const context = { llm: { stream } } as unknown as Context
  await expect(probeModel(context, agent, route, ready())).resolves.toMatch(/^模型已回复/u)
  expect(stream.mock.calls[0]![0]).toEqual({ ...route, signal: expect.any(AbortSignal), maxTokens: 64,
    messages: [{ role: 'user', content: [{ type: 'text', text: 'Reply with only OK. Do not use tools.' }] }] })
  await expect(probeModel(context, agent, route, ready())).resolves.toMatch(/^认证失败/u)
  await expect(probeModel(context, agent, route, ready())).resolves.toMatch(/^模型未正常回复/u)
})

it('checks installation without opening a conversation and requests only the service origin', async () => {
  const fetch = vi.fn(async () => ({ status: 401 }))
  vi.stubGlobal('fetch', fetch)
  const { target, open } = external(async () => ({ kind: 'completed' }))
  expect(await diagnose(target.engine, ready())).toMatchObject({ installed: '已安装', models: '已配置 m1' })
  expect(open).not.toHaveBeenCalled()
  await expect(network('https://example.test/v1?query=private', ready())).resolves.toBe('地址可达 (HTTP 401)')
  await expect(network('https://account@example.test', ready())).resolves.toBe('需检查地址')
  expect(fetch).toHaveBeenCalledExactlyOnceWith('https://example.test', expect.objectContaining({ method: 'HEAD', redirect: 'manual' }))
})

it('reports accepted and completed from external CLI delivery while leaving upstream unconfirmed', async () => {
  const { target } = external(async request => {
    expect(request.text).toEqual(['Reply with only OK. Do not use tools.'])
    request.delivered()
    request.emit({ kind: 'text', text: 'OK' })
    return { kind: 'completed' }
  })
  const receipt = await probeModelReceipt(ctx, agent, route, ready(), target)
  expect(receipt).toMatchObject({ accepted: true, completed: true, upstreamConfirmed: false })
  expect(receipt.message).toMatch(/^模型已回复/u)
})

it('keeps accepted true but completed false for failures after the CLI accepted the probe', async () => {
  const { target } = external(async request => {
    request.delivered()
    request.emit({ kind: 'text', text: 'partial' })
    return { kind: 'failed', code: 'HARNESS_ENGINE_AUTH_REQUIRED', message: 'private' }
  })
  const receipt = await probeModelReceipt(ctx, agent, route, ready(), target)
  expect(receipt).toMatchObject({ accepted: true, completed: false, upstreamConfirmed: false })
  expect(receipt.message).toMatch(/^认证失败/u)

  const beforeDelivery = external(async () => ({ kind: 'failed', code: 'HARNESS_ENGINE_AUTH_REQUIRED', message: 'private' }))
  expect(await probeModelReceipt(ctx, agent, route, ready(), beforeDelivery.target))
    .toMatchObject({ accepted: false, completed: false, upstreamConfirmed: false })
})

it('reports native stream progress without treating accepted or completed as upstream confirmation', async () => {
  const stream = vi.fn().mockReturnValueOnce([
    { type: 'text-delta', text: 'OK' }, { type: 'finish', reason: { kind: 'stop' } },
  ]).mockReturnValueOnce([
    { type: 'text-delta', text: 'partial' }, { type: 'finish', reason: { kind: 'error', failure: { code: '401' } } },
  ])
  const context = { llm: { stream } } as unknown as Context
  const completed = await probeModelReceipt(context, agent, route, ready())
  expect(completed).toMatchObject({ accepted: true, completed: true, upstreamConfirmed: false })
  const failed = await probeModelReceipt(context, agent, route, ready())
  expect(failed).toMatchObject({ accepted: true, completed: false, upstreamConfirmed: false })
  expect(failed.message).toMatch(/^认证失败/u)
})

it('returns a timeout as completed false, keeping accepted when the CLI already accepted it', async () => {
  const entered = Promise.withResolvers<void>()
  const { target } = external(async request => {
    request.delivered()
    entered.resolve()
    return new Promise(() => {})
  })
  const timer = new AbortController()
  const timeout = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(timer.signal)
  const result = probeModelReceipt(ctx, agent, route, ready(), target)
  await entered.promise
  expect(timeout).toHaveBeenCalledWith(45000)
  timer.abort()
  const receipt = await result
  expect(receipt).toMatchObject({ accepted: true, completed: false, upstreamConfirmed: false })
  expect(receipt.message).toMatch(/超过 45 秒/u)
})

it('reports an installed OpenCode runtime row and its configured default model', async () => {
  const engine = {
    id: 'opencode', displayName: 'OpenCode',
    launch: { command: process.execPath, args: [] },
    defaultModel: { provider: 'opencode', model: 'opencode/big-pickle' },
    routes: { opencode: { models: [{ id: 'opencode/big-pickle', name: 'Big Pickle' }] } },
  } as unknown as HarnessEngine
  await expect(diagnose(engine, ready())).resolves.toMatchObject({
    name: 'OpenCode', installed: '已安装', models: '已配置 opencode/big-pickle', auth: '由引擎 CLI 管理', network: '由引擎 CLI 管理',
  })
})

it('reports an installed Kimi Code runtime row with the Kimi Code check name and default k3 model', async () => {
  const engine = {
    id: 'kimi-code', displayName: 'Kimi Code',
    launch: { command: process.execPath, args: [] },
    defaultModel: { provider: 'kimi-code', model: 'kimi-code/k3' },
    routes: { 'kimi-code': { models: [{ id: 'kimi-code/k3', name: 'K3' }] } },
  } as unknown as HarnessEngine
  await expect(diagnose(engine, ready())).resolves.toMatchObject({
    name: 'Kimi Code', installed: '已安装', models: '已配置 kimi-code/k3', auth: '由引擎 CLI 管理', network: '由引擎 CLI 管理',
  })
})
