import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { Context } from '@deepseek-ai/cordis'
import Group from '@deepseek-ai/cordis-plugin-group'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import { afterEach, describe, expect, it } from 'vitest'
import type { Agent, AgentHandle } from '@deepseek-ai/dsh-agent'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import AgentPresets from '@deepseek-ai/dsh-agent-preset-registry'
import { brandString } from '@deepseek-ai/dsh-brand'
import HarnessService from '../../harness/src/index.ts'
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
  create(id: string, effort?: string): Promise<AgentHandle>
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
    create: async (id, effort) => ctx.agents.create({
      sessionId: brandString<SessionId>(id),
      agentOptions: {
        provider: 'mock',
          model: options.model ?? 'm1',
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
    expect(calls[0]?.data).toMatchObject({ name: 'harness_external', arguments: JSON.stringify({ action: 'Read README.md', engine: 'mock', kind: 'read' }) })
    expect(allEvents.filter(event => event.type === 'tool/result')).toHaveLength(2)
    expect(starts()).toHaveLength(1)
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
    expect(roster()?.model).toBe('custom_provider:demo/MiniMax-M6')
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

  it('fails closed when the effort option is missing or its target is not advertised', { timeout: TIMEOUT }, async () => {
    const missing = await rig({ env: { MOCK_MODELS: 'm1,m2' }, engine: { configOptions: { model: 'model', effort: 'thought_level' } } })
    const missingHandle = await missing.create('acp-missing-effort', 'high')
    await send(missingHandle.agent, 'hello')
    await expectFailedBeforePrompt(missingHandle.agent, missing.state)

    const invalid = await rig({ env: { MOCK_MODELS: 'm1,m2', MOCK_EFFORTS: 'low' }, engine: { configOptions: { model: 'model', effort: 'thought_level' } } })
    const invalidHandle = await invalid.create('acp-invalid-effort', 'high')
    await send(invalidHandle.agent, 'hello')
    await expectFailedBeforePrompt(invalidHandle.agent, invalid.state)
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
