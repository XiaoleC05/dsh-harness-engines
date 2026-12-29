import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { Context } from '@deepseek-ai/cordis'
import Group from '@deepseek-ai/cordis-plugin-group'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Agent, AgentHandle } from '@deepseek-ai/dsh-agent'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import AgentPresets from '@deepseek-ai/dsh-agent-preset-registry'
import { brandString } from '@deepseek-ai/dsh-brand'
import HarnessService from '../../harness/src/index.ts'
import type { HarnessEngineEvent, HarnessEngineTurnRequest } from '../../harness/src/types.ts'
import { createUserMessage, type Message, type ReasoningEffortId } from '@deepseek-ai/dsh-llm'
import type { SessionId } from '@deepseek-ai/dsh-session'
import * as JsonlSessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import LocalSubprocessRuntime from '@deepseek-ai/dsh-subprocess-local'
import UserApproval from '@deepseek-ai/dsh-user-approval'
import * as acp from '../src/index.ts'
import { conversationArgv, openAcpConversation, promptUsageReading, stopOutcome, turnUsage, type AcpConversationSpec, type AcpModelSelectionReceipt } from '../src/conversation.ts'

const mockAgent = fileURLToPath(new URL('./mock-acp-agent.ts', import.meta.url))
const TIMEOUT = 60_000

interface Rig {
  readonly ctx: Context
  readonly state: string
  readonly engine: { dispose(): Promise<void> }
  create(id: string, effort?: string, model?: string): Promise<AgentHandle>
  starts(): string[]
}

const contexts: Context[] = []
const directories: string[] = []

afterEach(async () => {
  for (const ctx of contexts.splice(0)) await ctx.fiber.dispose()
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true })
})

function directory(prefix: string): string {
  const path = mkdtempSync(join(tmpdir(), prefix))
  directories.push(path)
  return path
}

async function rig(options: { env?: Record<string, string>; engine?: Partial<acp.Config>; approval?: boolean; brief?: string; custom?: boolean; model?: string } = {}): Promise<Rig> {
  const state = directory('dsh-acp-state-')
  const sessions = directory('dsh-acp-sessions-')
  const workspace = directory('dsh-acp-workspace-')
  const ctx = new Context()
  contexts.push(ctx)
  ctx.baseUrl = new URL('./', import.meta.url).href
  await ctx.plugin(Loader)
  ctx.loader.builtins.group = Group
  // These tests assert the echoed turn input, so only an explicit brief contributes a prompt.
  await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false } })
  if (options.brief !== undefined) ctx.systemPrompt.section({ name: 'test-brief', order: 1, text: options.brief })
  await ctx.plugin(JsonlSessionPersistence, { root: sessions, compression: 'none' })
  await ctx.plugin(AgentLoop, {})
  await ctx.plugin(AgentPresets, { default: 'harness-mock' })
  await ctx.plugin({
    inject: ['agentPresets'],
    async* apply(child: Context) { yield await child.agentPresets.register({ id: 'harness-mock', plugins: [] }) },
  })
  if (options.approval === true) {
    await ctx.plugin(UserApproval)
    ctx.on('approval/request', () => Promise.resolve('allowed-once' as const))
  }
  await ctx.plugin(LocalSubprocessRuntime)
  await ctx.plugin(HarnessService, options.custom ? { customEngines: [{
    id: 'acp-demo', name: '本机示例', command: process.execPath, args: [mockAgent, '--mock-state', state], model: 'm1-high',
  }] } : {})
  const mockRoute = {
    displayName: 'Mock ACP',
    models: [{ id: 'm1', name: 'Mock 1', contextWindow: 500_000, efforts: ['low', 'high'] }],
    ...options.engine?.routes?.mock,
    env: { MOCK_STATE_DIR: state, ...options.env, ...options.engine?.routes?.mock?.env },
  }
  const engine = ctx.plugin(acp, {
    engine: 'mock',
    displayName: 'Mock ACP',
    preset: 'harness-mock',
    command: process.execPath,
    args: [mockAgent],
    configOptions: { model: 'model' },
    ...options.engine,
    routes: { ...options.engine?.routes, mock: mockRoute },
  })
  await engine
  return {
    ctx,
    state,
    engine,
    create: async (id, effort, model) => ctx.agents.create({
      sessionId: brandString<SessionId>(id),
      agentOptions: {
        provider: 'mock',
          model: model ?? options.model ?? 'm1',
        ...effort === undefined ? {} : { reasoningEffort: brandString<ReasoningEffortId>(effort) },
      },
      meta: { cwd: workspace, agentPreset: 'harness-mock' },
      setup: async (agentCtx: Context) => { await ctx.agentPresets.mount(agentCtx, 'harness-mock') },
    }),
    starts: () => {
      const log = join(state, 'starts.log')
      return existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n') : []
    },
  }
}

async function send(agent: Agent, text: string): Promise<void> {
  agent.followup(createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } }))
  await agent.whenIdle()
}

function assistants(agent: Agent): Extract<Message, { role: 'assistant' }>[] {
  return agent.session.deriveMessages()
    .filter((message): message is Extract<Message, { role: 'assistant' }> => message.role === 'assistant')
    // Synthetic call ads for engine tool cards carry no prose; they are not assistant replies.
    .filter(message => message.content.some(block => block.type !== 'tool-call'))
}

function textOf(message: Extract<Message, { role: 'assistant' }> | undefined, type: 'text' | 'reasoning' = 'text'): string {
  return (message?.content ?? []).flatMap(block => block.type === type ? [block.text] : []).join('')
}

async function lastTurnEnd(agent: Agent): Promise<unknown> {
  return (await agent.session.readEvents()).filter(event => event.type === 'turn/end').at(-1)?.data
}

function prompts(state: string): string[] {
  const file = join(state, 'prompts.log')
  return existsSync(file) ? readFileSync(file, 'utf8').trim().split('\n').filter(Boolean) : []
}

