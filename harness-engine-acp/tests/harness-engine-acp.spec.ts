import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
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
import { conversationArgv, stopOutcome, type AcpConversationSpec } from '../src/conversation.ts'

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

async function rig(options: { env?: Record<string, string>; engine?: Partial<acp.Config>; approval?: boolean; brief?: string } = {}): Promise<Rig> {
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
  await ctx.plugin(HarnessService, {})
  const engine = ctx.plugin(acp, {
    engine: 'mock',
    displayName: 'Mock ACP',
    preset: 'harness-mock',
    command: process.execPath,
    args: [mockAgent],
    configOptions: { model: 'model' },
    routes: {
      mock: {
        displayName: 'Mock ACP',
        env: { MOCK_STATE_DIR: state, ...options.env },
        models: [{ id: 'm1', name: 'Mock 1', efforts: ['low', 'high'] }],
      },
    },
    ...options.engine,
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
        model: 'm1',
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
}

function textOf(message: Extract<Message, { role: 'assistant' }> | undefined, type: 'text' | 'reasoning' = 'text'): string {
  return (message?.content ?? []).flatMap(block => block.type === type ? [block.text] : []).join('')
}

async function lastTurnEnd(agent: Agent): Promise<unknown> {
  return (await agent.session.readEvents()).filter(event => event.type === 'turn/end').at(-1)?.data
}

describe('harness ACP engine', () => {
  it('mounts the Host tool endpoint on the session it creates', async () => {
    const { state, create } = await rig()
    const { agent } = await create('acp-mcp')
    await send(agent, 'hello')
    expect(JSON.parse(readFileSync(join(state, 'mcp.json'), 'utf8'))).toEqual([
      { type: 'http', name: 'dsh', url: expect.stringContaining('/mcp?token='), headers: [] },
    ])
  })

  it('replaces the context reading after compaction without billing it as a new request', async () => {
    const { ctx, create } = await rig()
    const { agent } = await create('acp-usage')
    await send(agent, 'usage')
    expect(ctx.harness.processStatus(agent.id)).toMatchObject({ contextUsed: 48000, contextWindow: 96000 })
    await send(agent, 'compacted')
    expect(ctx.harness.processStatus(agent.id)).toMatchObject({ contextUsed: 8000, contextWindow: 96000 })
    expect(assistants(agent).at(-1)?.usage).toBeUndefined()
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
    expect(textOf(assistants(agent)[0], 'reasoning')).toBe('▶ [read] Read README.md\n✓ [read] Read README.md\nthinking')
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

  it('fails the turn loudly when the agent cannot resume the recorded session', { timeout: TIMEOUT }, async () => {
    const { ctx, create } = await rig({ env: { MOCK_CAPABILITIES: 'none' } })
    const handle = await create('acp-lost')
    await send(handle.agent, 'first')
    await handle.dispose()
    const resumed = await ctx.agents.resume({
      resumeSessionId: brandString<SessionId>('acp-lost'),
      setup: async (agentCtx: Context) => { await ctx.agentPresets.mount(agentCtx, 'harness-mock') },
    })
    await send(resumed.agent, 'second')
    expect(await lastTurnEnd(resumed.agent)).toMatchObject({ reason: { kind: 'error', error: { code: 'HARNESS_ENGINE_SESSION_LOST' } } })
  })

  it('uses an advertised model variant when the agent encodes effort in its model id', { timeout: TIMEOUT }, async () => {
    const { create } = await rig({ env: { MOCK_VARIANTS: '1' }, engine: { configOptions: { model: 'model', effort: 'effort' } } })
    const { agent } = await create('acp-variant', 'high')
    await send(agent, 'hello')
    expect(textOf(assistants(agent)[0])).toBe('turn 1: hello model=m1-high effort=-')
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
    expect(textOf(assistants(agent)[0])).toBe(`turn 1: needs-permission model=m1 effort=- ${expected}`)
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
    expect(await lastTurnEnd(agent)).toMatchObject({ reason: { kind: 'error', error: { code: 'HARNESS_ENGINE_AUTH_REQUIRED' } } })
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
