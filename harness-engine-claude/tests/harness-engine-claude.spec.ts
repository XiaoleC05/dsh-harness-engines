import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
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
import { createUserMessage, type Message } from '@deepseek-ai/dsh-llm'
import type { SessionId } from '@deepseek-ai/dsh-session'
import * as JsonlSessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import LocalSubprocessRuntime from '@deepseek-ai/dsh-subprocess-local'
import * as claude from '../src/index.ts'

const mockClaude = fileURLToPath(new URL('./mock-claude.ts', import.meta.url))
const TIMEOUT = 60_000

interface Rig {
  readonly ctx: Context
  readonly state: string
  create(id: string): Promise<AgentHandle>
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

async function rig(options: { permission?: claude.PermissionConfig; exit?: boolean; settingsFile?: string; initAfterUser?: boolean; startTimeoutMs?: number; thinking?: boolean } = {}): Promise<Rig> {
  const state = directory('dsh-claude-state-')
  const sessions = directory('dsh-claude-sessions-')
  const workspace = directory('dsh-claude-workspace-')
  const ctx = new Context()
  contexts.push(ctx)
  ctx.baseUrl = new URL('./', import.meta.url).href
  await ctx.plugin(Loader)
  ctx.loader.builtins.group = Group
  await mountAgentLoopTestDependencies(ctx)
  await ctx.plugin(JsonlSessionPersistence, { root: sessions, compression: 'none' })
  await ctx.plugin(AgentLoop, {})
  await ctx.plugin(AgentPresets, { default: 'harness-mock' })
  await ctx.plugin({
    inject: ['agentPresets'],
    async* apply(child: Context) { yield await child.agentPresets.register({ id: 'harness-mock', plugins: [] }) },
  })
  await ctx.plugin(LocalSubprocessRuntime)
  await ctx.plugin(HarnessService, {})
  await ctx.plugin(claude, {
    engine: 'claude-code',
    displayName: 'Claude Code',
    preset: 'harness-mock',
    command: process.execPath,
    args: [mockClaude],
    cancelGraceMs: 500,
    ...options.startTimeoutMs === undefined ? {} : { startTimeoutMs: options.startTimeoutMs },
    ...options.settingsFile === undefined ? {} : { settingsFile: options.settingsFile },
    ...options.permission === undefined ? {} : { permission: options.permission },
    routes: {
      mock: {
        displayName: 'Claude Code',
        env: {
          MOCK_STATE_DIR: state,
          ...options.exit === true ? { MOCK_EXIT: '1' } : {},
          ...options.initAfterUser === true ? { MOCK_INIT_AFTER_USER: '1' } : {},
          ...options.thinking === true ? { MOCK_THINKING: '1' } : {},
        },
        models: [{ id: 'm1', name: 'Mock', efforts: ['low', 'high'], defaultEffort: 'high' }],
      },
    },
  })
  return {
    ctx,
    state,
    create: (id) => ctx.agents.create({
      sessionId: brandString<SessionId>(id),
      agentOptions: { provider: 'mock', model: 'm1' },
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

function texts(agent: Agent): string[] {
  return agent.session.deriveMessages()
    .filter((message): message is Extract<Message, { role: 'assistant' }> => message.role === 'assistant')
    .map(message => message.content.flatMap(block => block.type === 'text' ? [block.text] : []).join(''))
}

async function lastTurnEnd(agent: Agent): Promise<unknown> {
  return (await agent.session.readEvents()).filter(event => event.type === 'turn/end').at(-1)?.data
}

describe('harness Claude Code engine', () => {
  it('appends the Session prompt from a private file and removes it with the process', { timeout: TIMEOUT }, async () => {
    const { create, starts } = await rig()
    const handle = await create('claude-brief')
    await send(handle.agent, 'hello')
    const argv = (starts().at(-1) ?? '').split(' ')
    const at = argv.indexOf('--append-system-prompt-file')
    expect(at).toBeGreaterThan(-1)
    const file = argv[at + 1] ?? ''
    expect(readFileSync(file, 'utf8')).toContain('## Execution environment')
    await handle.dispose()
    await vi.waitFor(() => expect(existsSync(file)).toBe(false), { timeout: 10_000 })
  })

  it('mounts the Host tool endpoint from a config file it removes with the process', { timeout: TIMEOUT }, async () => {
    const { create, starts } = await rig()
    const handle = await create('claude-mcp')
    await send(handle.agent, 'hello')
    const argv = (starts().at(-1) ?? '').split(' ')
    const at = argv.indexOf('--mcp-config')
    expect(at).toBeGreaterThan(-1)
    const file = argv[at + 1] ?? ''
    const config = JSON.parse(readFileSync(file, 'utf8')) as { mcpServers?: Record<string, unknown> }
    expect(config.mcpServers?.['dsh']).toMatchObject({ type: 'http', url: expect.stringContaining('/mcp?token=') })
    await handle.dispose()
    await vi.waitFor(() => expect(existsSync(file)).toBe(false), { timeout: 10_000 })
  })

  it('passes an approved question to the native dsh question service', async () => {
    const { ctx, create } = await rig({ permission: { presets: {}, fallback: 'allow' } })
    ctx.provide('userQuestions' as never, { ask: async () => ({ answers: [{ id: '0', selected: ['绿'] }] }) } as never)
    const { agent } = await create('claude-question')
    await send(agent, 'ask-user')
    expect(texts(agent)).toEqual(['绿'])
  })

  it('steers a running session and compacts it without leaking output into the next turn', { timeout: TIMEOUT }, async () => {
    const { create, ctx, state } = await rig()
    const { agent } = await create('claude-steer')
    const control = (method: string, value = '') => Reflect.get(ctx.harness, 'operate').call(
      ctx.harness, method, { sessionId: agent.id, value }, new AbortController().signal)
    const pending = send(agent, 'hang')
    await vi.waitFor(() => expect(existsSync(join(state, 'busy'))).toBe(true), { timeout: 10_000 })
    await control('steer', '补充')
    await pending
    await control('compact')
    expect(ctx.harness.processStatus(agent.id)).toMatchObject({ contextUsed: 23 })
    await send(agent, 'next')
    expect(texts(agent)).toEqual(['fresh:补充', 'fresh:next'])
  })

  it('uses the latest parent message with its cache and resolved model window across tool calls and streams', async () => {
    const { ctx, create } = await rig()
    const { agent } = await create('claude-usage')
    await send(agent, 'usage')
    // Output (30) is billed but excluded until the next prompt includes it.
    expect(ctx.harness.processStatus(agent.id)).toMatchObject({ contextUsed: 650, contextWindow: 200000 })
    const event = (await agent.session.readEvents()).find(event => event.type === 'assistant/message')
    expect(event?.data.usage).toMatchObject({ inputTokens: 50, outputTokens: 30, cacheReadTokens: 400, cacheWriteTokens: 200, totalTokens: 680 })
    const overview = await Reflect.get(ctx.harness, 'operate').call(ctx.harness, 'overview', { sessionId: agent.id }, new AbortController().signal)
    expect(overview.metrics[0]).toMatchObject({ input: 9650, output: 60, costUsd: 0.125 })
    await send(agent, 'stream-usage')
    expect(ctx.harness.processStatus(agent.id)).toMatchObject({ contextUsed: 450, contextWindow: 200000 })
  })

  it('counts every internal model request of one DSH turn without changing the context sample', { timeout: TIMEOUT }, async () => {
    const { ctx, create } = await rig()
    const { agent } = await create('claude-multi-step')
    await send(agent, 'multi-step')
    const events = await agent.session.readEvents()
    expect(events.filter(event => event.type === 'plugin:harness/step')).toHaveLength(2)
    const stats = ctx.sessionProjections.getProjections(agent.session).values.harnessStats
    expect(stats).toMatchObject({
      turns: 1, steps: 2, ttftSteps: 2, decodeTokens: 50, uncachedInputTokens: 300,
      outputTokens: 50, cacheReadTokens: 3000, cacheWriteTokens: 30, usageComplete: true,
    })
    expect(stats?.ttftMs).toBeGreaterThan(0)
    expect(stats?.decodeMs).toBeGreaterThan(0)
    const assistant = events.findLast(event => event.type === 'assistant/message' && event.data.message.content.some(block => block.type === 'text'))
    // The host keeps the latest request for context pressure; cumulative billing lives in harnessStats.
    expect(assistant?.data.usage).toMatchObject({ inputTokens: 200, outputTokens: 30, cacheReadTokens: 2000, cacheWriteTokens: 20 })
    expect(ctx.harness.processStatus(agent.id)).toMatchObject({ contextUsed: 2220, contextWindow: 200000 })
  })

  it('does not count an id-less snapshot after message_stop as a second request', { timeout: TIMEOUT }, async () => {
    const { ctx, create } = await rig()
    const { agent } = await create('claude-anonymous-stop')
    await send(agent, 'anonymous-stop')
    expect(await agent.session.readEvents().then(events => events.filter(event => event.type === 'plugin:harness/step'))).toHaveLength(1)
    expect(ctx.sessionProjections.getProjections(agent.session).values.harnessStats).toMatchObject({
      turns: 1, steps: 1, uncachedInputTokens: 10, outputTokens: 5, usageComplete: true,
    })
  })

  it('tracks a background shell across turns until Claude reports completion', async () => {
    const { ctx, create } = await rig()
    const { agent } = await create('claude-processes')
    const status = () => ctx.harness.processStatus(agent.id)
    await send(agent, 'background')
    expect(status()).toMatchObject({ engine: 'Claude Code', busy: false, children: 1 })
    expect(status()?.subagents ?? []).toEqual([])
    await send(agent, 'stopped')
    expect(status()).toMatchObject({ engine: 'Claude Code', busy: false, children: 0 })
    expect(status()?.subagents ?? []).toEqual([])
  })

  it('pairs agent tools with Claude task updates and limits the snapshot to status and display names', async () => {
    const { ctx, create } = await rig()
    const { agent } = await create('claude-subagents')
    const status = () => ctx.harness.processStatus(agent.id)
    await send(agent, 'agents')
    expect(status()?.children).toBe(0)
    expect(status()?.subagents).toEqual([
      { id: 'bg-review', name: 'review', status: 'running' },
      { id: 'call-2', name: 'Explore', status: 'completed' },
      { id: 'call-3', status: 'failed' },
    ])
    await send(agent, 'pause')
    expect(status()?.subagents).toContainEqual({ id: 'bg-review', name: 'review', status: 'waiting' })
    await send(agent, 'finish-agent')
    expect(status()?.subagents).toHaveLength(3)
    expect(status()?.subagents).toContainEqual({ id: 'bg-review', name: 'review', status: 'completed' })
  })

  it('releases a process that ignores interruption and resumes on the next turn', { timeout: TIMEOUT }, async () => {
    const { create, starts, state } = await rig()
    const { agent } = await create('claude-interrupt')
    const pending = send(agent, 'hang')
    await vi.waitFor(() => expect(existsSync(join(state, 'busy'))).toBe(true), { timeout: 10_000 })
    agent.cancel({ kind: 'user' })
    await pending
    expect(await lastTurnEnd(agent)).toMatchObject({ reason: { kind: 'aborted' } })
    await send(agent, 'next')
    expect(texts(agent).at(-1)).toBe('resumed:next')
    expect(starts()).toHaveLength(2)
  })

  it('keeps one Claude process across turns and resumes it with --resume', { timeout: TIMEOUT }, async () => {
    const { ctx, create, starts } = await rig()
    const handle = await create('claude-turns')
    await send(handle.agent, 'first')
    await send(handle.agent, 'second')
    expect(texts(handle.agent)).toEqual(['fresh:first', 'fresh:second'])
    expect(starts()).toHaveLength(1)
    await handle.dispose()

    const resumed = await ctx.agents.resume({
      resumeSessionId: brandString<SessionId>('claude-turns'),
      setup: async (agentCtx: Context) => { await ctx.agentPresets.mount(agentCtx, 'harness-mock') },
    })
    await send(resumed.agent, 'third')
    expect(texts(resumed.agent).at(-1)).toBe('resumed:third')
    expect(starts()).toHaveLength(2)
    expect(starts()[1]).toContain('--resume')
    expect(starts()[1]).toContain('session-1')
    expect(starts()[1]).toContain('--model')
    expect(starts()[1]).toContain('m1')
  })

  it('sends the user message before system init and still resumes that session', { timeout: TIMEOUT }, async () => {
    const { ctx, create, starts } = await rig({ initAfterUser: true, startTimeoutMs: 2_000 })
    const handle = await create('claude-late-init')
    await send(handle.agent, 'ping')
    expect(texts(handle.agent)).toEqual(['fresh:ping'])
    await handle.dispose()
    const resumed = await ctx.agents.resume({
      resumeSessionId: brandString<SessionId>('claude-late-init'),
      setup: async (agentCtx: Context) => { await ctx.agentPresets.mount(agentCtx, 'harness-mock') },
    })
    await send(resumed.agent, 'again')
    expect(texts(resumed.agent).at(-1)).toBe('resumed:again')
    expect(starts()[1]).toContain('--resume')
    expect(starts()[1]).toContain('session-1')
  })

  it('streams thinking_delta into the reasoning block before the assistant text', { timeout: TIMEOUT }, async () => {
    const { create } = await rig({ thinking: true })
    const { agent } = await create('claude-thinking')
    await send(agent, 'think')
    const blocks = agent.session.deriveMessages()
      .filter((message): message is Extract<Message, { role: 'assistant' }> => message.role === 'assistant')
      .flatMap(message => message.content.map(block => block.type === 'text' || block.type === 'reasoning' ? `${block.type}:${block.text}` : block.type))
    expect(blocks).toContain('reasoning:pondering')
    expect(blocks.some(block => block.startsWith('text:') && block.includes('streamed'))).toBe(true)
  })

  it('emits each streamed and complete text block once across assistant messages', async () => {
    const { create } = await rig()
    const { agent } = await create('claude-mixed')
    await send(agent, 'mixed')
    expect(texts(agent)).toEqual(['first second final'])
  })

  it('does not repeat streamed thinking or text when Claude snapshots each block with a local index', async () => {
    const { create } = await rig()
    const { agent } = await create('claude-split-blocks')
    await send(agent, 'split-blocks')
    const blocks = agent.session.deriveMessages()
      .filter((message): message is Extract<Message, { role: 'assistant' }> => message.role === 'assistant')
      .flatMap(message => message.content.flatMap(block => block.type === 'text' ? [`text:${block.text}`] : block.type === 'reasoning' ? [`reasoning:${block.text}`] : []))
    expect(blocks).toEqual(['reasoning:先想', 'text:最终答案'])
    expect(await lastTurnEnd(agent)).toMatchObject({ reason: { kind: 'completed' } })
  })

  it('records delivery even when only the result carries the session id', async () => {
    const { create } = await rig({ initAfterUser: true })
    const { agent } = await create('claude-result-only')
    await send(agent, 'result-only')
    expect((await agent.session.readEvents()).filter(event => String(event.type) === 'plugin:harness/delivered')).toHaveLength(1)
  })

  it('answers a tool permission from the harness policy', { timeout: TIMEOUT }, async () => {
    const { create } = await rig({ permission: { presets: {}, fallback: 'allow' } })
    const { agent } = await create('claude-permission')
    await send(agent, 'needs-permission')
    expect(texts(agent)).toEqual(['fresh:needs-permission:allow'])
  })

  it('lists models from settings.json without starting Claude', async () => {
    const root = directory('dsh-claude-settings-')
    const file = join(root, 'settings.json')
    writeFileSync(file, JSON.stringify({
      env: {
        ANTHROPIC_AUTH_TOKEN: 'secret-token',
        ANTHROPIC_MODEL: 'MiniMax-M4[1m]',
        ANTHROPIC_DEFAULT_SONNET_MODEL: 'MiniMax-M4[1m]',
        ANTHROPIC_DEFAULT_SONNET_MODEL_NAME: 'MiniMax-M4',
        CLAUDE_CODE_AUTO_COMPACT_WINDOW: '1000000',
      },
      modelSettings: { 'MiniMax-M4[1m]': { effortLevel: 'unsupported' } },
      effortLevel: 'low',
    }))
    const { ctx, starts } = await rig({ settingsFile: file })
    const models = await ctx.llm.listModels('mock')
    expect(models.map(model => [model.id, model.name])).toEqual([['MiniMax-M4[1m]', 'MiniMax-M4']])
    expect(JSON.stringify(models)).not.toContain('secret-token')
    const resolved = await ctx.llm.resolveModelInfo('mock', 'MiniMax-M4[1m]')
    expect(resolved.context).toEqual({ contextWindow: 1_000_000 })
    expect(resolved.reasoning).toMatchObject({
      defaultEffort: 'low',
      efforts: [{ id: 'low' }, { id: 'high' }],
    })
    expect(starts()).toEqual([])
    const updated = new Promise<string>((resolve) => {
      ctx.on('llm/models-updated', (provider) => { resolve(provider) })
    })
    writeFileSync(file, JSON.stringify({ env: { ANTHROPIC_MODEL: 'Other-Model', ANTHROPIC_MODEL_NAME: 'Other' } }))
    expect(await updated).toBe('mock')
    expect((await ctx.llm.listModels('mock')).map(model => model.name)).toEqual(['Other'])
    rmSync(file)
    expect((await ctx.llm.listModels('mock')).map(model => model.id)).toEqual(['m1'])
  })

  it('fails startup when Claude exits before the session is ready', { timeout: TIMEOUT }, async () => {
    const { create } = await rig({ exit: true })
    const { agent } = await create('claude-exit')
    await send(agent, 'hello')
    expect(await lastTurnEnd(agent)).toMatchObject({ reason: { kind: 'error', error: { code: 'HARNESS_ENGINE_START_FAILED' } } })
  })
})