describe('harness ACP engine', () => {
  it('registers a custom engine, selects an advertised model and releases its process and routes', async () => {
    const { ctx, state, starts, engine } = await rig({ custom: true })
    expect((await ctx.llm.listModels('acp-demo')).map(row => row.id)).toEqual(['m1-high'])
    const { agent } = await ctx.agents.create({
      sessionId: brandString<SessionId>('custom-acp'),
      agentOptions: { provider: 'acp-demo', model: 'm1-high' }, meta: { cwd: state },
    })
    await send(agent, 'custom')
    expect(textOf(assistants(agent)[0])).toContain('custom model=m1-high')
    expect(ctx.harness.bindingOf(agent.session)?.engine).toBe('acp-demo')
    await send(agent, 'again')
    expect(textOf(assistants(agent)[1])).toContain('custom | again')
    expect(starts()).toHaveLength(1)
    await engine.dispose()
    expect(ctx.harness.processStatus(agent.id)).toBeNull()
    expect(ctx.llm.listProviders().some(row => row.id === 'acp-demo')).toBe(false)
  })

  it.each(['1', 'config'])('uses modes and slash commands announced by the agent, keeping usage separate from occupancy (%s)', async (modes) => {
    const { ctx, create, state } = await rig({ env: { MOCK_MODES: modes } })
    const { agent } = await create('acp-plan')
    const control = (method: string, value = '') => Reflect.get(ctx.harness, 'operate').call(
      ctx.harness, method, { sessionId: agent.id, value }, new AbortController().signal)
    await send(agent, 'plan')
    expect(ctx.harness.processStatus(agent.id)).toMatchObject({
      mode: 'ask', modes: ['ask', 'plan'], plan: ['进行中 · 整理代码'], contextUsed: 2000, contextWindow: 8000,
    })
    const event = (await agent.session.readEvents()).filter(event => event.type === 'assistant/message').at(-1)
    expect(event?.data.usage).toMatchObject({
      inputTokens: 445, outputTokens: 200, cacheReadTokens: 123, cacheWriteTokens: 32, reasoningTokens: 80, totalTokens: 800,
    })
    expect((await control('overview')).metrics[0].costUsd).toBe(0.25)
    await expect(control('mode', 'unknown')).rejects.toThrow('unsupported')
    await control('mode', 'plan')
    expect(readFileSync(join(state, 'mode'), 'utf8')).toBe('plan')
    expect(ctx.harness.processStatus(agent.id)?.mode).toBe('plan')
    await control('compact')
    expect(ctx.harness.processStatus(agent.id)?.contextUsed).toBe(300)
  })

  it('uses host questions for a session-bound ACP form and rejects invalid answers', async () => {
    const { ctx, create } = await rig()
    ctx.provide('userQuestions' as never, { ask: async () => ({ answers: [
      { id: 'color', selected: ['绿'] }, { id: 'count', selected: [], custom: '3' },
    ] }) } as never)
    const { agent } = await create('acp-questions')
    await send(agent, 'ask-user')
    expect(textOf(assistants(agent).at(-1))).toContain('"color":"绿","count":3')
    await send(agent, 'invalid-form')
    expect(textOf(assistants(agent).at(-1))).toContain('"action":"decline"')
  })

  it('ignores inconsistent counts and accepts separate cache buckets', () => {
    expect(turnUsage({ inputTokens: -10, outputTokens: 12, totalTokens: 2 })).toBeUndefined()
    expect(turnUsage({ inputTokens: 20, outputTokens: 10, cachedReadTokens: 15, totalTokens: 45 }))
      .toMatchObject({ inputTokens: 20, cacheReadTokens: 15, outputTokens: 10, totalTokens: 45 })
  })

  it('maps Grok private metadata usage and flags multi-call aggregates', () => {
    const single = promptUsageReading({ usage: undefined, _meta: { usage: {
      inputTokens: 17952, outputTokens: 34, totalTokens: 17986, cachedReadTokens: 2560,
      cacheCreationTokens: 0, reasoningTokens: 33, modelCalls: 1,
    } } })
    expect(single?.aggregated).toBe(false)
    expect(turnUsage(single?.usage)).toEqual({
      inputTokens: 15392, outputTokens: 34, totalTokens: 17986, cacheReadTokens: 2560, cacheWriteTokens: 0, reasoningTokens: 33,
    })
    const aggregate = promptUsageReading({ usage: undefined, _meta: { usage: {
      inputTokens: 26158, outputTokens: 643, totalTokens: 26801, cachedReadTokens: 13056,
      cacheCreationTokens: 0, reasoningTokens: 588, modelCalls: 2,
    } } })
    expect(aggregate?.aggregated).toBe(true)
    const usage = turnUsage(aggregate?.usage)
    expect((usage?.inputTokens ?? 0) + (usage?.cacheReadTokens ?? 0) + (usage?.cacheWriteTokens ?? 0)).toBe(26158)
    expect(usage?.outputTokens).toBe(643)
    // Standard ACP usage wins; absent or inconsistent readings stay unknown.
    expect(promptUsageReading({ usage: { inputTokens: 1, outputTokens: 2, totalTokens: 3 } })).toEqual({
      usage: { inputTokens: 1, outputTokens: 2, totalTokens: 3 }, aggregated: false,
    })
    expect(promptUsageReading({
      usage: { inputTokens: 8100, outputTokens: 30949, totalTokens: 3_201_725, cachedReadTokens: 3_162_676 },
      _meta: { zcode: { usage: { modelRequestCount: 25 } } },
    })?.aggregated).toBe(true)
    expect(promptUsageReading({
      usage: { inputTokens: 9000, outputTokens: 1200, totalTokens: 602_200, cachedReadTokens: 592_000 },
      _meta: { 'minimax-code/turn': { turnId: 't1', runId: 'acp_t1' } },
    })?.aggregated).toBe(true)
    expect(promptUsageReading({
      usage: { inputTokens: 2400, outputTokens: 300, totalTokens: 2700, cachedReadTokens: 400 },
      _meta: { usage: { modelCalls: 2 } },
    })?.aggregated).toBe(true)
    expect(promptUsageReading({
      usage: { inputTokens: 2400, outputTokens: 300, totalTokens: 2700, cachedReadTokens: 400 },
      _meta: { modelCalls: 2 },
    })?.aggregated).toBe(true)
    expect(promptUsageReading({ _meta: { usage: { inputTokens: 1 } } })).toBeUndefined()
    const flat = promptUsageReading({ _meta: {
      inputTokens: 26158, outputTokens: 643, totalTokens: 26801, cachedReadTokens: 13056,
      cacheCreationTokens: 0, reasoningTokens: 588, modelCalls: 2,
    } })
    expect(flat?.aggregated).toBe(true)
    expect(turnUsage(flat?.usage)?.outputTokens).toBe(643)
  })
  it('mounts the Host tool endpoint on the session it creates', async () => {
    const { state, create } = await rig()
    const { agent } = await create('acp-mcp')
    await send(agent, 'hello')
    expect(JSON.parse(readFileSync(join(state, 'mcp.json'), 'utf8'))).toEqual([
      { type: 'http', name: 'dsh', url: expect.stringMatching(/\/mcp$/u),
        headers: [{ name: 'authorization', value: expect.stringMatching(/^Bearer [0-9a-f]+$/u) }] },
    ])
  })

  it('replaces the context reading after compaction without billing it as a new request', async () => {
    const { ctx, create } = await rig()
    const { agent } = await create('acp-usage')
    await send(agent, 'usage')
    expect(ctx.harness.processStatus(agent.id)).toMatchObject({ contextUsed: 48000, contextWindow: 96000 })
    await send(agent, 'compacted')
    expect(ctx.harness.processStatus(agent.id)).toMatchObject({ contextUsed: 8000, contextWindow: 96000 })
    const messages = (await agent.session.readEvents()).filter(event => event.type === 'assistant/message')
    expect(messages.at(-1)?.data.usage).toBeUndefined()
  })

  it.each([
    { engine: 'zcode', configured: 1_000_000, expected: 1_000_000 },
    { engine: 'zcode', configured: 512_000, expected: 512_000 },
    { engine: 'zcode', configured: undefined, expected: 200_000 },
    { engine: 'mock', configured: 1_000_000, expected: 200_000 },
  ])('resolves $engine capacity for a new session with $configured configured and 200K reported', async ({ engine, configured, expected }) => {
    const model = 'zcode-bigmodel\\glm-5.3-flash'
    const { ctx, create } = await rig({
      model,
      env: { MOCK_MODELS: model },
      engine: { engine, routes: { mock: { displayName: 'Mock ACP', models: [
        { id: model, ...configured === undefined ? {} : { contextWindow: configured } },
      ] } } },
    })
    const { agent } = await create('acp-context-window')
    await send(agent, 'usage-200k')
    expect(ctx.harness.processStatus(agent.id)).toMatchObject({ contextUsed: 48_000, contextWindow: expected })
    expect(agent.session.requestContext()?.contextWindow).toBe(expected)
    await send(agent, 'compacted-200k')
    expect(ctx.harness.processStatus(agent.id)).toMatchObject({ contextUsed: 8_000, contextWindow: expected })
    expect(agent.session.requestContext()?.contextWindow).toBe(expected)
    if (configured === expected) {
      const events = (await agent.session.readEvents()).filter(event => event.type === 'request/context')
      expect(events.map(event => event.data.contextWindow)).not.toContain(200_000)
    }
  })

  it('keeps a confirmed ZCode window when a later compaction reports the initial 200K size', async () => {
    const { ctx, create } = await rig({ engine: { engine: 'zcode' } })
    const { agent } = await create('acp-zcode-resized')
    await send(agent, 'usage')
    expect(ctx.harness.processStatus(agent.id)).toMatchObject({ contextUsed: 48_000, contextWindow: 96_000 })
    await send(agent, 'compacted-200k')
    expect(ctx.harness.processStatus(agent.id)).toMatchObject({ contextUsed: 8_000, contextWindow: 96_000 })
    expect(agent.session.requestContext()?.contextWindow).toBe(96_000)
  })

  it('publishes Grok metadata usage for one call but only bills a multi-call aggregate', async () => {
    const { ctx, create } = await rig()
    const { agent } = await create('acp-grok-usage')
    await send(agent, 'grok-single')
    let messages = (await agent.session.readEvents()).filter(event => event.type === 'assistant/message')
    expect(messages.at(-1)?.data.usage).toEqual({
      inputTokens: 1000, outputTokens: 120, totalTokens: 1320, cacheReadTokens: 200, cacheWriteTokens: 0, reasoningTokens: 90,
    })
    expect(ctx.harness.processStatus(agent.id)).toMatchObject({ contextUsed: 1200, contextWindow: 500_000 })
    let rows = (await agent.session.readEvents()).filter(event => event.type === 'plugin:harness/turn')
    expect(rows.at(-1)?.data).toMatchObject({ input: 1200, output: 120 })

    await send(agent, 'grok-multi')
    messages = (await agent.session.readEvents()).filter(event => event.type === 'assistant/message')
    expect(messages.at(-1)?.data.usage).toBeUndefined()
    // The aggregate 2400 is two prompts, never the latest occupancy; fall back to estimation until a real reading.
    expect(ctx.harness.processStatus(agent.id)?.contextUsed).toBeUndefined()
    expect(ctx.harness.processStatus(agent.id)?.contextWindow).toBe(500_000)
    rows = (await agent.session.readEvents()).filter(event => event.type === 'plugin:harness/turn')
    expect(rows.at(-1)?.data).toMatchObject({ input: 2400, output: 300 })
  })

  it.each([
    { promptText: 'zcode-total', used: 187_500, size: 1_000_000, turnInput: 3_170_776, turnOutput: 30_949, cacheRead: 3_162_676 },
    { promptText: 'minimax-total', used: 91_234, size: 400_000, turnInput: 601_000, turnOutput: 1200, cacheRead: 592_000 },
  ])('bills $promptText turn-cumulative response.usage without reporting it as context occupancy', { timeout: TIMEOUT }, async ({ promptText, used, size, turnInput, turnOutput, cacheRead }) => {
    const { ctx, create } = await rig()
    const { agent } = await create(`acp-cumulative-${promptText}`)
    await send(agent, promptText)
    expect(ctx.harness.processStatus(agent.id)).toMatchObject({ contextUsed: used, contextWindow: size })
    const events = await agent.session.readEvents()
    const messages = events.filter(event => event.type === 'assistant/message')
    expect(messages.at(-1)?.data.usage).toBeUndefined()
    expect(agent.session.requestContext()?.contextWindow).toBe(size)
    const rows = events.filter(event => event.type === 'plugin:harness/turn')
    expect(rows.at(-1)?.data).toMatchObject({
      input: turnInput, output: turnOutput,
      stats: { uncachedInputTokens: promptText === 'zcode-total' ? 8100 : 9000, cacheReadTokens: cacheRead, usageComplete: true },
    })
  })

  it('treats prompt-side usage larger than the known context window as billing totals', { timeout: TIMEOUT }, async () => {
    const { ctx, create } = await rig()
    const { agent } = await create('acp-window-overflow-usage')
    await send(agent, 'window-overflow-usage')
    expect(ctx.harness.processStatus(agent.id)?.contextUsed).toBeUndefined()
    const events = await agent.session.readEvents()
    expect(events.filter(event => event.type === 'assistant/message').at(-1)?.data.usage).toBeUndefined()
    const rows = events.filter(event => event.type === 'plugin:harness/turn')
    expect(rows.at(-1)?.data).toMatchObject({ input: 3_171_392, output: 4036 })
  })

  it('honors cumulativePromptUsage config for standard response.usage without metadata markers', { timeout: TIMEOUT }, async () => {
    const { ctx, create } = await rig({ engine: { cumulativePromptUsage: true } })
    const { agent } = await create('acp-cumulative-config')
    await send(agent, 'plan')
    expect(ctx.harness.processStatus(agent.id)).toMatchObject({ contextUsed: 2000, contextWindow: 8000 })
    const events = await agent.session.readEvents()
    expect(events.filter(event => event.type === 'assistant/message').at(-1)?.data.usage).toBeUndefined()
    expect(events.filter(event => event.type === 'plugin:harness/turn').at(-1)?.data).toMatchObject({ input: 600, output: 200 })
  })

  it('keeps a valid usage_update.used reading when size is zero or unknown', { timeout: TIMEOUT }, async () => {
    const { ctx, create } = await rig()
    const { agent } = await create('acp-usage-zero-size')
    await send(agent, 'usage-zero-size')
    expect(ctx.harness.processStatus(agent.id)).toMatchObject({ contextUsed: 64_000, contextWindow: 500_000 })
    expect(agent.session.requestContext()?.contextWindow).toBe(500_000)
  })

  it('keeps one agent process and ACP session across turns', { timeout: TIMEOUT }, async () => {
    const { create, starts } = await rig()
    const { agent } = await create('acp-turns')

    await send(agent, 'first')
    await send(agent, 'second')
    expect(assistants(agent).map(message => textOf(message))).toEqual([
      'turn 1: first model=m1 effort=-',
      'turn 2: first | second model=m1 effort=-',
    ])
    expect(textOf(assistants(agent)[0], 'reasoning')).toBe('thinking')
    const allEvents = await agent.session.readEvents()
    const calls = allEvents.filter(event => event.type === 'tool/call')
    // Two turns, one engine-owned tool each, recorded beside native assistant blocks instead of inside reasoning.
    expect(calls).toHaveLength(2)
    expect(calls[0]?.data).toMatchObject({ name: 'harness_external' })
    // Synthetic arguments carry no engine identity; parse so the comparison does not depend on key order.
    expect(JSON.parse((calls[0]?.data as { arguments: string }).arguments)).toEqual({ action: 'Read README.md', kind: 'read', description: 'Read README.md' })
    expect(allEvents.filter(event => event.type === 'tool/result')).toHaveLength(2)
    expect(starts()).toHaveLength(1)
  })

  it('records structured ACP tool details across tool_call updates', { timeout: TIMEOUT }, async () => {
    interface ToolResultData {
      message: { role: string; isError: boolean; content: { type: string; text?: string }[] }
      meta?: { harnessExternal?: { detail?: Record<string, unknown> } }
    }
    const { create } = await rig()
    const { agent } = await create('acp-tool-details')
    await send(agent, 'tool-details')
    const allEvents = await agent.session.readEvents()
    const calls = allEvents
      .filter(event => event.type === 'tool/call')
      .map(event => JSON.parse((event.data as unknown as { arguments: string }).arguments) as Record<string, unknown>)
    const results = allEvents
      .filter(event => event.type === 'tool/result')
      .map(event => event.data as unknown as ToolResultData)
    const resultOf = (name: string): ToolResultData | undefined =>
      results.find(result => result.meta?.harnessExternal?.detail?.name === name)
    const detailOf = (name: string): Record<string, unknown> | undefined => resultOf(name)?.meta?.harnessExternal?.detail

    // Read: rawInput and name come from tool_call; text content, rawOutput, and locations arrive in later updates.
    expect(calls.find(call => call.tool === 'read_file')).toEqual({
      action: 'Read src/app.ts', kind: 'read', tool: 'read_file',
      input: { path: 'src/app.ts' }, description: 'Read src/app.ts',
    })
    expect(resultOf('read_file')?.message).toMatchObject({ role: 'tool', isError: false, content: [{ type: 'text', text: 'const a = 1\n[image: image/png]' }] })
    expect(detailOf('read_file')).toEqual({
      name: 'read_file', input: { path: 'src/app.ts' },
      output: 'const a = 1\n[image: image/png]',
      rawOutput: { lines: 12, text: 'const a = 1' },
      locations: [{ path: 'src/app.ts', line: 3 }, { path: 'src/index.ts', line: 1 }],
      description: 'Read src/app.ts',
    })

    // Edit: diff content becomes native diffs; an omitted oldText is a new file; no output text is invented.
    expect(resultOf('apply_patch')?.message).toMatchObject({ isError: false, content: [{ type: 'text', text: '已完成' }] })
    expect(detailOf('apply_patch')).toEqual({
      name: 'apply_patch', input: { patch: 'const a = 1 -> const a = 2' },
      diffs: [
        { path: 'src/app.ts', oldText: 'const a = 1', newText: 'const a = 2' },
        { path: 'src/new.ts', oldText: null, newText: 'export {}\n' },
      ],
      locations: [{ path: 'src/app.ts', line: 1 }],
      description: 'Edit src/app.ts',
    })

    // Terminal: only the terminal id is recorded in the description; exit_code is read from rawOutput.
    expect(resultOf('run_tests')?.message).toMatchObject({ isError: false, content: [{ type: 'text', text: '已完成' }] })
    expect(detailOf('run_tests')).toEqual({
      name: 'run_tests', input: { command: 'npm test' }, rawOutput: { exit_code: 0 }, exitCode: 0,
      description: 'Run tests · 终端 term-42',
    })

    // Failed: the first line of output becomes the error summary; exitCode comes from rawOutput.
    expect(resultOf('run_build')?.message).toMatchObject({
      isError: true,
      content: [{ type: 'text', text: 'Build failed: missing module\n    at src/app.ts:1:1' }],
    })
    expect(detailOf('run_build')).toEqual({
      name: 'run_build', input: { command: 'npm run build' },
      output: 'Build failed: missing module\n    at src/app.ts:1:1',
      rawOutput: { exitCode: 2, stderr: 'Build failed: missing module' }, exitCode: 2,
      description: 'Run build', error: 'Build failed: missing module',
    })

    // Interleaved calls keep separate snapshots; an update without status stays in progress and keeps its own rawInput.
    expect(detailOf('search_a')).toEqual({
      name: 'search_a', input: { q: 'alpha' }, output: 'A found', rawOutput: { hits: 2 }, description: 'Check A',
    })
    expect(detailOf('search_b')).toEqual({
      name: 'search_b', input: { q: 'beta' }, output: 'B found', description: 'Check B',
    })

    // Late updates after completed/failed emit nothing: one result per call and no downgraded persisted status.
    expect(results.filter(result => result.meta?.harnessExternal?.detail?.name === 'read_file')).toHaveLength(1)
    expect(results.filter(result => result.meta?.harnessExternal?.detail?.name === 'run_build')).toHaveLength(1)
    const turn = allEvents.filter(event => event.type === 'plugin:harness/turn').at(-1)?.data as unknown as { tools?: { id: string; title: string; status: string }[] } | undefined
    expect(turn?.tools).toEqual(expect.arrayContaining([
      { id: 'det-read', title: 'Read src/app.ts', status: 'completed' },
      { id: 'det-fail', title: 'Run build', status: 'failed' },
      { id: 'det-a', title: 'Check A', status: 'completed' },
      { id: 'det-b', title: 'Check B', status: 'completed' },
    ]))
  })

  it('leads a new ACP session with the Session prompt and does not repeat it', { timeout: TIMEOUT }, async () => {
    const { create } = await rig({ brief: 'MODE BRIEF' })
    const { agent } = await create('acp-brief')

    await send(agent, 'first')
    await send(agent, 'second')
    const [first, second] = assistants(agent).map(message => textOf(message))
    expect(first?.startsWith('turn 1: MODE BRIEF')).toBe(true)
    expect(first).toContain('## Execution environment')
    // The mock echoes its history, so the second turn still mentions the brief once.
    expect((second?.match(/MODE BRIEF/g) ?? []).length).toBe(1)
  })

  it.each([
    ['resume', 'session/resume'],
    ['load', 'session/load'],
  ])('reopens the recorded ACP session through %s after the session is resumed', { timeout: TIMEOUT }, async (capabilities) => {
    const { ctx, create, starts } = await rig({ env: { MOCK_CAPABILITIES: capabilities } })
    const handle = await create(`acp-${capabilities}`)
    await send(handle.agent, 'first')
    await handle.dispose()

    const resumed = await ctx.agents.resume({
      resumeSessionId: brandString<SessionId>(`acp-${capabilities}`),
      setup: async (agentCtx: Context) => { await ctx.agentPresets.mount(agentCtx, 'harness-mock') },
    })
    await send(resumed.agent, 'second')
    expect(assistants(resumed.agent).map(message => textOf(message))).toEqual([
      'turn 1: first model=m1 effort=-',
      'turn 2: first | second model=m1 effort=-',
    ])
    expect(starts()).toHaveLength(2)
  })

  it('recovers a lost ACP session using local history and the new message', { timeout: TIMEOUT }, async () => {
    const { ctx, create } = await rig({ env: { MOCK_CAPABILITIES: 'none' } })
    const handle = await create('acp-lost')
    await send(handle.agent, 'first')
    await handle.dispose()
    const resumed = await ctx.agents.resume({
      resumeSessionId: brandString<SessionId>('acp-lost'),
      setup: async (agentCtx: Context) => { await ctx.agentPresets.mount(agentCtx, 'harness-mock') },
    })
    await send(resumed.agent, 'second')
    expect(await lastTurnEnd(resumed.agent)).toMatchObject({ reason: { kind: 'completed' } })
    const reply = textOf(assistants(resumed.agent).at(-1))
    expect(reply).toContain('"role":"user","text":"first"')
    expect(reply).toContain('历史结束。 second')
  })

  it('uses an advertised model variant when the agent encodes effort in its model id', { timeout: TIMEOUT }, async () => {
    const { create } = await rig({ env: { MOCK_VARIANTS: '1' }, engine: { configOptions: { model: 'model', effort: 'effort' } } })
    const { agent } = await create('acp-variant', 'high')
    await send(agent, 'hello')
    expect(textOf(assistants(agent)[0])).toBe('turn 1: hello model=m1-high effort=-')
  })

  it('derives Antigravity families from modelCatalogFile, falls back on failure, and refreshes on file changes', { timeout: TIMEOUT }, async () => {
    const dir = directory('dsh-acp-catalog-')
    const file = join(dir, 'config.json')
    const doc = (defaultModelId: string) => ({
      gateway: { apiKey: 'do-not-log', url: 'https://example.invalid' },
      models: { defaultModelId, list: [
        ...['low', 'medium', 'high', 'xhigh'].map(effort => ({ modelId: `gemini-4-hydrogen-${effort}`, maxTokens: 1048576, supportsImages: true })),
        ...['low', 'medium', 'high', 'xhigh'].map(effort => ({ modelId: `gemini-4-neon-${effort}`, maxTokens: 1048576, supportsImages: true })),
        ...['low', 'medium', 'high'].map(effort => ({ modelId: `gemini-4-carbon-${effort}`, maxTokens: 1048576, supportsImages: true })),
        ...['low', 'medium', 'high'].map(effort => ({ modelId: `gemini-4-argon-${effort}`, maxTokens: 1048576, supportsImages: true })),
        { modelId: 'gemini-pro-orchestrator', maxTokens: 1048576, supportsImages: true },
      ] },
    })
    writeFileSync(file, JSON.stringify(doc('gemini-4-hydrogen-medium')))
    const { ctx, create } = await rig({ engine: { modelCatalogFile: file, unavailableModels: [], configOptions: { model: 'model', effort: 'thought_level' } } })
    const rows = await ctx.llm.listModels('mock')
    expect(rows.map(row => row.id)).toEqual(['gemini-4-hydrogen', 'gemini-4-neon', 'gemini-4-carbon', 'gemini-4-argon'])
    expect(rows.map(row => row.name)).toEqual(['Gemini 4 Hydrogen', 'Gemini 4 Neon', 'Gemini 4 Carbon', 'Gemini 4 Argon'])
    expect(rows[0]).toMatchObject({ provider: 'mock' })
    expect('contextWindow' in rows[0]!).toBe(false)
    expect(rows[0]?.badge).toEqual({ text: '1M', tone: 'neutral' })
    const resolved = await ctx.llm.resolveModelInfo('mock', 'gemini-4-neon')
    expect(resolved.reasoning?.efforts.map(effort => String(effort.id))).toEqual(['low', 'medium', 'high', 'xhigh'])
    const { agent } = await create('acp-catalog-default')
    const roster = () => ctx.sessionProjections.getProjections(agent.session).values.harnessEngines?.engines.find(engine => engine.id === 'mock')
    expect(roster()).toMatchObject({ model: 'gemini-4-hydrogen', reasoningEffort: 'medium' })
    let updates = 0
    ctx.on('llm/models-updated', (provider: string) => { if (provider === 'mock') updates++ })
    writeFileSync(file, JSON.stringify(doc('gemini-4-neon-high')))
    for (let attempt = 0; attempt < 50 && updates === 0; attempt++) await sleep(100)
    expect(updates).toBeGreaterThan(0)
    expect(roster()).toMatchObject({ model: 'gemini-4-neon', reasoningEffort: 'high' })
  })

  it('adopts only CC Switch custom-provider ACP models and refreshes them when the watched config changes', { timeout: TIMEOUT }, async () => {
    const dir = directory('dsh-acp-live-models-')
    const file = join(dir, 'models.json')
    const snapshot = (current: string, withM6 = true) => ({
      currentModelId: current,
      availableModels: [
        { modelId: 'minimax/MiniMax-M4', name: 'M4', _meta: { 'minimax-code/model': { providerId: 'minimax', contextLimit: 400000, thinking: { effortOptions: ['low', 'high'], defaultEffort: 'low' } } } },
        { modelId: 'custom_provider:demo/MiniMax-M5', name: 'MiniMax-M5', _meta: { 'minimax-code/model': { providerId: 'custom_provider:demo', contextLimit: 1000000, thinking: { effortOptions: ['low', 'high'], defaultEffort: 'low' } } } },
        ...withM6 ? [{ modelId: 'custom_provider:demo/MiniMax-M6', name: 'MiniMax-M6', _meta: { 'minimax-code/model': { providerId: 'custom_provider:demo', contextLimit: 1000000 } } }] : [],
      ],
    })
    writeFileSync(file, JSON.stringify(snapshot('custom_provider:demo/MiniMax-M5')))
    const { ctx, create } = await rig({
      env: { MOCK_ACP_MODELS_FILE: file },
      model: 'custom_provider:demo/MiniMax-M5',
      engine: {
        modelsFromAcp: true, modelCatalogWatchFile: file,
        routes: { mock: { displayName: 'Mock ACP', models: [
          { id: 'minimax/MiniMax-M4', name: 'M4', default: true, contextWindow: 400000, efforts: ['low', 'high'], defaultEffort: 'low', inputModalities: ['text', 'image'] },
          { id: 'custom_provider:demo/MiniMax-M5', name: 'MiniMax-M5', contextWindow: 1000000, efforts: ['low', 'high'], defaultEffort: 'low', inputModalities: ['text', 'image'] },
          { id: 'custom_provider:demo/MiniMax-M6', name: 'MiniMax-M6', contextWindow: 1000000, efforts: ['low', 'high'], defaultEffort: 'low', inputModalities: ['text', 'image'] },
        ] } },
      },
    })
    let rows = await ctx.llm.listModels('mock')
    for (let attempt = 0; attempt < 100 && rows.some(row => row.id === 'minimax/MiniMax-M4'); attempt++) { await sleep(100); rows = await ctx.llm.listModels('mock') }
    expect(rows.map(row => row.id)).toEqual(['custom_provider:demo/MiniMax-M5', 'custom_provider:demo/MiniMax-M6'])
    expect(rows.find(row => row.id === 'custom_provider:demo/MiniMax-M5')?.name).toBe('MiniMax-M5')
    const resolved = await ctx.llm.resolveModelInfo('mock', 'custom_provider:demo/MiniMax-M5')
    expect(resolved.reasoning?.efforts.map(effort => String(effort.id))).toEqual(['low', 'high'])
    expect(String(resolved.reasoning?.defaultEffort)).toBe('low')
    const { agent } = await create('acp-live-default-roster')
    const roster = () => ctx.sessionProjections.getProjections(agent.session).values.harnessEngines?.engines.find(entry => entry.id === 'mock')
    expect(roster()?.model).toBe('custom_provider:demo/MiniMax-M5')
    let savedDefault: { provider: string; model: string } | null = null
    let currentDefault = { provider: 'mock', model: 'minimax/MiniMax-M4' }
    ctx.provide('agentDefaultModel' as never, {
      currentSelection: () => currentDefault,
      saveSelection: (next: { provider: string; model: string }) => { savedDefault = next; currentDefault = next; return Promise.resolve() },
    } as never)
    let updates = 0
    ctx.on('llm/models-updated', (provider: string) => { if (provider === 'mock') updates++ })
    writeFileSync(file, JSON.stringify(snapshot('custom_provider:demo/MiniMax-M6')))
    for (let attempt = 0; attempt < 100 && updates === 0; attempt++) await sleep(100)
    expect(updates).toBeGreaterThan(0)
    rows = await ctx.llm.listModels('mock')
    expect(rows.map(row => row.id)).toEqual(['custom_provider:demo/MiniMax-M5', 'custom_provider:demo/MiniMax-M6'])
    let refreshedModel: string | undefined
    for (let attempt = 0; attempt < 50 && (refreshedModel = roster()?.model) !== 'custom_provider:demo/MiniMax-M6'; attempt++) await sleep(20)
    expect(refreshedModel).toBe('custom_provider:demo/MiniMax-M6')
    const beforeListChange = updates
    writeFileSync(file, JSON.stringify(snapshot('custom_provider:demo/MiniMax-M5', false)))
    for (let attempt = 0; attempt < 100 && updates === beforeListChange; attempt++) await sleep(100)
    expect(updates).toBeGreaterThan(beforeListChange)
    rows = await ctx.llm.listModels('mock')
    expect(rows.map(row => row.id)).toEqual(['custom_provider:demo/MiniMax-M5'])
    expect(roster()?.model).toBe('custom_provider:demo/MiniMax-M5')
  })

  it('clears a bound stale reasoning effort after the live catalog drops it', { timeout: TIMEOUT }, async () => {
    const dir = directory('dsh-acp-stale-effort-')
    const file = join(dir, 'models.json')
    const snapshot = (efforts: readonly string[]) => ({
      currentModelId: 'custom_provider:demo/MiniMax-M5',
      availableModels: [{
        modelId: 'custom_provider:demo/MiniMax-M5', name: 'MiniMax-M5',
        _meta: { 'minimax-code/model': { providerId: 'custom_provider:demo', contextLimit: 1000000, ...efforts.length === 0 ? {} : { thinking: { effortOptions: [...efforts], defaultEffort: 'low' } } } },
      }],
    })
    writeFileSync(file, JSON.stringify(snapshot(['low', 'max'])))
    const { ctx, create } = await rig({
      env: { MOCK_ACP_MODELS_FILE: file, MOCK_MODELS: 'custom_provider:demo/MiniMax-M5' },
      model: 'custom_provider:demo/MiniMax-M5',
      engine: {
        modelsFromAcp: true, modelCatalogWatchFile: file,
        routes: { mock: { displayName: 'Mock ACP', models: [
          { id: 'custom_provider:demo/MiniMax-M5', name: 'MiniMax-M5', default: true, contextWindow: 1000000, efforts: ['low', 'high', 'max'], defaultEffort: 'low' },
        ] } },
      },
    })
    let efforts: string[] = []
    for (let attempt = 0; attempt < 100; attempt++) {
      efforts = (await ctx.llm.resolveModelInfo('mock', 'custom_provider:demo/MiniMax-M5')).reasoning?.efforts.map(effort => String(effort.id)) ?? []
      if (efforts.join(',') === 'low,max') break
      await sleep(100)
    }
    expect(efforts).toEqual(['low', 'max'])
    const { agent } = await create('acp-stale-effort', 'max')
    await ctx.harness.lockSelection(agent)
    expect(ctx.harness.bindingOf(agent.session)).toMatchObject({ provider: 'mock', model: 'custom_provider:demo/MiniMax-M5', reasoningEffort: 'max' })
    writeFileSync(file, JSON.stringify(snapshot([])))
    for (let attempt = 0; attempt < 100 && agent.model.current()?.reasoningEffort !== undefined; attempt++) await sleep(100)
    expect(agent.model.current()?.reasoningEffort).toBeUndefined()
    expect(ctx.harness.bindingOf(agent.session)?.reasoningEffort).toBe('max')
    await send(agent, 'hello')
    expect(textOf(assistants(agent)[0])).toBe('turn 1: hello model=custom_provider:demo/MiniMax-M5 effort=-')
  })

  it('reads the ZCode-style live catalog from configOptions, admits models missing from session/new, and refreshes on file change', { timeout: TIMEOUT }, async () => {
    const dir = directory('dsh-acp-live-config-options-')
    const file = join(dir, 'provider_config.json')
    const plan = 'account:plan'
    const vendor = 'vendor'
    const ids = {
      plan53: plan + '\\GLM-5.3',
      planFlash: plan + '\\GLM-5.3-Flash',
      flash: vendor + '\\glm-5.3-flash',
      flashx: vendor + '\\glm-5.3-flashx',
      flashxLegal: vendor + '\\glm-5.3-flashx-legal',
      glm54: vendor + '\\glm-5.4',
    }
    const snapshot = (withFlashx: boolean, withPlan53 = true) => ({
      initial: [
        ...withPlan53 ? [{ value: ids.plan53, name: 'Coding Plan › GLM-5.3' }] : [],
        { value: ids.planFlash, name: 'Coding Plan › GLM-5.3-Flash' },
        { value: ids.glm54, name: 'BigModel API Key › glm-5.4' },
      ],
      models: [
        ...withPlan53 ? [{ value: ids.plan53, name: 'Coding Plan › GLM-5.3' }] : [],
        { value: ids.planFlash, name: 'Coding Plan › GLM-5.3-Flash' },
        { value: ids.flash, name: 'BigModel API Key › glm-5.3-flash' },
        ...withFlashx ? [{ value: ids.flashx, name: 'BigModel API Key › glm-5.3-flashx' }, { value: ids.flashxLegal, name: 'BigModel API Key › glm-5.3-flashx-legal' }] : [],
        { value: ids.glm54, name: 'BigModel API Key › glm-5.4' },
      ],
      thoughts: { [ids.glm54]: ['disabled', 'enabled'] },
      defaultThoughts: ['low', 'high', 'max'],
    })
    writeFileSync(file, JSON.stringify(snapshot(true)))
    const { ctx, create, state } = await rig({
      env: { MOCK_MODEL_CATALOG_FILE: file },
      model: ids.flashx,
      engine: {
        configOptions: { model: 'model', effort: 'thought' },
        modelsFromAcpConfigOptions: true, modelCatalogWatchFile: file,
        routes: { mock: { displayName: 'Mock ACP', models: [
          { id: ids.plan53, name: 'GLM-5.3', default: true, efforts: ['low', 'high', 'max'], defaultEffort: 'max', inputModalities: ['text', 'image'] },
        ] } },
      },
    })
    let rows = await ctx.llm.listModels('mock')
    for (let attempt = 0; attempt < 100 && rows.length === 1; attempt++) { await sleep(100); rows = await ctx.llm.listModels('mock') }
    expect(rows.map(row => row.id)).toEqual([ids.plan53, ids.planFlash, ids.flash, ids.flashx, ids.flashxLegal, ids.glm54])
    expect(rows.map(row => row.name)).toEqual(['Coding Plan › GLM-5.3', 'Coding Plan › GLM-5.3-Flash', 'BigModel API Key › glm-5.3-flash', 'BigModel API Key › glm-5.3-flashx', 'BigModel API Key › glm-5.3-flashx-legal', 'BigModel API Key › glm-5.4'])
    const known = await ctx.llm.resolveModelInfo('mock', ids.plan53)
    expect(known.reasoning?.efforts.map(effort => String(effort.id))).toEqual(['low', 'high', 'max'])
    expect(String(known.reasoning?.defaultEffort)).toBe('max')
    // Unknown live rows advertise no effort; DSH cannot ask them for an unaccepted level.
    const personal = await ctx.llm.resolveModelInfo('mock', ids.glm54)
    expect(personal.reasoning?.efforts ?? []).toEqual([])
    await expect(ctx.llm.resolveModelInfo('mock', vendor + '\\not-configured')).rejects.toThrow(/lists no model/)
    // This model was never in the initial session/new advertisement, only in the materialized catalog.
    const { agent } = await create('acp-live-config-model')
    await send(agent, 'hello')
    expect(await lastTurnEnd(agent)).toMatchObject({ reason: { kind: 'completed' } })
    expect(textOf(assistants(agent)[0])).toBe('turn 1: hello model=' + ids.flashx + ' effort=-')
    // A live row without observed or configured effort policy must not accept a stale reasoning effort.
    const stale = await create('acp-live-config-stale-effort', 'low')
    await send(stale.agent, 'hello')
    expect(await lastTurnEnd(stale.agent)).toMatchObject({ reason: { kind: 'error' } })
    expect(JSON.stringify(await lastTurnEnd(stale.agent))).toContain('does not support reasoning effort')
    expect(prompts(state)).toEqual(['"hello"'])
    let updates = 0
    ctx.on('llm/models-updated', (provider: string) => { if (provider === 'mock') updates++ })
    writeFileSync(file, JSON.stringify(snapshot(false)))
    for (let attempt = 0; attempt < 100 && updates === 0; attempt++) await sleep(100)
    expect(updates).toBeGreaterThan(0)
    rows = await ctx.llm.listModels('mock')
    expect(rows.map(row => row.id)).toEqual([ids.plan53, ids.planFlash, ids.flash, ids.glm54])
    // Removing the provider that owned the previous first row invalidates the preferred probe seed; the probe must
    // fall back to another known row instead of keeping the stale catalog forever.
    const beforeSeedRemoval = updates
    writeFileSync(file, JSON.stringify(snapshot(false, false)))
    for (let attempt = 0; attempt < 100 && updates === beforeSeedRemoval; attempt++) await sleep(100)
    expect(updates).toBeGreaterThan(beforeSeedRemoval)
    rows = await ctx.llm.listModels('mock')
    expect(rows.map(row => row.id)).toEqual([ids.planFlash, ids.flash, ids.glm54])
  })

  it('mirrors only the cc-switch provider models and follows reorder, removal, addition, and clearing', { timeout: TIMEOUT }, async () => {
    const dir = directory('dsh-acp-cc-switch-selection-')
    const file = join(dir, 'provider_config.json')
    const plan = 'account:bigmodel-individual-coding-plan'
    const vendor = 'zcode-bigmodel'
    const ids = {
      plan53: plan + '\\GLM-5.3',
      planFlash: plan + '\\GLM-5.3-Flash',
      builtin53: vendor + '\\GLM-5.3',
      builtinFlash: vendor + '\\GLM-5.3-Flash',
      flash: vendor + '\\glm-5.3-flash',
      flashx: vendor + '\\glm-5.3-flashx',
      flashxLegal: vendor + '\\glm-5.3-flashx-legal',
      glm54: vendor + '\\glm-5.4',
      glm55: vendor + '\\glm-5.5',
    }
    const snapshot = (models: { value: string; name: string }[], modelsInOrder: string[], thoughts: Record<string, readonly string[]> = { [ids.glm54]: ['disabled', 'enabled'] }) => ({
      initial: [
        { value: ids.plan53, name: 'BigModel Coding Plan › GLM-5.3' },
        { value: ids.planFlash, name: 'BigModel Coding Plan › GLM-5.3-Flash' },
        { value: ids.glm54, name: 'BigModel API Key › glm-5.4' },
      ],
      models,
      thoughts,
      defaultThoughts: ['low', 'high', 'max'],
      config: { providerConfigRules: { providerRules: [
        { providerId: vendor, providerName: 'BigModel API Key', enabled: true, config: { modelOrder: modelsInOrder, personalModelIds: modelsInOrder } },
        { providerId: 'zcode-disabled', enabled: false, config: { modelOrder: ['must-not-appear'] } },
      ] } },
    })
    const planRows = [
      { value: ids.plan53, name: 'BigModel Coding Plan › GLM-5.3' },
      { value: ids.planFlash, name: 'BigModel Coding Plan › GLM-5.3-Flash' },
    ]
    const vendorRows = [
      { value: ids.builtin53, name: 'BigModel API Key › GLM-5.3' },
      { value: ids.builtinFlash, name: 'BigModel API Key › GLM-5.3-Flash' },
      { value: ids.flash, name: 'BigModel API Key › glm-5.3-flash' },
      { value: ids.flashx, name: 'BigModel API Key › glm-5.3-flashx' },
      { value: ids.flashxLegal, name: 'BigModel API Key › glm-5.3-flashx-legal' },
      { value: ids.glm54, name: 'BigModel API Key › glm-5.4' },
    ]
    writeFileSync(file, JSON.stringify(snapshot([...planRows, ...vendorRows], ['glm-5.3-flash', 'glm-5.3-flashx', 'glm-5.3-flashx-legal', 'glm-5.4'])))
    const { ctx, create, state } = await rig({
      env: { MOCK_MODEL_CATALOG_FILE: file },
      model: ids.flash,
      engine: {
        configOptions: { model: 'model', effort: 'thought' },
        modelsFromAcpConfigOptions: true,
        modelCatalogSelectionFile: file,
        modelCatalogWatchFile: file,
        routes: { mock: { displayName: 'Mock ACP', models: [
          { id: ids.plan53, name: 'GLM-5.3', default: true, efforts: ['low', 'high', 'max'], defaultEffort: 'max', inputModalities: ['text', 'image'] },
        ] } },
      },
    })
    const updates: string[] = []
    ctx.on('llm/models-updated', (provider: string) => updates.push(provider))
    // DSH may still save the old Coding Plan row as its default. The filtered catalog must repair it to the first
    // cc-switch model and its measured default effort once every configured model's reasoning options are learned.
    let savedDefault: Record<string, unknown> | undefined
    let currentDefault: Record<string, unknown> = { provider: 'mock', model: ids.plan53, reasoningEffort: 'high' }
    ctx.provide('agentDefaultModel' as never, {
      currentSelection: () => currentDefault,
      saveSelection: (next: Record<string, unknown>) => { savedDefault = next; currentDefault = next; return Promise.resolve() },
    } as never)
    interface ReasoningView { readonly efforts: string[]; readonly defaultEffort?: string }
    const reasoningOf = async (model: string): Promise<ReasoningView | undefined> => {
      try {
        const info = await ctx.llm.resolveModelInfo('mock', model)
        const defaultEffort = info.reasoning?.defaultEffort
        return {
          efforts: (info.reasoning?.efforts ?? []).map(effort => String(effort.id)),
          ...(defaultEffort === undefined ? {} : { defaultEffort: String(defaultEffort) }),
        }
      } catch { return undefined }
    }
    const waitReasoning = async (model: string, efforts: string[], defaultEffort?: string): Promise<ReasoningView | undefined> => {
      let actual: ReasoningView | undefined
      for (let attempt = 0; attempt < 150; attempt++) {
        actual = await reasoningOf(model)
        if (actual !== undefined && actual.efforts.join(',') === efforts.join(',') && actual.defaultEffort === defaultEffort) return actual
        await sleep(100)
      }
      return actual
    }
    const waitSavedDefault = async (expected: Record<string, unknown>): Promise<void> => {
      for (let attempt = 0; attempt < 150 && JSON.stringify(savedDefault) !== JSON.stringify(expected); attempt++) await sleep(100)
    }
    // The first published catalog must already include every configured row's thinking levels: publishing an incomplete
    // catalog would let DSH's clearStaleEffortSelection drop an active/saved effort for a not-yet-probed model.
    let firstPublishedGlm54: Promise<ReasoningView | undefined> | undefined
    let published = 0
    ctx.on('llm/models-updated', (provider: string) => {
      if (provider !== 'mock' || published++ > 0) return
      firstPublishedGlm54 = reasoningOf(ids.glm54)
    })
    let rows = await ctx.llm.listModels('mock')
    for (let attempt = 0; attempt < 100 && rows.length === 1; attempt++) { await sleep(100); rows = await ctx.llm.listModels('mock') }
    expect(rows.map(row => row.id)).toEqual([ids.flash, ids.flashx, ids.flashxLegal, ids.glm54])
    expect(rows.map(row => row.name)).toEqual(['glm-5.3-flash', 'glm-5.3-flashx', 'glm-5.3-flashx-legal', 'glm-5.4'])
    // Each configured model is probed once: every row carries its own measured thinking levels, not just the first row,
    // and each level vocabulary/default follows the model (GLM-5.4's on/off variants differ from the GLM-5.3 low/high/max).
    expect(await waitReasoning(ids.flash, ['low', 'high', 'max'], 'max')).toEqual({ efforts: ['low', 'high', 'max'], defaultEffort: 'max' })
    expect(await waitReasoning(ids.flashx, ['low', 'high', 'max'], 'max')).toEqual({ efforts: ['low', 'high', 'max'], defaultEffort: 'max' })
    expect(await waitReasoning(ids.flashxLegal, ['low', 'high', 'max'], 'max')).toEqual({ efforts: ['low', 'high', 'max'], defaultEffort: 'max' })
    expect(await waitReasoning(ids.glm54, ['disabled', 'enabled'], 'enabled')).toEqual({ efforts: ['disabled', 'enabled'], defaultEffort: 'enabled' })
    await expect(ctx.llm.resolveModelInfo('mock', ids.plan53)).rejects.toThrow(/lists no model/)
    await expect(ctx.llm.resolveModelInfo('mock', ids.builtin53)).rejects.toThrow(/lists no model/)
    await waitSavedDefault({ provider: 'mock', model: ids.flash, reasoningEffort: 'max' })
    expect(savedDefault).toEqual({ provider: 'mock', model: ids.flash, reasoningEffort: 'max' })
    expect(firstPublishedGlm54).toBeDefined()
    expect(await firstPublishedGlm54).toEqual({ efforts: ['disabled', 'enabled'], defaultEffort: 'enabled' })
    const { agent } = await create('acp-cc-switch-model')
    const roster = () => ctx.sessionProjections.getProjections(agent.session).values.harnessEngines?.engines.find(entry => entry.id === 'mock')
    expect(roster()?.model).toBe(ids.flash)
    await send(agent, 'hello')
    expect(await lastTurnEnd(agent)).toMatchObject({ reason: { kind: 'completed' } })
    expect(textOf(assistants(agent)[0])).toContain('turn 1: hello model=' + ids.flash + ' effort=')
    // cc-switch edit: remove the old first and last rows, add glm-5.5, and reorder the survivors.
    const modelsB = [...planRows, ...vendorRows.filter(row => row.value !== ids.flash && row.value !== ids.flashxLegal), { value: ids.glm55, name: 'BigModel API Key › glm-5.5' }]
    const expectedB = [ids.glm54, ids.glm55, ids.flashx]
    const beforeEdit = updates.length
    writeFileSync(file, JSON.stringify(snapshot(modelsB, ['glm-5.4', 'glm-5.5', 'glm-5.3-flashx'])))
    for (let attempt = 0; attempt < 100; attempt++) {
      rows = await ctx.llm.listModels('mock')
      if (rows.map(row => row.id).join(',') === expectedB.join(',')) break
      await sleep(100)
    }
    expect(updates.length).toBeGreaterThan(beforeEdit)
    expect(rows.map(row => row.id)).toEqual(expectedB)
    expect(rows.map(row => row.name)).toEqual(['glm-5.4', 'glm-5.5', 'glm-5.3-flashx'])
    expect(await waitReasoning(ids.glm54, ['disabled', 'enabled'], 'enabled')).toEqual({ efforts: ['disabled', 'enabled'], defaultEffort: 'enabled' })
    expect(await waitReasoning(ids.glm55, ['low', 'high', 'max'], 'max')).toEqual({ efforts: ['low', 'high', 'max'], defaultEffort: 'max' })
    expect(await waitReasoning(ids.flashx, ['low', 'high', 'max'], 'max')).toEqual({ efforts: ['low', 'high', 'max'], defaultEffort: 'max' })
    await waitSavedDefault({ provider: 'mock', model: ids.glm54, reasoningEffort: 'enabled' })
    expect(savedDefault).toEqual({ provider: 'mock', model: ids.glm54, reasoningEffort: 'enabled' })
    await expect(ctx.llm.resolveModelInfo('mock', ids.flash)).rejects.toThrow(/lists no model/)
    const warnings: string[] = []
    const warnSpy = vi.spyOn(ctx.logger, 'warn').mockImplementation((...args: unknown[]) => {
      warnings.push(args.map(arg => typeof arg === 'string' ? arg : String(arg)).join(' '))
    })
    // Clearing every cc-switch model cannot become an empty DSH route: roster()/defaultModel require a model, so the
    // last valid non-Plan catalog must stay in place rather than crashing engine projections or leaking ACP defaults.
    const beforeClear = updates.length
    writeFileSync(file, JSON.stringify(snapshot(modelsB, [])))
    for (let attempt = 0; attempt < 100 && !warnings.some(warning => warning.includes('has no configured models')); attempt++) await sleep(100)
    expect(warnings.some(warning => warning.includes('has no configured models'))).toBe(true)
    expect(updates.length).toBe(beforeClear)
    rows = await ctx.llm.listModels('mock')
    expect(rows.map(row => row.id)).toEqual(expectedB)
    expect(() => roster()).not.toThrow()
    expect(roster()?.model).toBe(ids.glm54)
    // A later valid reorder resumes syncing and clears the saved effort when that model no longer advertises it.
    const expectedC = [ids.glm55, ids.glm54, ids.flashx]
    const beforeReorder = updates.length
    writeFileSync(file, JSON.stringify(snapshot(modelsB, ['glm-5.5', 'glm-5.4', 'glm-5.3-flashx'])))
    for (let attempt = 0; attempt < 100; attempt++) {
      rows = await ctx.llm.listModels('mock')
      if (rows.map(row => row.id).join(',') === expectedC.join(',')) break
      await sleep(100)
    }
    expect(updates.length).toBeGreaterThan(beforeReorder)
    expect(rows.map(row => row.id)).toEqual(expectedC)
    expect(rows.map(row => row.name)).toEqual(['glm-5.5', 'glm-5.4', 'glm-5.3-flashx'])
    // Reordering alone keeps GLM-5.4's valid enabled effort even though it is no longer the first row.
    await sleep(500)
    expect(savedDefault).toEqual({ provider: 'mock', model: ids.glm54, reasoningEffort: 'enabled' })
    // If the adapter later changes GLM-5.4's offered levels, the next probe refresh replaces the learned vocabulary
    // and repairs DSH's saved default from the now-invalid "enabled" to the model's new default "high".
    const beforeVariantsChanged = updates.length
    writeFileSync(file, JSON.stringify(snapshot(modelsB, ['glm-5.5', 'glm-5.4', 'glm-5.3-flashx'], { [ids.glm54]: ['low', 'high'] })))
    expect(await waitReasoning(ids.glm54, ['low', 'high'], 'high')).toEqual({ efforts: ['low', 'high'], defaultEffort: 'high' })
    await waitSavedDefault({ provider: 'mock', model: ids.glm54, reasoningEffort: 'high' })
    expect(savedDefault).toEqual({ provider: 'mock', model: ids.glm54, reasoningEffort: 'high' })
    expect(updates.length).toBeGreaterThan(beforeVariantsChanged)
    // When the adapter stops advertising thought options for a model, its previously learned vocabulary must disappear
    // instead of being retained forever, and DSH's now-invalid saved effort must be dropped.
    const beforeThoughtsRemoved = updates.length
    writeFileSync(file, JSON.stringify(snapshot(modelsB, ['glm-5.5', 'glm-5.4', 'glm-5.3-flashx'], { [ids.glm54]: [] })))
    expect(await waitReasoning(ids.glm54, [])).toEqual({ efforts: [] })
    await waitSavedDefault({ provider: 'mock', model: ids.glm54 })
    expect(savedDefault).toEqual({ provider: 'mock', model: ids.glm54 })
    expect(updates.length).toBeGreaterThan(beforeThoughtsRemoved)
    // A malformed config must not echo its raw JSON (which may contain an API key) into logs, and must keep the last
    // valid catalog rather than exposing unfiltered rows.
    const beforeInvalid = warnings.length
    const fakeSecret = 'sk-DUMMY-SECRET-abcdef1234567890'
    writeFileSync(file, '{"apiKey": ' + fakeSecret + '}')
    for (let attempt = 0; attempt < 100 && warnings.length === beforeInvalid; attempt++) await sleep(100)
    expect(warnings.length).toBeGreaterThan(beforeInvalid)
    expect(warnings.slice(beforeInvalid).join('\n')).not.toContain(fakeSecret)
    expect(warnings.slice(beforeInvalid).join('\n')).not.toContain('DUMMY-SECRET')
    rows = await ctx.llm.listModels('mock')
    expect(rows.map(row => row.id)).toEqual(expectedC)
    warnSpy.mockRestore()
  })

  it('discards an interrupted probe cycle instead of publishing old observations under a newer cc-switch selection', { timeout: TIMEOUT }, async () => {
    const dir = directory('dsh-acp-selection-midcycle-')
    const file = join(dir, 'provider_config.json')
    const vendor = 'zcode-bigmodel'
    const flash = vendor + '\\glm-5.3-flash'
    const glm54 = vendor + '\\glm-5.4'
    const glm55 = vendor + '\\glm-5.5'
    const snapshot = (modelOrder: string[], models: { value: string; name: string }[]) => ({
      initial: [{ value: flash, name: 'glm-5.3-flash' }, { value: glm54, name: 'glm-5.4' }],
      models,
      thoughts: { [glm54]: ['disabled', 'enabled'] },
      defaultThoughts: ['low', 'high', 'max'],
      config: { providerConfigRules: { providerRules: [
        { providerId: vendor, enabled: true, config: { modelOrder, personalModelIds: modelOrder } },
      ] } },
    })
    const rowsA = [{ value: flash, name: 'glm-5.3-flash' }, { value: glm54, name: 'glm-5.4' }]
    const rowsB = [...rowsA, { value: glm55, name: 'glm-5.5' }]
    writeFileSync(file, JSON.stringify(snapshot(['glm-5.3-flash', 'glm-5.4'], rowsA)))
    const { ctx, starts } = await rig({
      env: { MOCK_MODEL_CATALOG_FILE: file, MOCK_START_DELAY_MS: '300' },
      engine: {
        configOptions: { model: 'model', effort: 'thought' },
        modelsFromAcpConfigOptions: true,
        modelCatalogSelectionFile: file,
        modelCatalogWatchFile: file,
        routes: { mock: { displayName: 'Mock ACP', models: [
          { id: flash, name: 'glm-5.3-flash', default: true, inputModalities: ['text', 'image'] },
        ] } },
      },
    })
    const updates: number[] = []
    ctx.on('llm/models-updated', (provider: string) => { if (provider === 'mock') updates.push(Date.now()) })
    for (let attempt = 0; attempt < 100 && starts().length === 0; attempt++) await sleep(20)
    expect(starts().length).toBeGreaterThanOrEqual(1)
    // cc-switch edits while the first cycle is still probing: the adapter processes of that cycle only know rowsA, but
    // the new selection asks for glm55. Publishing the old staged snapshot under the new selection would emit a catalog
    // missing glm55's thinking levels and let DSH clear a valid selected effort.
    writeFileSync(file, JSON.stringify(snapshot(['glm-5.4', 'glm-5.5'], rowsB)))
    const reasoningOf = async (id: string) => {
      try {
        const info = await ctx.llm.resolveModelInfo('mock', id)
        const defaultEffort = info.reasoning?.defaultEffort
        return { efforts: (info.reasoning?.efforts ?? []).map(effort => String(effort.id)), ...(defaultEffort === undefined ? {} : { defaultEffort: String(defaultEffort) }) }
      } catch { return { efforts: [] as string[] } }
    }
    let rows = await ctx.llm.listModels('mock')
    let glm54Info: { efforts: string[]; defaultEffort?: string } = { efforts: [] }
    let glm55Info: { efforts: string[]; defaultEffort?: string } = { efforts: [] }
    for (let attempt = 0; attempt < 150; attempt++) {
      rows = await ctx.llm.listModels('mock')
      glm54Info = await reasoningOf(glm54)
      glm55Info = await reasoningOf(glm55)
      if (rows.map(row => row.id).join(',') === [glm54, glm55].join(',') && glm54Info.efforts.length > 0 && glm55Info.efforts.length > 0) break
      await sleep(100)
    }
    expect(rows.map(row => row.id)).toEqual([glm54, glm55])
    expect(glm54Info).toEqual({ efforts: ['disabled', 'enabled'], defaultEffort: 'enabled' })
    expect(glm55Info).toEqual({ efforts: ['low', 'high', 'max'], defaultEffort: 'max' })
    await sleep(600)
    expect(updates).toHaveLength(1)
  })

  it('does not publish an old fallback probe under a selection that becomes valid mid-cycle', { timeout: TIMEOUT }, async () => {
    const dir = directory('dsh-acp-selection-invalid-start-')
    const file = join(dir, 'provider_config.json')
    const decoyDir = join(dir, 'decoy')
    mkdirSync(decoyDir)
    const decoy = join(decoyDir, 'ignored.json')
    writeFileSync(decoy, '{}')
    const vendor = 'zcode-bigmodel'
    const flash = vendor + '\\glm-5.3-flash'
    const glm54 = vendor + '\\glm-5.4'
    const glm55 = vendor + '\\glm-5.5'
    const snapshot = (modelOrder: string[], models: { value: string; name: string }[], configured: boolean) => ({
      initial: [{ value: flash, name: 'glm-5.3-flash' }, { value: glm54, name: 'glm-5.4' }],
      models,
      thoughts: { [glm54]: ['disabled', 'enabled'] },
      defaultThoughts: ['low', 'high', 'max'],
      config: { providerConfigRules: { providerRules: configured ? [
        { providerId: vendor, enabled: true, config: { modelOrder, personalModelIds: modelOrder } },
      ] : [] } },
    })
    const rowsA = [{ value: flash, name: 'glm-5.3-flash' }, { value: glm54, name: 'glm-5.4' }]
    const rowsB = [...rowsA, { value: glm55, name: 'glm-5.5' }]
    // Valid adapter catalog but no enabled cc-switch rule: the startup probe starts with no configured seeds and falls
    // back to the old static route. During that slow probe cc-switch finishes writing a valid selection; no fs.watch
    // event is delivered because the watch target is a decoy in another directory.
    writeFileSync(file, JSON.stringify(snapshot([], rowsA, false)))
    const { ctx, state, starts } = await rig({
      env: { MOCK_MODEL_CATALOG_FILE: file, MOCK_START_DELAY_MS: '250' },
      engine: {
        configOptions: { model: 'model', effort: 'thought' },
        modelsFromAcpConfigOptions: true,
        modelCatalogSelectionFile: file,
        modelCatalogWatchFile: decoy,
        routes: { mock: { displayName: 'Mock ACP', models: [
          { id: flash, name: 'glm-5.3-flash', default: true, efforts: ['low', 'high', 'max'], defaultEffort: 'max', inputModalities: ['text', 'image'] },
        ] } },
      },
    })
    const updates: number[] = []
    ctx.on('llm/models-updated', (provider: string) => { if (provider === 'mock') updates.push(Date.now()) })
    const readyFile = join(state, 'catalog-ready.log')
    const ready = () => existsSync(readyFile) && readFileSync(readyFile, 'utf8').trim().length > 0
    for (let attempt = 0; attempt < 100 && !ready(); attempt++) await sleep(20)
    expect(ready()).toBe(true)
    expect(starts().length).toBeGreaterThanOrEqual(1)
    writeFileSync(file, JSON.stringify(snapshot(['glm-5.4', 'glm-5.5'], rowsB, true)))
    const reasoningOf = async (id: string) => {
      try {
        const info = await ctx.llm.resolveModelInfo('mock', id)
        const defaultEffort = info.reasoning?.defaultEffort
        return { efforts: (info.reasoning?.efforts ?? []).map(effort => String(effort.id)), ...(defaultEffort === undefined ? {} : { defaultEffort: String(defaultEffort) }) }
      } catch { return { efforts: [] as string[] } }
    }
    let rows = await ctx.llm.listModels('mock')
    let glm54Info: { efforts: string[]; defaultEffort?: string } = { efforts: [] }
    let glm55Info: { efforts: string[]; defaultEffort?: string } = { efforts: [] }
    for (let attempt = 0; attempt < 150; attempt++) {
      rows = await ctx.llm.listModels('mock')
      glm54Info = await reasoningOf(glm54)
      glm55Info = await reasoningOf(glm55)
      if (rows.map(row => row.id).join(',') === [glm54, glm55].join(',') && glm54Info.efforts.length > 0 && glm55Info.efforts.length > 0) break
      await sleep(100)
    }
    expect(rows.map(row => row.id)).toEqual([glm54, glm55])
    expect(glm54Info).toEqual({ efforts: ['disabled', 'enabled'], defaultEffort: 'enabled' })
    expect(glm55Info).toEqual({ efforts: ['low', 'high', 'max'], defaultEffort: 'max' })
    await sleep(600)
    expect(updates).toHaveLength(1)
  })

  it('reconciles a cc-switch selection change even when no fs watcher event reaches the selection file', { timeout: TIMEOUT }, async () => {
    const dir = directory('dsh-acp-selection-poll-')
    const file = join(dir, 'provider_config.json')
    const decoyDir = join(dir, 'decoy')
    mkdirSync(decoyDir)
    const decoy = join(decoyDir, 'ignored.json')
    writeFileSync(decoy, '{}')
    const vendor = 'zcode-bigmodel'
    const flash = vendor + '\\glm-5.3-flash'
    const flashx = vendor + '\\glm-5.3-flashx'
    const glm54 = vendor + '\\glm-5.4'
    const snapshot = (modelOrder: string[], models: { value: string; name: string }[]) => ({
      initial: [{ value: flash, name: 'glm-5.3-flash' }, { value: glm54, name: 'glm-5.4' }],
      models,
      thoughts: { [glm54]: ['disabled', 'enabled'] },
      defaultThoughts: ['low', 'high', 'max'],
      config: { providerConfigRules: { providerRules: [
        { providerId: vendor, enabled: true, config: { modelOrder, personalModelIds: modelOrder } },
      ] } },
    })
    const rowsA = [{ value: flash, name: 'glm-5.3-flash' }, { value: glm54, name: 'glm-5.4' }]
    const rowsB = [...rowsA, { value: flashx, name: 'glm-5.3-flashx' }]
    writeFileSync(file, JSON.stringify(snapshot(['glm-5.3-flash', 'glm-5.4'], rowsA)))
    const { ctx, starts } = await rig({
      env: { MOCK_MODEL_CATALOG_FILE: file },
      engine: {
        configOptions: { model: 'model', effort: 'thought' },
        modelsFromAcpConfigOptions: true,
        modelCatalogSelectionFile: file,
        // The observed watch target is an unrelated file in another directory, so writing the selection file cannot
        // trigger fs.watch here; the periodic source reconciliation must still pick up cc-switch's change.
        modelCatalogWatchFile: decoy,
        routes: { mock: { displayName: 'Mock ACP', models: [
          { id: flash, name: 'glm-5.3-flash', default: true, inputModalities: ['text', 'image'] },
        ] } },
      },
    })
    let rows = await ctx.llm.listModels('mock')
    for (let attempt = 0; attempt < 100 && rows.length === 1; attempt++) { await sleep(100); rows = await ctx.llm.listModels('mock') }
    expect(rows.map(row => row.id)).toEqual([flash, glm54])
    const initialStarts = starts().length
    writeFileSync(file, JSON.stringify(snapshot(['glm-5.4', 'glm-5.3-flashx'], rowsB)))
    let glm54Info: { efforts: string[]; defaultEffort?: string } = { efforts: [] }
    let flashxInfo: { efforts: string[]; defaultEffort?: string } = { efforts: [] }
    const reasoningOf = async (id: string) => {
      try {
        const info = await ctx.llm.resolveModelInfo('mock', id)
        const defaultEffort = info.reasoning?.defaultEffort
        return { efforts: (info.reasoning?.efforts ?? []).map(effort => String(effort.id)), ...(defaultEffort === undefined ? {} : { defaultEffort: String(defaultEffort) }) }
      } catch { return { efforts: [] as string[] } }
    }
    for (let attempt = 0; attempt < 100; attempt++) {
      rows = await ctx.llm.listModels('mock')
      glm54Info = await reasoningOf(glm54)
      flashxInfo = await reasoningOf(flashx)
      if (rows.map(row => row.id).join(',') === [glm54, flashx].join(',') && glm54Info.efforts.length > 0 && flashxInfo.efforts.length > 0) break
      await sleep(100)
    }
    expect(rows.map(row => row.id)).toEqual([glm54, flashx])
    expect(glm54Info).toEqual({ efforts: ['disabled', 'enabled'], defaultEffort: 'enabled' })
    expect(flashxInfo).toEqual({ efforts: ['low', 'high', 'max'], defaultEffort: 'max' })
    expect(starts().length).toBeGreaterThanOrEqual(initialStarts + 2)
  })

  it('starts watching a selection file whose parent directory appears after startup', { timeout: TIMEOUT }, async () => {
    const dir = directory('dsh-acp-selection-late-')
    const catalogFile = join(dir, 'catalog.json')
    const nested = join(dir, 'v2')
    const selectionFile = join(nested, 'provider_config.json')
    const vendor = 'zcode-bigmodel'
    const plan = 'account:plan'
    const flash = vendor + '\\glm-5.3-flash'
    const flashx = vendor + '\\glm-5.3-flashx'
    const glm54 = vendor + '\\glm-5.4'
    writeFileSync(catalogFile, JSON.stringify({
      initial: [
        { value: plan + '\\GLM-5.3', name: 'Coding Plan › GLM-5.3' },
        { value: glm54, name: 'BigModel API Key › glm-5.4' },
      ],
      models: [
        { value: plan + '\\GLM-5.3', name: 'Coding Plan › GLM-5.3' },
        { value: flash, name: 'BigModel API Key › glm-5.3-flash' },
        { value: flashx, name: 'BigModel API Key › glm-5.3-flashx' },
        { value: glm54, name: 'BigModel API Key › glm-5.4' },
      ],
      defaultThoughts: ['low', 'high', 'max'],
    }))
    const selection = { config: { providerConfigRules: { providerRules: [
      { providerId: vendor, enabled: true, config: { modelOrder: ['glm-5.3-flash', 'glm-5.3-flashx'], personalModelIds: ['glm-5.3-flash', 'glm-5.3-flashx'] } },
    ] } } }
    const { ctx, starts } = await rig({
      env: { MOCK_MODEL_CATALOG_FILE: catalogFile },
      engine: {
        configOptions: { model: 'model', effort: 'thought' },
        modelsFromAcpConfigOptions: true,
        modelCatalogSelectionFile: selectionFile,
        modelCatalogWatchFile: selectionFile,
        routes: { mock: { displayName: 'Mock ACP', models: [
          { id: glm54, name: 'glm-5.4', default: true, inputModalities: ['text', 'image'] },
        ] } },
      },
    })
    // Let the initial probe finish while the parent directory is still missing; only the watcher retry can catch up.
    for (let attempt = 0; attempt < 50 && starts().length === 0; attempt++) await sleep(100)
    expect(starts().length).toBeGreaterThan(0)
    await sleep(800)
    const initial = await ctx.llm.listModels('mock')
    expect(initial.map(row => row.id)).toEqual([glm54])
    mkdirSync(nested, { recursive: true })
    writeFileSync(selectionFile, JSON.stringify(selection))
    let rows = initial
    const effortsOf = async (id: string) => {
      try {
        const info = await ctx.llm.resolveModelInfo('mock', id)
        const defaultEffort = info.reasoning?.defaultEffort
        return { efforts: (info.reasoning?.efforts ?? []).map(effort => String(effort.id)), defaultEffort: defaultEffort === undefined ? undefined : String(defaultEffort) }
      } catch { return { efforts: [] as string[], defaultEffort: undefined } }
    }
    let flashInfo = { efforts: [] as string[], defaultEffort: undefined as string | undefined }
    let flashxInfo = { efforts: [] as string[], defaultEffort: undefined as string | undefined }
    for (let attempt = 0; attempt < 100; attempt++) {
      rows = await ctx.llm.listModels('mock')
      flashInfo = await effortsOf(flash)
      flashxInfo = await effortsOf(flashx)
      if (rows.map(row => row.id).join(',') === [flash, flashx].join(',') && starts().length >= 3 && flashInfo.efforts.length > 0 && flashxInfo.efforts.length > 0) break
      await sleep(100)
    }
    expect(rows.map(row => row.id)).toEqual([flash, flashx])
    expect(rows.map(row => row.name)).toEqual(['glm-5.3-flash', 'glm-5.3-flashx'])
    // Both configured models were probed after the watcher finally attached, so each has its own thinking levels.
    expect(starts().length).toBeGreaterThanOrEqual(3)
    expect(flashInfo).toEqual({ efforts: ['low', 'high', 'max'], defaultEffort: 'max' })
    expect(flashxInfo).toEqual({ efforts: ['low', 'high', 'max'], defaultEffort: 'max' })
  })

  it('keeps the configured fallback when an ACP session advertises no models', { timeout: TIMEOUT }, async () => {
    const dir = directory('dsh-acp-live-models-empty-')
    const file = join(dir, 'models.json')
    writeFileSync(file, JSON.stringify({ availableModels: [] }))
    const { ctx } = await rig({
      env: { MOCK_ACP_MODELS_FILE: file },
      engine: { modelsFromAcp: true, modelCatalogWatchFile: file },
    })
    await sleep(300)
    expect((await ctx.llm.listModels('mock')).map(row => row.id)).toEqual(['m1'])
  })

  it('keeps static route models when modelCatalogFile is missing', { timeout: TIMEOUT }, async () => {
    const dir = directory('dsh-acp-missing-catalog-')
    const { ctx } = await rig({ engine: { modelCatalogFile: join(dir, 'missing.json') } })
    expect((await ctx.llm.listModels('mock')).map(row => row.id)).toEqual(['m1'])
  })

  it('filters unavailableModels from derived catalogs, moves the default, and rejects stale turns before starting ACP', { timeout: TIMEOUT }, async () => {
    const dir = directory('dsh-acp-unavailable-')
    const file = join(dir, 'config.json')
    const list = [
      ...['low', 'medium', 'high', 'xhigh'].map(effort => ({ modelId: `gemini-4-hydrogen-${effort}`, maxTokens: 1048576, supportsImages: true })),
      ...['low', 'medium', 'high', 'xhigh'].map(effort => ({ modelId: `gemini-4-neon-${effort}`, maxTokens: 1048576, supportsImages: true })),
      ...['low', 'medium', 'high'].map(effort => ({ modelId: `gemini-4-carbon-${effort}`, maxTokens: 1048576, supportsImages: true })),
      ...['low', 'medium', 'high'].map(effort => ({ modelId: `gemini-4-argon-${effort}`, maxTokens: 1048576, supportsImages: true })),
    ]
    writeFileSync(file, JSON.stringify({ models: { defaultModelId: 'gemini-4-hydrogen-medium', list } }))
    const { ctx, create, starts, state } = await rig({
      engine: { modelCatalogFile: file, unavailableModels: [' gemini-4-argon '], configOptions: { model: 'model', effort: 'thought_level' } },
    })
    expect((await ctx.llm.listModels('mock')).map(row => row.id)).toEqual(['gemini-4-hydrogen', 'gemini-4-neon', 'gemini-4-carbon'])
    await expect(ctx.llm.resolveModelInfo('mock', 'gemini-4-argon')).rejects.toThrow(/lists no model/)
    await expect(ctx.llm.resolveCallConfig({ provider: 'mock', model: 'gemini-4-argon' })).rejects.toThrow(/lists no model/)
    const createWith = (id: string, model: string) => ctx.agents.create({
      sessionId: brandString<SessionId>(id),
      agentOptions: { provider: 'mock', model },
      meta: { cwd: state, agentPreset: 'harness-mock' },
      setup: async (agentCtx: Context) => { await ctx.agentPresets.mount(agentCtx, 'harness-mock') },
    })
    const { agent: rosterAgent } = await create('acp-excluded-roster')
    const roster = () => ctx.sessionProjections.getProjections(rosterAgent.session).values.harnessEngines?.engines.find(engine => engine.id === 'mock')
    expect(roster()).toMatchObject({ model: 'gemini-4-hydrogen', reasoningEffort: 'medium' })
    let updates = 0
    ctx.on('llm/models-updated', (provider: string) => { if (provider === 'mock') updates++ })
    writeFileSync(file, JSON.stringify({ models: { defaultModelId: 'gemini-4-neon-high', list } }))
    for (let attempt = 0; attempt < 50 && updates === 0; attempt++) await sleep(100)
    expect(updates).toBeGreaterThan(0)
    expect((await ctx.llm.listModels('mock')).map(row => row.id)).toEqual(['gemini-4-hydrogen', 'gemini-4-neon', 'gemini-4-carbon'])
    expect(roster()).toMatchObject({ model: 'gemini-4-neon', reasoningEffort: 'high' })
    const { agent: stale } = await createWith('acp-excluded-stale', 'gemini-4-argon')
    await expect(ctx.harness.lockSelection(stale)).rejects.toThrow('invalid')
    expect(ctx.harness.bindingOf(stale.session)).toBeNull()
    await send(stale, 'hello')
    expect(starts()).toEqual([])
    expect(await lastTurnEnd(stale)).toMatchObject({ reason: { kind: 'error' } })
    expect(assistants(stale)).toHaveLength(0)
  })

  it('promotes the first remaining family when an excluded model was the configured default', { timeout: TIMEOUT }, async () => {
    const dir = directory('dsh-acp-unavailable-default-')
    const file = join(dir, 'config.json')
    writeFileSync(file, JSON.stringify({ models: { defaultModelId: 'gemini-4-hydrogen-medium', list: [
      { modelId: 'gemini-4-hydrogen-low' }, { modelId: 'gemini-4-hydrogen-medium' },
      { modelId: 'gemini-4-neon-low' }, { modelId: 'gemini-4-neon-medium' },
      { modelId: 'gemini-4-argon-low' },
    ] } }))
    const { ctx, create } = await rig({
      engine: { modelCatalogFile: file, unavailableModels: ['gemini-4-hydrogen', 'gemini-4-argon'] },
    })
    expect((await ctx.llm.listModels('mock')).map(row => row.id)).toEqual(['gemini-4-neon'])
    const { agent } = await create('acp-excluded-default')
    const roster = ctx.sessionProjections.getProjections(agent.session).values.harnessEngines?.engines.find(engine => engine.id === 'mock')
    expect(roster).toMatchObject({ model: 'gemini-4-neon', reasoningEffort: 'medium' })
  })

  it('rejects a bound Session after its model leaves the catalog without starting ACP', { timeout: TIMEOUT }, async () => {
    const dir = directory('dsh-acp-excluded-bound-')
    const file = join(dir, 'config.json')
    const doc = (withArgon: boolean) => ({ models: { defaultModelId: 'gemini-4-hydrogen-medium', list: [
      { modelId: 'gemini-4-hydrogen-medium' }, { modelId: 'gemini-4-neon-medium' },
      ...withArgon ? [{ modelId: 'gemini-4-argon-medium' }] : [],
    ] } })
    writeFileSync(file, JSON.stringify(doc(true)))
    const { ctx, starts, state } = await rig({ engine: { modelCatalogFile: file, unavailableModels: [] } })
    let updates = 0
    ctx.on('llm/models-updated', (provider: string) => { if (provider === 'mock') updates++ })
    const { agent } = await ctx.agents.create({
      sessionId: brandString<SessionId>('acp-excluded-bound'),
      agentOptions: { provider: 'mock', model: 'gemini-4-argon' },
      meta: { cwd: state, agentPreset: 'harness-mock' },
      setup: async (agentCtx: Context) => { await ctx.agentPresets.mount(agentCtx, 'harness-mock') },
    })
    await ctx.harness.lockSelection(agent)
    expect(ctx.harness.bindingOf(agent.session)).toMatchObject({ provider: 'mock', model: 'gemini-4-argon' })
    writeFileSync(file, JSON.stringify(doc(false)))
    for (let attempt = 0; attempt < 50 && updates === 0; attempt++) await sleep(100)
    expect(updates).toBeGreaterThan(0)
    expect((await ctx.llm.listModels('mock')).map(row => row.id)).toEqual(['gemini-4-hydrogen', 'gemini-4-neon'])
    await send(agent, 'hello')
    expect(starts()).toEqual([])
    expect(await lastTurnEnd(agent)).toMatchObject({ reason: { kind: 'error' } })
    expect(assistants(agent)).toHaveLength(0)
  })

  it('applies unavailableModels to static route fallbacks too', { timeout: TIMEOUT }, async () => {
    const dir = directory('dsh-acp-unavailable-static-')
    const { ctx } = await rig({
      engine: {
        modelCatalogFile: join(dir, 'missing.json'),
        unavailableModels: ['m2'],
        routes: { mock: { displayName: 'Mock ACP', models: [
          { id: 'm1', name: 'Mock 1', efforts: ['low', 'high'] },
          { id: 'm2', name: 'Mock 2', efforts: ['low', 'high'] },
        ] } },
      },
    })
    expect((await ctx.llm.listModels('mock')).map(row => row.id)).toEqual(['m1'])
    await expect(ctx.llm.resolveModelInfo('mock', 'm2')).rejects.toThrow(/lists no model/)
  })

  it('excludes argon by default and restores it with an explicit empty unavailableModels', { timeout: TIMEOUT }, async () => {
    const dir = directory('dsh-acp-unavailable-defaults-')
    const file = join(dir, 'config.json')
    const list = [
      { modelId: 'gemini-4-hydrogen-medium' }, { modelId: 'gemini-4-neon-medium' },
      { modelId: 'gemini-4-carbon-medium' }, { modelId: 'gemini-4-argon-medium' },
    ]
    writeFileSync(file, JSON.stringify({ models: { defaultModelId: 'gemini-4-hydrogen-medium', list } }))
    const defaults = await rig({ engine: { modelCatalogFile: file } })
    expect((await defaults.ctx.llm.listModels('mock')).map(row => row.id)).toEqual(['gemini-4-hydrogen', 'gemini-4-neon', 'gemini-4-carbon'])
    await expect(defaults.ctx.llm.resolveModelInfo('mock', 'gemini-4-argon')).rejects.toThrow(/lists no model/)
    const restored = await rig({ engine: { modelCatalogFile: file, unavailableModels: [] } })
    expect((await restored.ctx.llm.listModels('mock')).map(row => row.id)).toEqual(['gemini-4-hydrogen', 'gemini-4-neon', 'gemini-4-carbon', 'gemini-4-argon'])
    expect((await restored.ctx.llm.resolveModelInfo('mock', 'gemini-4-argon')).id).toBe('gemini-4-argon')
  })

  async function expectFailedBeforePrompt(agent: Agent, state: string): Promise<void> {
    const end = await lastTurnEnd(agent)
    expect(end).toMatchObject({ reason: { kind: 'error' } })
    expect(JSON.stringify(end)).toContain('model selection failed')
    expect(prompts(state)).toEqual([])
    expect(assistants(agent)).toHaveLength(0)
  }

  it('fails closed when the model selector is missing or does not advertise the target', { timeout: TIMEOUT }, async () => {
    const missing = await rig({ env: { MOCK_NO_MODEL_OPTION: '1' } })
    const missingHandle = await missing.create('acp-missing-model')
    await send(missingHandle.agent, 'hello')
    await expectFailedBeforePrompt(missingHandle.agent, missing.state)

    const invalid = await rig({ env: { MOCK_MODELS: 'm2' } })
    const invalidHandle = await invalid.create('acp-invalid-model')
    await send(invalidHandle.agent, 'hello')
    await expectFailedBeforePrompt(invalidHandle.agent, invalid.state)
  })

  it('fails closed when model selection returns an old value, empty options, or drops the option', { timeout: TIMEOUT }, async () => {
    for (const [name, env] of [
      ['old', { MOCK_MODELS: 'm1,m2', MOCK_INITIAL_MODEL: 'm2', MOCK_MODEL_ECHO: 'old' }],
      ['empty', { MOCK_SET_EMPTY: '1' }],
      ['drop', { MOCK_MODEL_ECHO: 'drop' }],
    ] as const) {
      const { state, create } = await rig({ env })
      const { agent } = await create(`acp-model-echo-${name}`)
      await send(agent, 'hello')
      await expectFailedBeforePrompt(agent, state)
    }
  })

  it('starts without an effort step when the agent never advertises the effort option', { timeout: TIMEOUT }, async () => {
    const missing = await rig({ env: { MOCK_MODELS: 'm1,m2' }, engine: { configOptions: { model: 'model', effort: 'thought_level' } } })
    const missingHandle = await missing.create('acp-missing-effort', 'high')
    await send(missingHandle.agent, 'hello')
    expect(textOf(assistants(missingHandle.agent)[0])).toBe('turn 1: hello model=m1 effort=-')
    expect(prompts(missing.state)).toEqual(['"hello"'])
  })

  it('fails closed when the effort option exists but its target is not offered', { timeout: TIMEOUT }, async () => {
    const invalid = await rig({ env: { MOCK_MODELS: 'm1,m2', MOCK_EFFORTS: 'low' }, engine: { configOptions: { model: 'model', effort: 'thought_level' } } })
    const invalidHandle = await invalid.create('acp-invalid-effort', 'high')
    await send(invalidHandle.agent, 'hello')
    await expectFailedBeforePrompt(invalidHandle.agent, invalid.state)
  })

  it('records the requested effort as unapplied when the echo drops the effort option', { timeout: TIMEOUT }, async () => {
    const { ctx, state } = await rig({ env: { MOCK_MODELS: 'm1,m2' }, engine: { configOptions: { model: 'model', effort: 'thought_level' } } })
    const receipts: AcpModelSelectionReceipt[] = []
    const runtime = (ctx as unknown as { subprocess: { spawn: AcpConversationSpec['spawn'] } }).subprocess
    const spec: AcpConversationSpec = {
      displayName: 'Mock ACP', command: process.execPath, args: [mockAgent],
      configOptions: { model: 'model', effort: 'thought_level' }, resume: ['resume', 'load'],
      startTimeoutMs: 60_000, cancelGraceMs: 10_000, disposeEofGraceMs: 6000, disposeGraceMs: 3000,
      spawn: request => runtime.spawn(request), warn: () => {},
      onModelReceipt: receipt => receipts.push(receipt),
    }
    const conversation = await openAcpConversation(spec, {
      provider: 'mock', model: 'm1', reasoningEffort: brandString<ReasoningEffortId>('high'),
      cwd: state, env: { MOCK_STATE_DIR: state, MOCK_MODELS: 'm1,m2' },
      signal: new AbortController().signal,
    } as unknown as Parameters<typeof openAcpConversation>[1])
    try {
      expect(receipts.map(receipt => receipt.completed === null ? 'accepted' : 'completed')).toEqual(['accepted', 'completed'])
      expect(conversation.modelReceipt).toEqual({
        provider: 'mock', requested: { model: 'm1', reasoningEffort: 'high' },
        accepted: { transport: 'config', modelOptionId: 'model', modelValue: 'm1' },
        completed: { transport: 'config', modelOptionId: 'model', modelValue: 'm1' },
        upstreamConfirmed: false,
      })
    } finally { await conversation.close() }
  })

  it('starts without an effort step when argv carries the model and no effort option is advertised', { timeout: TIMEOUT }, async () => {
    const { ctx, state } = await rig({ env: { MOCK_MODELS: 'm1,m2' }, engine: { configOptions: { model: 'model', effort: 'thought_level' } } })
    const runtime = (ctx as unknown as { subprocess: { spawn: AcpConversationSpec['spawn'] } }).subprocess
    const conversation = await openAcpConversation({
      displayName: 'Mock ACP', command: process.execPath, args: [mockAgent],
      modelArgs: { insertAt: 1, model: ['-m', '{model}'], effort: [] },
      configOptions: { effort: 'thought_level' }, resume: ['resume', 'load'],
      startTimeoutMs: 60_000, cancelGraceMs: 10_000, disposeEofGraceMs: 6000, disposeGraceMs: 3000,
      spawn: request => runtime.spawn(request), warn: () => {},
    }, {
      provider: 'mock', model: 'm1', reasoningEffort: brandString<ReasoningEffortId>('high'),
      cwd: state, env: { MOCK_STATE_DIR: state, MOCK_MODELS: 'm1,m2' },
      signal: new AbortController().signal,
    } as unknown as Parameters<typeof openAcpConversation>[1])
    try {
      expect(conversation.modelReceipt).toEqual({
        provider: 'mock', requested: { model: 'm1', reasoningEffort: 'high' },
        accepted: { transport: 'argv', modelValue: 'm1' },
        completed: null,
        upstreamConfirmed: false,
      })
      expect(readFileSync(join(state, 'starts.log'), 'utf8')).toContain('-m m1')
    } finally { await conversation.close() }
  })

  it('fails closed when the effort echo is old or resets the model in the final snapshot', { timeout: TIMEOUT }, async () => {
    const staleEffort = await rig({
      env: { MOCK_MODELS: 'm1,m2', MOCK_EFFORTS: 'low,high', MOCK_INITIAL_EFFORT: 'low', MOCK_EFFORT_ECHO: 'old' },
      engine: { configOptions: { model: 'model', effort: 'thought_level' } },
    })
    const staleHandle = await staleEffort.create('acp-stale-effort', 'high')
    await send(staleHandle.agent, 'hello')
    await expectFailedBeforePrompt(staleHandle.agent, staleEffort.state)

    const resetModel = await rig({
      env: { MOCK_MODELS: 'm1,m2', MOCK_EFFORTS: 'low,high', MOCK_INITIAL_MODEL: 'm2', MOCK_MODEL_RESET_ON_EFFORT: '1' },
      engine: { configOptions: { model: 'model', effort: 'thought_level' } },
    })
    const resetHandle = await resetModel.create('acp-reset-model', 'high')
    await send(resetHandle.agent, 'hello')
    await expectFailedBeforePrompt(resetHandle.agent, resetModel.state)
  })

  it('accepts a matching model and effort snapshot and records staged receipts without claiming upstream confirmation', { timeout: TIMEOUT }, async () => {
    const { ctx, state, create } = await rig({
      env: { MOCK_MODELS: 'm1,m2', MOCK_EFFORTS: 'low,high' },
      engine: { configOptions: { model: 'model', effort: 'thought_level' } },
    })
    const { agent } = await create('acp-matched-receipt', 'high')
    await send(agent, 'hello')
    expect(textOf(assistants(agent)[0])).toBe('turn 1: hello model=m1 effort=high')
    expect(prompts(state)).toEqual(['"hello"'])

    const receipts: AcpModelSelectionReceipt[] = []
    const runtime = (ctx as unknown as { subprocess: { spawn: AcpConversationSpec['spawn'] } }).subprocess
    const spec: AcpConversationSpec = {
      displayName: 'Mock ACP', command: process.execPath, args: [mockAgent],
      configOptions: { model: 'model', effort: 'thought_level' }, resume: ['resume', 'load'],
      startTimeoutMs: 60_000, cancelGraceMs: 10_000, disposeEofGraceMs: 6000, disposeGraceMs: 3000,
      spawn: request => runtime.spawn(request), warn: () => {},
      onModelReceipt: receipt => receipts.push(receipt),
    }
    const conversation = await openAcpConversation(spec, {
      provider: 'mock', model: 'm1', reasoningEffort: brandString<ReasoningEffortId>('high'),
      cwd: state, env: { MOCK_STATE_DIR: state, MOCK_MODELS: 'm1,m2', MOCK_EFFORTS: 'low,high' },
      signal: new AbortController().signal,
    } as unknown as Parameters<typeof openAcpConversation>[1])
    try {
      expect(receipts.map(receipt => receipt.completed === null ? 'accepted' : 'completed')).toEqual(['accepted', 'completed'])
      expect(conversation.modelReceipt).toMatchObject({
        provider: 'mock', requested: { model: 'm1', reasoningEffort: 'high' },
        accepted: { transport: 'config', modelOptionId: 'model', modelValue: 'm1', effortOptionId: 'thought_level', effortValue: 'high' },
        completed: { transport: 'config', modelOptionId: 'model', modelValue: 'm1', effortOptionId: 'thought_level', effortValue: 'high' },
        upstreamConfirmed: false,
      })
    } finally { await conversation.close() }
  })

  it('passes a ZCode-style backslash model id and thought effort through configOptions', { timeout: TIMEOUT }, async () => {
    const modelId = 'account:bigmodel-individual-coding-plan\\GLM-5.3'
    const { create } = await rig({
      env: {
        MOCK_CAPABILITIES: 'load', MOCK_MODELS: modelId, MOCK_EFFORTS: 'low,high,max', MOCK_EFFORT_OPTION: 'thought',
      },
      engine: {
        configOptions: { model: 'model', effort: 'thought' }, resume: ['load'],
        routes: { mock: { displayName: 'Mock ACP', models: [{
          id: modelId, name: 'GLM-5.3', efforts: ['low', 'high', 'max'], defaultEffort: 'max', inputModalities: ['text', 'image'],
        }] } },
      },
      model: modelId,
    })
    const { agent } = await create('acp-zcode-model', 'max')
    await send(agent, 'hello')
    expect(textOf(assistants(agent)[0])).toBe(`turn 1: hello model=${modelId} effort=max`)
  })

  it('applies the target model before validating its model-specific thought levels', { timeout: TIMEOUT }, async () => {
    const catalogFile = join(directory('dsh-acp-thought-'), 'catalog.json')
    const flash = 'zcode-bigmodel\\glm-5.3-flash'
    const glm54 = 'zcode-bigmodel\\glm-5.4'
    writeFileSync(catalogFile, JSON.stringify({
      initial: [{ value: flash, name: 'glm-5.3-flash' }, { value: glm54, name: 'glm-5.4' }],
      models: [{ value: flash, name: 'glm-5.3-flash' }, { value: glm54, name: 'glm-5.4' }],
      defaultThoughts: ['low', 'high', 'max'],
      thoughts: { [glm54]: ['disabled', 'enabled'] },
    }))
    const { state, create } = await rig({
      env: { MOCK_MODEL_CATALOG_FILE: catalogFile },
      engine: {
        configOptions: { model: 'model', effort: 'thought' },
        routes: { mock: { displayName: 'Mock ACP', models: [
          // The static route deliberately lists a wider union so DSH lets the request reach the engine; the adapter's
          // target-model vocabulary is narrower, and the engine must reject the mismatch after switching models.
          { id: flash, name: 'glm-5.3-flash', efforts: ['low', 'high', 'max', 'enabled'], defaultEffort: 'max', inputModalities: ['text', 'image'] },
          { id: glm54, name: 'glm-5.4', efforts: ['disabled', 'enabled', 'low'], defaultEffort: 'enabled', inputModalities: ['text', 'image'] },
        ] } },
      },
      model: glm54,
    })
    for (const effort of ['enabled', 'disabled'] as const) {
      const { agent } = await create(`acp-glm54-thought-${effort}`, effort)
      await send(agent, `hello-${effort}`)
      expect(textOf(assistants(agent)[0])).toContain(`model=${glm54} effort=${effort}`)
    }
    const { agent: wrong } = await create('acp-glm54-wrong-thought', 'low')
    await send(wrong, 'must-not-run')
    expect(JSON.stringify(await lastTurnEnd(wrong))).toContain('model selection failed')
    expect(prompts(state)).not.toContain('"must-not-run"')
    const { agent: wrongFlash } = await create('acp-flash-wrong-thought', 'enabled', flash)
    await send(wrongFlash, 'must-not-run-flash')
    expect(JSON.stringify(await lastTurnEnd(wrongFlash))).toContain('model selection failed')
    expect(prompts(state)).not.toContain('must-not-run')
  })

  it.each([
    ['resume', 'missing-model'],
    ['load', 'empty'],
  ])('fails closed before prompting when %s returns a %s configOptions snapshot', { timeout: TIMEOUT }, async (capability, fault) => {
    const { ctx, state, create } = await rig({ env: { MOCK_CAPABILITIES: capability, MOCK_RESUME_CONFIG: fault } })
    const handle = await create(`acp-resume-${capability}-${fault}`)
    await send(handle.agent, 'first')
    expect(prompts(state)).toEqual(['"first"'])
    await handle.dispose()
    const resumed = await ctx.agents.resume({
      resumeSessionId: brandString<SessionId>(`acp-resume-${capability}-${fault}`),
      setup: async (agentCtx: Context) => { await ctx.agentPresets.mount(agentCtx, 'harness-mock') },
    })
    await send(resumed.agent, 'second')
    expect(await lastTurnEnd(resumed.agent)).toMatchObject({ reason: { kind: 'error' } })
    expect(JSON.stringify(await lastTurnEnd(resumed.agent))).toContain('model selection failed')
    expect(prompts(state)).toEqual(['"first"'])
  })

  it('passes the model and effort as process arguments', { timeout: TIMEOUT }, async () => {
    const { create } = await rig({
      engine: {
        configOptions: {},
        modelArgs: { insertAt: 1, model: ['-m', '{model}'], effort: ['--reasoning-effort', '{effort}'] },
      },
    })
    const { agent } = await create('acp-argv', 'high')
    await send(agent, 'hello')
    expect(textOf(assistants(agent)[0])).toBe('turn 1: hello model=m1 effort=high')
  })

  it.each(['allow', 'reject'] as const)('never makes a permanent permission choice for %s', { timeout: TIMEOUT }, async (fallback) => {
    const { create } = await rig({ env: { MOCK_PERMANENT_ONLY: '1' }, engine: { permission: { fallback } } })
    const { agent } = await create('acp-once')
    await send(agent, 'needs-permission')
    expect(textOf(assistants(agent)[0])).toContain('permission=cancelled')
  })

  it.each([
    [{ fallback: 'reject' as const }, false, 'permission=no'],
    [{ fallback: 'allow' as const }, false, 'permission=yes'],
    [{ fallback: 'ask' as const }, true, 'permission=yes'],
  ])('answers permission requests by policy %j', { timeout: TIMEOUT }, async (permission, approval, expected) => {
    const { create } = await rig({ engine: { permission: { presets: {}, ...permission } }, approval })
    const { agent } = await create('acp-permission')
    await send(agent, 'needs-permission')
    const response = textOf(assistants(agent)[0])
    if (approval) expect(response).toMatch(/<system-reminder>[\s\S]+Approval prompts are enabled[\s\S]+<\/system-reminder>/u)
    expect(response.replace(/ <system-reminder>[\s\S]*?<\/system-reminder>/gu, '')).toBe(`turn 1: needs-permission model=m1 effort=- ${expected}`)
    if (approval) {
      const decided = (await agent.session.readEvents()).filter(event => event.type === 'approval/decided')
      expect(decided).toHaveLength(1)
    }
  })

  it('authenticates when the agent requires sign-in', { timeout: TIMEOUT }, async () => {
    const { create } = await rig({ env: { MOCK_AUTH_METHOD: 'mock.signin' }, engine: { authenticate: { methodId: 'mock.signin' } } })
    const { agent } = await create('acp-auth')
    await send(agent, 'hello')
    expect(textOf(assistants(agent)[0])).toBe('turn 1: hello model=m1 effort=-')
  })

  it('reports a missing sign-in without an authentication method', { timeout: TIMEOUT }, async () => {
    const { create } = await rig({ env: { MOCK_AUTH_METHOD: 'mock.signin' } })
    const { agent } = await create('acp-noauth')
    await send(agent, 'hello')
    expect(await lastTurnEnd(agent)).toMatchObject({
      reason: {
        kind: 'error',
        error: { code: 'HARNESS_ENGINE_AUTH_REQUIRED', message: expect.stringContaining('sign in with its CLI') },
      },
    })
  })

  it('reports a failed configured sign-in method with CLI sign-in guidance', { timeout: TIMEOUT }, async () => {
    const { create } = await rig({
      env: { MOCK_AUTH_METHOD: 'mock.signin' }, engine: { authenticate: { methodId: 'mock.wrong' } },
    })
    const { agent } = await create('acp-auth-failed')
    await send(agent, 'hello')
    expect(await lastTurnEnd(agent)).toMatchObject({
      reason: {
        kind: 'error',
        error: { code: 'HARNESS_ENGINE_AUTH_REQUIRED', message: expect.stringContaining('failed; sign in with its CLI') },
      },
    })
  })

  it('cancels a running turn and continues in the same process', { timeout: TIMEOUT }, async () => {
    const { ctx, state, create, starts } = await rig()
    const { agent } = await create('acp-cancel')
    agent.followup(createUserMessage({ content: [{ type: 'text', text: 'hang now' }], source: { kind: 'user' } }))
    const deadline = Date.now() + TIMEOUT / 2
    const status = () => ctx.harness.processStatus(agent.id)
    while (!promptReached(state, 'hang now') || status()?.children !== 1) {
      if (Date.now() > deadline) throw new Error('mock agent never received the prompt')
      await sleep(20)
    }
    agent.cancel({ kind: 'user' })
    await agent.whenIdle()
    expect(status()).toMatchObject({ busy: false, children: 0 })
    expect(await lastTurnEnd(agent)).toMatchObject({ reason: { kind: 'aborted' } })

    await send(agent, 'after')
    expect(textOf(assistants(agent).at(-1))).toBe('turn 2: hang now | after model=m1 effort=-')
    expect(starts()).toHaveLength(1)
  })

  it('keeps the narration buffered behind a running tool when the turn is cancelled', { timeout: TIMEOUT }, async () => {
    const { ctx, state, create } = await rig()
    const { agent } = await create('acp-cancel-narration')
    agent.followup(createUserMessage({ content: [{ type: 'text', text: 'hang now' }], source: { kind: 'user' } }))
    const status = () => ctx.harness.processStatus(agent.id)
    const deadline = Date.now() + TIMEOUT / 2
    while (!promptReached(state, 'hang now') || status()?.children !== 1) {
      if (Date.now() > deadline) throw new Error('mock agent never reached the hanging tool call')
      await sleep(20)
    }
    // The shell tool is running and the adapter has buffered its trailing narration as the open message run.
    agent.cancel({ kind: 'user' })
    await agent.whenIdle()
    expect(status()).toMatchObject({ busy: false, children: 0 })
    expect(await lastTurnEnd(agent)).toMatchObject({ reason: { kind: 'aborted' } })

    interface PersistedAssistant { readonly interrupted?: boolean; readonly turn?: number; readonly step?: number; readonly message?: { readonly content?: readonly { readonly type: string; readonly text?: string }[] } }
    const snapshot = async () => {
      const log = await agent.session.readEvents()
      const replies = log.filter(event => event.type === 'assistant/message').map(event => event.data as unknown as PersistedAssistant)
        // Synthetic call ads for engine tool cards carry only tool-call blocks; they are not assistant prose.
        .filter(data => (data.message?.content ?? []).some(block => block.type !== 'tool-call'))
      return { log, replies }
    }
    const { log, replies } = await snapshot()
    // The narration reached the adapter only after the cancel request, while the shell tool was still running.
    // It must be kept in the durable log as an interrupted assistant tail, never stranded in an unopened step.
    const blocks = replies.flatMap(reply => reply.message?.content ?? [])
    expect(blocks.filter(block => block.type === 'text').map(block => block.text).join('')).toBe('正在运行命令，等待取消…')
    expect(blocks.filter(block => block.type === 'reasoning').map(block => block.text)).toEqual(['thinking'])
    expect(replies.length).toBeGreaterThan(0)
    expect(replies.every(reply => reply.interrupted === true)).toBe(true)
    // Exactly once, inside the aborted turn's own step, and nothing assistant-like after turn/end.
    const turnEnd = log.map(event => event.type).lastIndexOf('turn/end')
    expect(turnEnd).toBeGreaterThan(-1)
    expect(log.slice(turnEnd + 1).some(event => event.type === 'assistant/message' || event.type === 'step/start')).toBe(false)
    for (const reply of replies) {
      const at = log.findIndex(event => event.type === 'assistant/message' && (event.data as unknown as PersistedAssistant) === reply)
      expect(at).toBeGreaterThan(-1)
      expect(at).toBeLessThan(turnEnd)
    }
    // The in-flight shell tool was closed by the host as a failed result, while the adapter never fabricated a terminal state.
    const calls = log.filter(event => event.type === 'tool/call').map(event => ({
      callId: (event.data as unknown as { callId: string }).callId,
      args: JSON.parse((event.data as unknown as { arguments: string }).arguments) as { action?: string },
    }))
    const shell = calls.find(call => call.args.action === 'Shell')
    expect(shell).toBeDefined()
    const results = log.filter(event => event.type === 'tool/result').map(event => event.data as unknown as { message?: { toolCallId?: string; isError?: boolean } })
    expect(results.find(result => result.message?.toolCallId === shell?.callId)?.message?.isError).toBe(true)
    // No late duplicate or replay of the trailing run after the turn settled.
    await sleep(120)
    const later = await snapshot()
    expect(later.log.length).toBe(log.length)
    expect(later.replies).toEqual(replies)
  })

  it('keeps the narration that followed a completed tool when the turn is cancelled before the next event', { timeout: TIMEOUT }, async () => {
    const { agent } = await (await rig()).create('acp-cancel-after-tool')
    agent.followup(createUserMessage({ content: [{ type: 'text', text: 'hang-tool-done' }], source: { kind: 'user' } }))
    const deadline = Date.now() + TIMEOUT / 2
    // Wait until the finished tool reached the host log; the mock then writes its narration before answering cancel.
    const toolReached = async () => (await agent.session.readEvents()).some(event => event.type === 'tool/call'
      && ((event.data as unknown as { arguments?: string }).arguments ?? '').includes('Finished tool'))
    while (!(await toolReached())) {
      if (Date.now() > deadline) throw new Error('mock agent never finished its tool call')
      await sleep(20)
    }
    agent.cancel({ kind: 'user' })
    await agent.whenIdle()
    expect(await lastTurnEnd(agent)).toMatchObject({ reason: { kind: 'aborted' } })
    interface PersistedAssistant { readonly interrupted?: boolean; readonly message?: { readonly content?: readonly { readonly type: string; readonly text?: string }[] } }
    const replies = (await agent.session.readEvents()).filter(event => event.type === 'assistant/message')
      .map(event => event.data as unknown as PersistedAssistant)
      .filter(data => (data.message?.content ?? []).some(block => block.type !== 'tool-call'))
    // The narration came after the tool had already completed: it was still the open answer run when the turn was cancelled.
    const text = replies.flatMap(reply => reply.message?.content ?? []).filter(block => block.type === 'text').map(block => block.text).join('')
    expect(text).toBe('工具已完成，正在整理结果…')
    expect(replies.length).toBeGreaterThan(0)
    expect(replies.every(reply => reply.interrupted === true)).toBe(true)
  })

  it('separates real thoughts, progress narration, and the trailing answer across tool calls', { timeout: TIMEOUT }, async () => {
    const { create } = await rig()
    const { agent } = await create('acp-narrative')
    await send(agent, 'narrative')
    // The host turns each narration run into its own native step, so one engine turn yields several
    // assistant messages. Narration collapses into the reasoning block of its round (user decision 1A):
    // the thought and the narration run before the first tool merge into one reasoning block, the two
    // mid-turn narration runs merge into the next round's reasoning block, and only the summary that was
    // still open at settle time renders as the final body text, after the failed tool.
    const messages = assistants(agent)
    expect(messages).toHaveLength(3)
    expect(textOf(messages[0], 'reasoning')).toBe('我想先看看文件我先查看一下目录结构。')
    expect(textOf(messages[0])).toBe('')
    expect(textOf(messages[1], 'reasoning')).toBe('目录里有 3 个文件。接下来检查配置。')
    expect(textOf(messages[1])).toBe('')
    expect(textOf(messages.at(-1))).toBe('读取失败，我总结一下：配置缺失。')
  })

  it('settles the prose open at truncation as the answer and reports max tokens', { timeout: TIMEOUT }, async () => {
    const { create } = await rig()
    const { agent } = await create('acp-truncated')
    await send(agent, 'truncated')
    expect(await lastTurnEnd(agent)).toMatchObject({ reason: { kind: 'max-tokens' } })
    // Both streamed increments merge into the one answer the truncated turn settles with.
    expect(textOf(assistants(agent).at(-1))).toBe('写到一半的回答被截断')
  })

  it('forwards a narrated turn with every run classified in protocol order', { timeout: TIMEOUT }, async () => {
    const conversation = await directConversation(directory('dsh-acp-direct-narrative-'))
    try {
      const events: HarnessEngineEvent[] = []
      const outcome = await conversation.turn(turnOf(events, ['narrative'], new AbortController().signal))
      expect(outcome).toEqual({ kind: 'completed' })
      expect(events.map(event => event.kind)).toEqual(['reasoning', 'reasoning', 'tool', 'tool', 'reasoning', 'reasoning', 'tool', 'tool', 'text'])
      expect(events[0]).toEqual({ kind: 'reasoning', text: '我想先看看文件' })
      // Narration runs interrupted by tool calls collapse into reasoning (user decision 1A).
      expect(events[1]).toEqual({ kind: 'reasoning', text: '我先查看一下目录结构。' })
      expect(events[4]).toEqual({ kind: 'reasoning', text: '目录里有 3 个文件。' })
      expect(events[5]).toEqual({ kind: 'reasoning', text: '接下来检查配置。' })
      expect(events[7]).toMatchObject({ kind: 'tool', callId: 'narr-config', status: 'failed', detail: { exitCode: 1, error: 'ENOENT: config.json' } })
      // The settle flush runs after the last chunk was buffered, so the trailing answer is complete, not raced.
      expect(events.at(-1)).toEqual({ kind: 'text', text: '读取失败，我总结一下：配置缺失。', phase: 'answer' })
    } finally {
      await conversation.close()
    }
  })

  it('emits per-step stats and exact turn usage from wire.jsonl when the agent omits ACP usage', { timeout: TIMEOUT }, async () => {
    const wireHome = directory('dsh-acp-wire-home-')
    const conversation = await directConversation(directory('dsh-acp-direct-wire-'), { wireStats: true, wireStatsHomeDir: wireHome }, { MOCK_WIRE_HOME: wireHome })
    try {
      const firstEvents: HarnessEngineEvent[] = []
      expect(await conversation.turn(turnOf(firstEvents, ['one'], new AbortController().signal))).toEqual({ kind: 'completed' })
      const firstSteps = firstEvents.filter(event => event.kind === 'step')
      expect(firstSteps).toHaveLength(2)
      expect(firstSteps[0]).toMatchObject({ startedAt: expect.any(Number), firstTokenAt: expect.any(Number), completedAt: expect.any(Number), usage: { inputTokens: 100, outputTokens: 40, cacheReadTokens: 1000, cacheWriteTokens: 20 } })
      expect(firstEvents.filter(event => event.kind === 'usage').at(-1)).toMatchObject({
        turnTotals: { input: 2370, output: 100 },
        turnUsage: { inputTokens: 250, outputTokens: 100, cacheReadTokens: 2100, cacheWriteTokens: 20, totalTokens: 2470 },
        usage: { inputTokens: 150, outputTokens: 60, cacheReadTokens: 1100, cacheWriteTokens: 0 },
      })
      expect(conversation.contextUsed).toBe(1250)

      const secondEvents: HarnessEngineEvent[] = []
      expect(await conversation.turn(turnOf(secondEvents, ['two'], new AbortController().signal))).toEqual({ kind: 'completed' })
      expect(secondEvents.filter(event => event.kind === 'step')).toHaveLength(2)
    } finally {
      await conversation.close()
    }
  })

  it('streams wire steps and token_counting context occupancy live before the Kimi turn settles', { timeout: TIMEOUT }, async () => {
    const wireHome = directory('dsh-acp-wire-live-home-')
    const conversation = await directConversation(
      directory('dsh-acp-direct-wire-live-'),
      { wireStats: true, wireStatsHomeDir: wireHome, wirePollIntervalMs: 25 },
      { MOCK_WIRE_HOME: wireHome },
    )
    try {
      const events: HarnessEngineEvent[] = []
      let settled = false
      const running = conversation.turn(turnOf(events, ['wire-live'], new AbortController().signal))
      void running.then(() => { settled = true }, () => { settled = true })
      const deadline = Date.now() + 1000
      while (Date.now() < deadline && (settled || events.filter(event => event.kind === 'step').length < 2 || conversation.contextUsed !== 24_500)) {
        await sleep(20)
      }
      expect(settled).toBe(false)
      expect(events.filter(event => event.kind === 'step').length).toBeGreaterThanOrEqual(1)
      expect(conversation.contextUsed).toBe(24_500)
      expect(await running).toEqual({ kind: 'completed' })

      const steps = events.filter(event => event.kind === 'step')
      expect(steps).toHaveLength(2)
      expect(steps[0]).toMatchObject({ usage: { inputTokens: 120, outputTokens: 40, cacheReadTokens: 18_000, cacheWriteTokens: 100 } })
      expect(steps[1]).toMatchObject({ usage: { inputTokens: 200, outputTokens: 50, cacheReadTokens: 24_500, cacheWriteTokens: 0 } })
      expect(events.filter(event => event.kind === 'usage').at(-1)).toMatchObject({
        usage: { inputTokens: 200, outputTokens: 50, cacheReadTokens: 24_500, cacheWriteTokens: 0 },
        turnUsage: { inputTokens: 320, outputTokens: 90, cacheReadTokens: 42_500, cacheWriteTokens: 100 },
      })
      expect(conversation.contextUsed).toBe(24_500)
    } finally {
      await conversation.close()
    }
  })

  it('streams a usage.record step before its delayed step.end without double counting', { timeout: TIMEOUT }, async () => {
    const wireHome = directory('dsh-acp-wire-record-home-')
    const conversation = await directConversation(
      directory('dsh-acp-direct-wire-record-'),
      { wireStats: true, wireStatsHomeDir: wireHome, wirePollIntervalMs: 25 },
      { MOCK_WIRE_HOME: wireHome },
    )
    try {
      const events: HarnessEngineEvent[] = []
      let settled = false
      const running = conversation.turn(turnOf(events, ['wire-record-live'], new AbortController().signal))
      void running.then(() => { settled = true }, () => { settled = true })
      const deadline = Date.now() + 800
      while (Date.now() < deadline && (settled || events.filter(event => event.kind === 'step').length < 1 || conversation.contextUsed !== 12_180)) {
        await sleep(20)
      }
      expect(settled).toBe(false)
      expect(events.filter(event => event.kind === 'step')).toHaveLength(1)
      expect(conversation.contextUsed).toBe(12_180)
      expect(await running).toEqual({ kind: 'completed' })

      const steps = events.filter(event => event.kind === 'step')
      expect(steps).toHaveLength(1)
      expect(steps[0]).toMatchObject({
        startedAt: expect.any(Number), completedAt: expect.any(Number),
        usage: { inputTokens: 130, outputTokens: 45, cacheReadTokens: 12_000, cacheWriteTokens: 50 },
      })
      expect(events.filter(event => event.kind === 'usage').at(-1)).toMatchObject({
        usage: { inputTokens: 130, outputTokens: 45, cacheReadTokens: 12_000, cacheWriteTokens: 50 },
        turnUsage: { inputTokens: 130, outputTokens: 45, cacheReadTokens: 12_000, cacheWriteTokens: 50 },
      })
      expect(conversation.contextUsed).toBe(12_180)
    } finally {
      await conversation.close()
    }
  })

  it('retries a prompt that races a Kimi background turn once the wire is idle', { timeout: TIMEOUT }, async () => {
    const wireHome = directory('dsh-acp-wire-busy-home-')
    const conversation = await directConversation(
      directory('dsh-acp-direct-wire-busy-'),
      { wireStats: true, wireStatsHomeDir: wireHome, wireBackgroundPollMs: 10, wireBackgroundWaitMs: 1000 },
    )
    try {
      const events: HarnessEngineEvent[] = []
      expect(await conversation.turn(turnOf(events, ['busy-once'], new AbortController().signal))).toEqual({ kind: 'completed' })
      expect(events.some(event => event.kind === 'text' && event.text.length > 0)).toBe(true)
    } finally {
      await conversation.close()
    }
  })

  it('refreshes wire context occupancy after manual /compact instead of keeping stale pre-compaction tokens', { timeout: TIMEOUT }, async () => {
    const wireHome = directory('dsh-acp-wire-compact-home-')
    const conversation = await directConversation(
      directory('dsh-acp-direct-wire-compact-'),
      { wireStats: true, wireStatsHomeDir: wireHome, wirePollIntervalMs: 25 },
      { MOCK_WIRE_HOME: wireHome },
    )
    try {
      const events: HarnessEngineEvent[] = []
      expect(await conversation.turn(turnOf(events, ['plan'], new AbortController().signal))).toEqual({ kind: 'completed' })
      expect(conversation.compact).toBeDefined()
      await conversation.compact!()
      expect(conversation.contextUsed).toBe(4321)
    } finally {
      await conversation.close()
    }
  })

  it('flushes the narration open at a cancellation as trailing answer prose', { timeout: TIMEOUT }, async () => {
    const conversation = await directConversation(directory('dsh-acp-direct-cancel-'))
    try {
      const events: HarnessEngineEvent[] = []
      const signal = new AbortController()
      const settled = conversation.turn(turnOf(events, ['hang'], signal.signal))
      const deadline = Date.now() + TIMEOUT / 2
      while (!events.some(event => event.kind === 'tool' && event.callId === 'shell')) {
        if (Date.now() > deadline) throw new Error('mock agent never reached the hanging tool call')
        await sleep(20)
      }
      signal.abort()
      expect(await settled).toEqual({ kind: 'cancelled' })
      // Protocol order is kept end to end: completed observations, the real thought as reasoning, the live shell
      // call still in progress, and only then the narration buffered behind it, flushed as trailing answer prose.
      expect(events.map(event => event.kind === 'tool' ? `tool:${event.callId}:${event.status}` : `${event.kind}:${event.text}`)).toEqual([
        'tool:read-1:in_progress',
        'tool:read-1:completed',
        'reasoning:thinking',
        'tool:shell:in_progress',
        'text:正在运行命令，等待取消…',
      ])
      expect(events.at(-1)).toEqual({ kind: 'text', text: '正在运行命令，等待取消…', phase: 'answer' })
      // The cancelled turn never invents a terminal state for the tool the agent left in progress.
      expect(events.filter(event => event.kind === 'tool' && event.callId === 'shell')).toHaveLength(1)
    } finally {
      await conversation.close()
    }
  })

  it('flushes received thoughts and narration before returning failed on a failed stop reason', { timeout: TIMEOUT }, async () => {
    const conversation = await directConversation(directory('dsh-acp-direct-fail-stop-'))
    try {
      const events: HarnessEngineEvent[] = []
      const outcome = await conversation.turn(turnOf(events, ['fail-stop'], new AbortController().signal))
      expect(outcome).toMatchObject({ kind: 'failed', code: 'HARNESS_ENGINE_TURN_FAILED' })
      expect(outcome.kind === 'failed' ? outcome.message : '').toContain('request limit')
      expect(events).toEqual([
        { kind: 'reasoning', text: '失败前的思考' },
        { kind: 'text', text: '失败前的旁白', phase: 'answer' },
      ])
    } finally {
      await conversation.close()
    }
  })

  it('flushes received thoughts and narration before returning failed on a prompt error', { timeout: TIMEOUT }, async () => {
    const conversation = await directConversation(directory('dsh-acp-direct-prompt-error-'))
    try {
      const events: HarnessEngineEvent[] = []
      const outcome = await conversation.turn(turnOf(events, ['prompt-error'], new AbortController().signal))
      expect(outcome).toMatchObject({ kind: 'failed', code: 'HARNESS_ENGINE_TURN_FAILED' })
      expect(outcome.kind === 'failed' ? outcome.message : '').toContain('failed the turn')
      expect(events).toEqual([
        { kind: 'reasoning', text: '失败前的思考' },
        { kind: 'text', text: '失败前的旁白', phase: 'answer' },
      ])
    } finally {
      await conversation.close()
    }
  })

  it('flushes received thoughts and narration before returning failed when the agent exits during the turn', { timeout: TIMEOUT }, async () => {
    const conversation = await directConversation(directory('dsh-acp-direct-closed-'))
    try {
      const events: HarnessEngineEvent[] = []
      const outcome = await conversation.turn(turnOf(events, ['die'], new AbortController().signal))
      expect(outcome).toMatchObject({ kind: 'failed', code: 'HARNESS_ENGINE_TURN_FAILED' })
      // The lost connection surfaces either as the rejected prompt request or as the process exiting mid-turn.
      expect(outcome.kind === 'failed' ? outcome.message : '').toMatch(/failed the turn: (?:ACP connection closed|Mock ACP .* during the turn\.)$/)
      expect(events).toEqual([
        { kind: 'reasoning', text: '失败前的思考' },
        { kind: 'text', text: '失败前的旁白', phase: 'answer' },
      ])
    } finally {
      await conversation.close()
    }
  })

  it('flushes the buffered narration before the grace timeout closes an agent that ignores cancellation', { timeout: TIMEOUT }, async () => {
    const conversation = await directConversation(directory('dsh-acp-direct-cancel-timeout-'), { cancelGraceMs: 150 })
    try {
      const events: HarnessEngineEvent[] = []
      const signal = new AbortController()
      const settled = conversation.turn(turnOf(events, ['hang-ignore'], signal.signal))
      const deadline = Date.now() + TIMEOUT / 2
      while (!events.some(event => event.kind === 'tool' && event.callId === 'shell')) {
        if (Date.now() > deadline) throw new Error('mock agent never reached the hanging tool call')
        await sleep(20)
      }
      signal.abort()
      expect(await settled).toEqual({ kind: 'cancelled' })
      expect(events.map(event => event.kind)).toEqual(['tool', 'tool', 'reasoning', 'tool', 'text'])
      expect(events.at(-1)).toEqual({ kind: 'text', text: '正在运行命令，等待取消…', phase: 'answer' })
      expect(events.filter(event => event.kind === 'tool' && event.callId === 'shell')).toMatchObject([{ status: 'in_progress' }])
    } finally {
      await conversation.close()
    }
  })

  it('flushes the buffered narration before returning failed when the conversation closes mid-turn', { timeout: TIMEOUT }, async () => {
    const dir = directory('dsh-acp-direct-close-')
    const conversation = await directConversation(dir)
    try {
      const events: HarnessEngineEvent[] = []
      const settled = conversation.turn(turnOf(events, ['hang'], new AbortController().signal))
      const deadline = Date.now() + TIMEOUT / 2
      // The mock marks the moment its narration reached the wire; give the client a beat to receive it before closing.
      while (!existsSync(join(dir, 'hanging.log'))) {
        if (Date.now() > deadline) throw new Error('mock agent never wrote its hanging narration')
        await sleep(10)
      }
      await sleep(60)
      await conversation.close()
      const outcome = await settled
      expect(outcome).toMatchObject({ kind: 'failed', code: 'HARNESS_ENGINE_TURN_FAILED' })
      expect(events.map(event => event.kind === 'tool' ? `tool:${event.callId}:${event.status}` : `${event.kind}:${event.text}`)).toEqual([
        'tool:read-1:in_progress',
        'tool:read-1:completed',
        'reasoning:thinking',
        'tool:shell:in_progress',
        'text:正在运行命令，等待取消…',
      ])
      expect(events.at(-1)).toEqual({ kind: 'text', text: '正在运行命令，等待取消…', phase: 'answer' })
    } finally {
      await conversation.close()
    }
  })
  it('stops every agent process when the engine plugin unloads', { timeout: TIMEOUT }, async () => {
    const { engine, create, starts } = await rig()
    const { agent } = await create('acp-unload')
    await send(agent, 'first')
    const pid = Number(starts()[0]?.split(' ')[0])
    await engine.dispose()
    const deadline = Date.now() + TIMEOUT / 2
    while (alive(pid)) {
      if (Date.now() > deadline) throw new Error(`agent process ${pid} survived the engine`)
      await sleep(20)
    }
  })
})

