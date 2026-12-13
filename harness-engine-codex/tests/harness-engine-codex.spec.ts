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
  it('releases a process that ignores interruption and resumes on the next turn', { timeout: TIMEOUT }, async () => {
    const { create, starts, state } = await rig()
    const { agent } = await create('codex-interrupt')
    const pending = send(agent, 'hang')
    await vi.waitFor(() => expect(existsSync(join(state, 'busy'))).toBe(true), { timeout: 10_000 })
    agent.cancel({ kind: 'user' })
    await pending
    expect(await lastTurnEnd(agent)).toMatchObject({ reason: { kind: 'aborted' } })
    await send(agent, 'next')
    expect(texts(agent).at(-1)).toBe('resumed:next')
    expect(starts()).toHaveLength(2)
  })

  it('keeps one app-server across turns and resumes the recorded thread', { timeout: TIMEOUT }, async () => {
    const { ctx, create, starts } = await rig()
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
    expect(models.map(model => [model.id, model.name])).toEqual([['switch-model', 'switch-model']])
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
