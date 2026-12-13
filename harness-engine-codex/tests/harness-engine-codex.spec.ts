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
import * as codex from '../src/index.ts'

const mockCodex = fileURLToPath(new URL('./mock-codex.ts', import.meta.url))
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

async function rig(options: { permission?: codex.PermissionConfig; resume?: 'fail'; configFile?: string } = {}): Promise<Rig> {
  const state = directory('dsh-codex-state-')
  const sessions = directory('dsh-codex-sessions-')
  const workspace = directory('dsh-codex-workspace-')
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
  await ctx.plugin(codex, {
    engine: 'codex',
    displayName: 'Codex',
    preset: 'harness-mock',
    command: process.execPath,
    args: [mockCodex],
    cancelGraceMs: 500,
    ...options.configFile === undefined ? {} : { configFile: options.configFile },
    ...options.permission === undefined ? {} : { permission: options.permission },
    routes: {
      mock: {
        displayName: 'Codex',
        env: {
          MOCK_STATE_DIR: state,
          ...options.resume === 'fail' ? { MOCK_RESUME: 'fail' } : {},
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

describe('harness Codex engine', () => {
  it('starts the engine with the same Codex directory as the discovered catalog', async () => {
    const root = directory('dsh-codex-home-')
    const configFile = join(root, 'config.toml')
    writeFileSync(configFile, 'model = "m1"\n')
    const { create, state } = await rig({ configFile })
    const { agent } = await create('codex-config-dir')
    await send(agent, 'hello')
    expect(readFileSync(join(state, 'config-dir'), 'utf8')).toBe(root)
  })

  it('gives a new thread the Session prompt as developer instructions', { timeout: TIMEOUT }, async () => {
    const { create, state } = await rig()
    const { agent } = await create('codex-brief')
    await send(agent, 'hello')
    const thread = JSON.parse(readFileSync(join(state, 'thread.json'), 'utf8')) as { method?: string, params?: { developerInstructions?: string } }
    expect(thread.method).toBe('thread/start')
    expect(thread.params?.developerInstructions).toContain('## Execution environment')
    expect(thread.params?.developerInstructions).toContain('Codex')
  })

  it('mounts the Host tool endpoint through config overrides', { timeout: TIMEOUT }, async () => {
    const { create, starts } = await rig()
    const { agent } = await create('codex-mcp')
    await send(agent, 'hello')
    const argv = starts().at(-1) ?? ''
    expect(argv).toContain('-c mcp_servers.dsh.url="http://127.0.0.1:')
    expect(argv).toContain('token=')
  })

  it('isolates live commands by session across turns and removes them on completion and release', async () => {
    const { ctx, create } = await rig()
    const { agent } = await create('codex-processes')
    const { agent: other } = await create('codex-unrelated')
    const status = (target: Agent) => ctx.harness.processStatus(target.id)
    expect(status(agent)).toBeNull()
    await send(agent, 'start-command')
    expect(status(agent)).toMatchObject({ engine: 'Codex', busy: false, children: 1 })
    expect(status(agent)?.subagents ?? []).toEqual([])
    expect(status(other)).toBeNull()
    await send(agent, 'stop-command')
    expect(status(agent)).toMatchObject({ engine: 'Codex', busy: false, children: 0 })
    expect(status(agent)?.subagents ?? []).toEqual([])
  })

  it('tracks child agents separately from commands and never forwards their prompts or messages', async () => {
    const { ctx, create } = await rig()
    const { agent } = await create('codex-subagents')
    const status = () => ctx.harness.processStatus(agent.id)
    await send(agent, 'spawn-agents')
    expect(status()?.children).toBe(0)
    expect(status()?.subagents).toEqual([
      { id: 'child', name: 'Ada', status: 'waiting' },
      { id: 'second', name: 'review', status: 'running' },
    ])
    await send(agent, 'finish-agents')
    expect(status()?.subagents).toEqual([
      { id: 'child', name: 'Ada', status: 'failed' },
      { id: 'second', name: 'review', status: 'completed' },
    ])
    expect(texts(agent)).toEqual(['fresh:spawn-agents', 'fresh:finish-agents'])
  })

  it('releases a process that ignores interruption and resumes on the next turn', { timeout: TIMEOUT }, async () => {
    const { ctx, create, starts, state } = await rig()
    const { agent } = await create('codex-interrupt')
    const pending = send(agent, 'hang')
    await vi.waitFor(() => expect(existsSync(join(state, 'busy'))).toBe(true), { timeout: 10_000 })
    const status = () => ctx.harness.processStatus(agent.id)
    expect(status()).toMatchObject({ engine: 'Codex', busy: true, children: 0 })
    expect(status()?.subagents ?? []).toEqual([])
    agent.cancel({ kind: 'user' })
    await pending
    expect(status()).toBeNull()
    expect(await lastTurnEnd(agent)).toMatchObject({ reason: { kind: 'aborted' } })
    await send(agent, 'next')
    expect(texts(agent).at(-1)).toBe('resumed:next')
    expect(starts()).toHaveLength(2)
  })

  it('keeps one app-server across turns and resumes the recorded thread', { timeout: TIMEOUT }, async () => {
    const { ctx, create, starts, state } = await rig()
    const handle = await create('codex-turns')
    await send(handle.agent, 'first')
    await send(handle.agent, 'second')
    expect(texts(handle.agent)).toEqual(['fresh:first', 'fresh:second'])
    expect(starts()).toHaveLength(1)
    await handle.dispose()

    const resumed = await ctx.agents.resume({
      resumeSessionId: brandString<SessionId>('codex-turns'),
      setup: async (agentCtx: Context) => { await ctx.agentPresets.mount(agentCtx, 'harness-mock') },
    })
    await send(resumed.agent, 'third')
    expect(texts(resumed.agent).at(-1)).toBe('resumed:third')
    expect(starts()).toHaveLength(2)
    const thread = JSON.parse(readFileSync(join(state, 'thread.json'), 'utf8')) as { method?: string, params?: { developerInstructions?: string } }
    expect(thread.method).toBe('thread/resume')
    expect(thread.params?.developerInstructions).toContain('## Execution environment')
  })

  it('interrupts a delayed start by id and keeps the acknowledged thread', { timeout: TIMEOUT }, async () => {
    const { create, starts, state } = await rig()
    const { agent } = await create('codex-late')
    const pending = send(agent, 'late-start')
    await vi.waitFor(() => expect(existsSync(join(state, 'busy'))).toBe(true), { timeout: 10_000 })
    agent.cancel({ kind: 'user' })
    await pending
    await send(agent, 'next')
    expect(texts(agent).at(-1)).toBe('fresh:next')
    expect(starts()).toHaveLength(1)
    expect((await agent.session.readEvents()).filter(event => event.type === 'plugin:harness/delivered')).toHaveLength(2)
  })

  it('keeps the final message after a streamed item and ignores a stale completion', async () => {
    const { create } = await rig()
    const { agent } = await create('codex-mixed')
    await send(agent, 'mixed')
    expect(texts(agent)).toEqual(['partial fresh:mixed'])
    expect(await lastTurnEnd(agent)).toMatchObject({ reason: { kind: 'completed' } })
  })

  it('records only the last valid prompt, disjoint from cache hits, even before the start reply', async () => {
    const { ctx, create } = await rig()
    const { agent } = await create('codex-usage')
    await send(agent, 'usage')
    expect(ctx.harness.processStatus(agent.id)).toMatchObject({ contextWindow: 128_000, contextUsed: 6255 })
    const settled = (await agent.session.readEvents()).find(event => event.type === 'assistant/message')
    expect(settled?.data.usage).toEqual({
      inputTokens: 3600, outputTokens: 255, cacheReadTokens: 2300, cacheWriteTokens: 100,
      reasoningTokens: 70, totalTokens: 6255,
    })
  })

  it('accepts a command when the harness policy allows it', { timeout: TIMEOUT }, async () => {
    const { create } = await rig({ permission: { presets: {}, fallback: 'allow' } })
    const { agent } = await create('codex-permission')
    await send(agent, 'needs-permission')
    expect(texts(agent)).toEqual(['fresh:needs-permission:accept'])
  })

  it('lists the config.toml model without starting Codex', async () => {
    const root = directory('dsh-codex-config-')
    const file = join(root, 'config.toml')
    writeFileSync(file, [
      'model = "switch-model"',
      'model_context_window = 1000000',
      'model_reasoning_effort = "low"',
      'experimental_bearer_token = "secret-token"',
      '',
      '[model_providers.custom]',
      'model = "hidden-model"',
    ].join('\n'))
    const { ctx, starts } = await rig({ configFile: file })
    const models = await ctx.llm.listModels('mock')
    expect(models.map(model => [model.id, model.name])).toEqual([['switch-model', 'switch-model'], ['m1', 'Mock']])
    expect(JSON.stringify(models)).not.toContain('secret-token')
    expect(JSON.stringify(models)).not.toContain('hidden-model')
    const resolved = await ctx.llm.resolveModelInfo('mock', 'switch-model')
    expect(resolved.context).toEqual({ contextWindow: 1_000_000 })
    expect(resolved.reasoning?.defaultEffort).toBe('low')
    expect(starts()).toEqual([])
    const updated = new Promise<string>((resolve) => {
      ctx.on('llm/models-updated', (provider) => { resolve(provider) })
    })
    writeFileSync(file, 'model = "m1"\n')
    expect(await updated).toBe('mock')
    expect((await ctx.llm.listModels('mock')).map(model => [model.id, model.name])).toEqual([['m1', 'Mock']])
    rmSync(file)
    expect((await ctx.llm.listModels('mock')).map(model => model.id)).toEqual(['m1'])
  })

  it('merges individual catalog rows, profiles and route models by id, keeping only model metadata', async () => {
    const root = directory('dsh-codex-merged-')
    const file = join(root, 'config.toml')
    const catalog = join(root, 'catalog.json')
    writeFileSync(file, [
      'model = "primary"',
      'model_context_window = 1000000',
      'model_catalog_json = "catalog.json"',
      'profile = "fast"',
      '[profiles.fast]',
      'model = "m1"',
      'model_context_window = 64000',
      'model_reasoning_effort = "low"',
      '[profiles."another.model"]',
      'model = "from-profile"',
      'model_context_window = 32000',
      '[profiles.fast.provider]',
      'model = "nested"',
      '[model_providers.example]',
      'model = "ignored"',
    ].join('\n'))
    writeFileSync(catalog, JSON.stringify({ models: [
      { slug: 'm1', display_name: 'Duplicate', context_window: 8000 },
      { slug: 'primary' },
      { slug: ' extra ', display_name: 'Extra', context_window: 128000, max_context_window: 256000,
        supported_reasoning_levels: [{ effort: 'medium' }], default_reasoning_level: 'medium',
        input_modalities: ['text', 'image', 'audio'], instructions: 'never displayed' },
      { id: 'extra', context_window: 999999 },
      { id: 'bare' },
      null, { slug: '   ' }, { slug: 'hidden', visibility: 'hide' },
    ] }))
    const { ctx, starts } = await rig({ configFile: file })
    const rows = await ctx.llm.listModels('mock')
    expect(rows.map(row => [row.id, row.name])).toEqual([
      ['m1', 'Mock'], ['primary', 'primary'], ['from-profile', 'from-profile'], ['extra', 'Extra'], ['bare', 'bare'],
    ])
    expect(JSON.stringify(rows)).not.toContain('never displayed')
    const info = await Promise.all(rows.map(row => ctx.llm.resolveModelInfo('mock', row.id)))
    expect(info.map(row => row.context?.contextWindow)).toEqual([64000, 1000000, 32000, 256000, undefined])
    expect(info[0]?.reasoning?.defaultEffort).toBe('low')
    expect(info[3]?.reasoning?.efforts.map(level => level.id)).toEqual(['medium'])
    expect(info[3]?.reasoning?.defaultEffort).toBe('medium')
    expect(info[3]?.inputModalities).toEqual(['text', 'image'])
    expect(starts()).toEqual([])
  })

  it('reads a catalog without a primary model and watches additions, removals and path changes', async () => {
    const root = directory('dsh-codex-catalog-only-')
    const file = join(root, 'config.toml')
    const catalog = join(root, 'catalog.json')
    writeFileSync(file, 'model_catalog_json = "catalog.json"\n')
    writeFileSync(catalog, JSON.stringify({ models: [{ id: 'extra' }] }))
    writeFileSync(join(root, 'models_cache.json'), JSON.stringify({ models: [{ id: 'cached' }] }))
    const { ctx } = await rig({ configFile: file })
    const ids = async () => (await ctx.llm.listModels('mock')).map(row => row.id)
    expect(await ids()).toEqual(['m1', 'extra'])

    const updates = vi.fn()
    ctx.on('llm/models-updated', updates)
    writeFileSync(catalog, JSON.stringify({ models: [{ id: 'extra' }, { slug: 'added' }] }))
    await vi.waitFor(() => expect(updates).toHaveBeenCalledWith('mock'), { timeout: 3_000 })
    expect(await ids()).toEqual(['m1', 'extra', 'added'])
    writeFileSync(catalog, '{')
    expect(await ids()).toEqual(['m1'])
    updates.mockClear()
    writeFileSync(file, '# default catalog\n')
    await vi.waitFor(() => expect(updates).toHaveBeenCalledWith('mock'), { timeout: 3_000 })
    expect(await ids()).toEqual(['m1', 'cached'])
    writeFileSync(file, 'model = "unterminated')
    expect(await ids()).toEqual(['m1'])
  })

  it('uses a catalog window even when efforts come from the route', async () => {
    const root = directory('dsh-codex-window-')
    const file = join(root, 'config.toml')
    writeFileSync(join(root, 'catalog.json'), JSON.stringify({ models: [{ id: 'm1', context_window: 800000 }] }))
    writeFileSync(file, 'model = "m1"\nmodel_catalog_json = "catalog.json"\nmodel_context_window = 200_000\n')
    const { ctx } = await rig({ configFile: file })
    const info = await ctx.llm.resolveModelInfo('mock', 'm1')
    expect(info.context?.contextWindow).toBe(800_000)
    expect(info.reasoning?.defaultEffort).toBe('high')
  })

  it('lists only the efforts the catalog model advertises', async () => {
    const root = directory('dsh-codex-catalog-')
    const catalog = join(directory('dsh-codex-external-'), 'catalog.json')
    const file = join(root, 'config.toml')
    writeFileSync(catalog, JSON.stringify({
      models: [{
        slug: 'switch-model',
        default_reasoning_level: 'ultra',
        max_context_window: 500000,
        supported_reasoning_levels: [{ effort: 'high' }, { effort: 'ultra' }],
      }],
    }))
    writeFileSync(file, [
      'model = "switch-model"',
      'model_reasoning_effort = "high"',
      'model_context_window = 872000',
      `model_catalog_json = '${catalog}'`,
    ].join('\n'))
    const { ctx, starts } = await rig({ configFile: file })
    const resolved = await ctx.llm.resolveModelInfo('mock', 'switch-model')
    expect(resolved.reasoning?.efforts.map(level => level.id)).toEqual(['high', 'ultra'])
    expect(resolved.reasoning?.defaultEffort).toBe('high')
    expect(resolved.context).toEqual({ contextWindow: 872_000 })
    expect(starts()).toEqual([])
    const updated = new Promise<string>((resolve) => {
      ctx.on('llm/models-updated', (provider) => { resolve(provider) })
    })
    writeFileSync(catalog, JSON.stringify({
      models: [{ slug: 'switch-model', supported_reasoning_levels: [{ effort: 'medium' }] }],
    }))
    expect(await updated).toBe('mock')
    const changed = await ctx.llm.resolveModelInfo('mock', 'switch-model')
    expect(changed.reasoning?.efforts.map(level => level.id)).toEqual(['medium'])
  })

  it('fails the turn when the recorded thread cannot be resumed', { timeout: TIMEOUT }, async () => {
    const { ctx, create } = await rig({ resume: 'fail' })
    const handle = await create('codex-lost')
    await send(handle.agent, 'first')
    await handle.dispose()
    const resumed = await ctx.agents.resume({
      resumeSessionId: brandString<SessionId>('codex-lost'),
      setup: async (agentCtx: Context) => { await ctx.agentPresets.mount(agentCtx, 'harness-mock') },
    })
    await send(resumed.agent, 'second')
    expect(await lastTurnEnd(resumed.agent)).toMatchObject({ reason: { kind: 'error', error: { code: 'HARNESS_ENGINE_SESSION_LOST' } } })
  })
})