/** Whether the mock agent recorded a prompt containing `text` in any session history. */
function promptReached(state: string, text: string): boolean {
  return readdirSync(state).some(name => name.endsWith('.json') && readFileSync(join(state, name), 'utf8').includes(text))
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (_exited) {
    // ESRCH: the process is gone.
    return false
  }
}

/** One conversation against the mock agent process, without the full harness rig, for turn-level assertions. */
async function directConversation(state: string, overrides: Partial<AcpConversationSpec> = {}, env: Record<string, string> = {}): Promise<ReturnType<typeof openAcpConversation>> {
  const ctx = new Context()
  contexts.push(ctx)
  await ctx.plugin(LocalSubprocessRuntime)
  const runtime = (ctx as unknown as { subprocess: { spawn: AcpConversationSpec['spawn'] } }).subprocess
  return openAcpConversation({
    displayName: 'Mock ACP',
    command: process.execPath,
    args: [mockAgent, '--mock-state', state],
    configOptions: { model: 'model' },
    resume: ['resume', 'load'],
    startTimeoutMs: 30_000,
    cancelGraceMs: 10_000,
    disposeEofGraceMs: 6_000,
    disposeGraceMs: 3_000,
    spawn: request => runtime.spawn(request),
    warn: () => {},
    ...overrides,
  }, {
    provider: 'mock',
    model: 'm1',
    cwd: state,
    env,
    signal: new AbortController().signal,
  } as never)
}

/** One engine turn request that records every forwarded event in order. */
function turnOf(events: HarnessEngineEvent[], text: readonly string[], signal: AbortSignal): HarnessEngineTurnRequest {
  return {
    text: [...text],
    images: [],
    signal,
    delivered: () => {},
    emit: event => { events.push(event) },
    decide: async () => 'allow' as const,
  } as HarnessEngineTurnRequest
}

describe('harness ACP engine helpers', () => {
  const spec = {
    displayName: 'Mock',
    command: 'agent',
    args: ['agent', 'stdio'],
    modelArgs: { insertAt: 1, model: ['-m', '{model}'], effort: ['--effort', '{effort}'] },
  } as const satisfies Partial<AcpConversationSpec>

  it('inserts model arguments and omits effort arguments without an effort', () => {
    expect(conversationArgv({ ...base(), ...spec }, 'grok-4.7', 'high')).toEqual(['agent', 'agent', '-m', 'grok-4.7', '--effort', 'high', 'stdio'])
    expect(conversationArgv({ ...base(), ...spec }, 'grok-4.7', undefined)).toEqual(['agent', 'agent', '-m', 'grok-4.7', 'stdio'])
  })

  it('maps stop reasons without treating an unknown reason as completion', () => {
    expect(stopOutcome('end_turn', 'Mock')).toEqual({ kind: 'completed' })
    expect(stopOutcome('max_tokens', 'Mock')).toEqual({ kind: 'max-tokens' })
    expect(stopOutcome('cancelled', 'Mock')).toEqual({ kind: 'cancelled' })
    expect(stopOutcome('max_turn_requests', 'Mock')).toMatchObject({ kind: 'failed', code: 'HARNESS_ENGINE_TURN_FAILED' })
  })
})

function base(): AcpConversationSpec {
  return {
    displayName: 'Mock',
    command: 'agent',
    args: [],
    resume: ['resume', 'load'],
    startTimeoutMs: 1_000,
    cancelGraceMs: 1_000,
    disposeEofGraceMs: 1_000,
    disposeGraceMs: 1_000,
    spawn: () => { throw new Error('not spawned in helper tests') },
    warn: () => {},
  }
}
