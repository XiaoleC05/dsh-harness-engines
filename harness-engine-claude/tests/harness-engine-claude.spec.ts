import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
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
import { subagentChildId } from '../../harness/src/subagent-sessions.ts'
import { createUserMessage, type Message } from '@deepseek-ai/dsh-llm'
import type { HarnessEngineEvent, HarnessEngineOpenRequest } from 'dsh-harness'
import type { SessionId } from '@deepseek-ai/dsh-session'
import * as JsonlSessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import type { SubprocessHandle, SubprocessOutcome, SubprocessSpawnSpec } from '@deepseek-ai/dsh-subprocess'
import LocalSubprocessRuntime from '@deepseek-ai/dsh-subprocess-local'
import * as claude from '../src/index.ts'
import {
  claudeArgv, claudeIsolatedMcpConfig, openClaudeConversation, resolveClaudeConfigDir,
  type ClaudeCapabilities, type ClaudeConversationSpec,
} from '../src/conversation.ts'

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

function claudeCapabilities(nativeMcp: Record<string, boolean> = {}): ClaudeCapabilities {
  return { engine: 'claude-code', skills: [], nativeMcp, dshMcp: {} }
}

function conversationSpec(spawn: ClaudeConversationSpec['spawn'], options: Partial<ClaudeConversationSpec> = {}): ClaudeConversationSpec {
  return {
    displayName: 'Claude Code', command: 'claude', args: ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json'],
    startTimeoutMs: 2_000, cancelGraceMs: 10, disposeEofGraceMs: 100, disposeGraceMs: 100, spawn, warn: vi.fn(), ...options,
  }
}

function openRequest(options: Partial<HarnessEngineOpenRequest> & { capabilities?: ClaudeCapabilities } = {}): HarnessEngineOpenRequest {
  return {
    agent: {} as HarnessEngineOpenRequest['agent'], provider: 'mock', model: 'm1', cwd: process.cwd(), env: {},
    signal: new AbortController().signal, ...options,
  } as HarnessEngineOpenRequest
}

function fakeSpawn(
  onUser?: (message: Record<string, unknown>, send: (value: unknown) => void) => void,
): { spawn: ClaudeConversationSpec['spawn']; invocations: SubprocessSpawnSpec[]; messages: Record<string, unknown>[] } {
  const invocations: SubprocessSpawnSpec[] = []
  const messages: Record<string, unknown>[] = []
  const spawn: ClaudeConversationSpec['spawn'] = request => {
    invocations.push({ ...request, argv: [...request.argv] })
    const stdin = new PassThrough()
    const stdout = new PassThrough()
    const send = (value: unknown): void => { stdout.write(`${JSON.stringify(value)}\n`) }
    const exit = Promise.withResolvers<SubprocessOutcome>()
    const finish = (): void => exit.resolve({ exitCode: 0, signal: null })
    stdin.on('finish', finish)
    stdin.on('data', (chunk: Buffer | string) => {
      for (const line of chunk.toString().split('\n')) {
        if (!line.trim()) continue
        const message = JSON.parse(line) as { type?: string; request_id?: string }
        messages.push(message as Record<string, unknown>)
        if (message.type === 'control_request' && typeof message.request_id === 'string') {
          send({
            type: 'control_response',
            response: { subtype: 'success', request_id: message.request_id, response: {} },
          })
          continue
        }
        onUser?.(message as Record<string, unknown>, send)
      }
    })
    return {
      stdin, stdout, stderr: undefined, control: undefined, collected: {}, terminate: finish,
      done: exit.promise, waitForExit: async () => { finish(); return true },
    } as unknown as SubprocessHandle
  }
  return { spawn, invocations, messages }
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

interface ExternalToolCall {
  readonly name: string
  readonly args: Record<string, unknown>
}

interface ExternalToolResult {
  readonly isError: boolean
  readonly text: string
  readonly detail: Record<string, unknown> | undefined
}

/** Synthetic harness_external calls, their result messages, and the final structured detail. */
async function externalTools(agent: Agent): Promise<{ calls: ExternalToolCall[]; results: ExternalToolResult[] }> {
  const calls: ExternalToolCall[] = []
  const results: ExternalToolResult[] = []
  for (const event of await agent.session.readEvents()) {
    if (event.type === 'tool/call') {
      const data = event.data as unknown as { name: string; arguments: string }
      calls.push({ name: data.name, args: JSON.parse(data.arguments) as Record<string, unknown> })
    } else if (event.type === 'tool/result') {
      const data = event.data as unknown as {
        message: { isError?: boolean; content?: Array<{ type?: string; text?: string }> }
        meta?: { harnessExternal?: { detail?: Record<string, unknown> } }
      }
      results.push({
        isError: data.message.isError === true,
        text: (data.message.content ?? []).filter(block => block.type === 'text' && typeof block.text === 'string').map(block => block.text ?? '').join(''),
        detail: data.meta?.harnessExternal?.detail,
      })
    }
  }
  return { calls, results }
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

  it('pairs agent tools with Claude task updates and exports only safe enriched metadata', async () => {
    const { ctx, create } = await rig()
    const { agent } = await create('claude-subagents')
    const status = () => ctx.harness.processStatus(agent.id)
    const secrets = ['private']
    const assertNoPrivateText = async (): Promise<void> => {
      const serialized = JSON.stringify({ subagents: status()?.subagents, events: await agent.session.readEvents() })
      for (const secret of secrets) expect(serialized).not.toContain(secret)
    }
    await send(agent, 'agents')
    expect(status()?.children).toBe(0)
    // sessionId is the host's deterministic read-only child id for each engine subagent.
    expect(status()?.subagents).toEqual([
      { id: 'bg-review', name: 'review', status: 'running', role: 'general-purpose', startedAt: expect.any(Number), background: true,
        sessionId: subagentChildId(agent.id, 'claude-code', 'bg-review') },
      { id: 'call-2', name: 'Explore', status: 'completed', role: 'Explore', startedAt: expect.any(Number), finishedAt: expect.any(Number), durationMs: expect.any(Number),
        sessionId: subagentChildId(agent.id, 'claude-code', 'call-2') },
      { id: 'call-3', status: 'failed', startedAt: expect.any(Number), finishedAt: expect.any(Number), durationMs: expect.any(Number),
        sessionId: subagentChildId(agent.id, 'claude-code', 'call-3') },
    ])
    const { calls, results } = await externalTools(agent)
    // Subagent tool events keep routing metadata only; prompts, descriptions, summaries, and results never leave.
    expect(calls.map(call => call.args.input)).toEqual([
      { name: 'review', run_in_background: true },
      { subagent_type: 'Explore' },
      {},
    ])
    expect(calls.map(call => call.args.kind)).toEqual(['tool', 'tool', 'tool'])
    expect(results.map(result => result.detail)).toMatchObject([
      { name: 'Agent', input: { name: 'review', run_in_background: true }, rawOutput: { status: 'async_launched', agentId: 'bg-review' } },
      { name: 'Task', input: { subagent_type: 'Explore' } },
      { name: 'Agent', input: {}, error: '子代理执行失败' },
    ])
    await assertNoPrivateText()
    await send(agent, 'pause')
    expect(status()?.subagents).toContainEqual({ id: 'bg-review', name: 'review', status: 'waiting', role: 'general-purpose', startedAt: expect.any(Number), background: true,
      sessionId: subagentChildId(agent.id, 'claude-code', 'bg-review') })
    await send(agent, 'finish-agent')
    expect(status()?.subagents).toHaveLength(3)
    expect(status()?.subagents).toContainEqual({
      id: 'bg-review', name: 'review', status: 'completed', role: 'general-purpose',
      startedAt: expect.any(Number), finishedAt: expect.any(Number), durationMs: expect.any(Number), background: true,
      sessionId: subagentChildId(agent.id, 'claude-code', 'bg-review'),
    })
    expect(status()?.subagents?.find(entry => entry.id === 'bg-review')).not.toHaveProperty('lastActivity')
    await assertNoPrivateText()
  })

  it('fills subagent role, model, timing, tokens, parent, activity, and background from real lifecycle fields', async () => {
    const { ctx, create } = await rig()
    const { agent } = await create('claude-subagents-rich')
    const status = () => ctx.harness.processStatus(agent.id)
    const secrets = ['secret-prompt', 'secret-desc', 'secret-summary', 'secret-result']
    const assertNoPrivateText = async (): Promise<void> => {
      const serialized = JSON.stringify({ subagents: status()?.subagents, events: await agent.session.readEvents() })
      for (const secret of secrets) expect(serialized).not.toContain(secret)
    }
    await send(agent, 'agents-rich')
    expect(status()?.subagents).toEqual([{
      id: 'task-r', name: 'worker', status: 'running', role: 'researcher', model: 'claude-haiku-x',
      startedAt: expect.any(Number), tokens: 1234, parentId: 'parent-9', lastActivity: 'Grep', background: true,
      sessionId: subagentChildId(agent.id, 'claude-code', 'task-r'),
    }])
    const { calls, results } = await externalTools(agent)
    expect(calls[0]?.args).toMatchObject({
      action: 'Agent', engine: 'claude-code', kind: 'tool', tool: 'Agent',
      input: { name: 'worker', subagent_type: 'researcher', model: 'sonnet', run_in_background: true },
    })
    expect(results[0]?.detail).toEqual({
      name: 'Agent',
      input: { name: 'worker', subagent_type: 'researcher', model: 'sonnet', run_in_background: true },
      rawOutput: { status: 'async_launched', agentId: 'task-r' },
    })
    await assertNoPrivateText()
    await send(agent, 'finish-agent-rich')
    expect(status()?.subagents).toEqual([{
      id: 'task-r', name: 'worker', status: 'completed', role: 'researcher', model: 'claude-haiku-x',
      startedAt: expect.any(Number), finishedAt: expect.any(Number), durationMs: 3400,
      tokens: 2345, parentId: 'parent-9', background: true,
      sessionId: subagentChildId(agent.id, 'claude-code', 'task-r'),
    }])
    expect(status()?.subagents?.[0]).not.toHaveProperty('lastActivity')
    await assertNoPrivateText()
  })

  it('keeps concurrent subagent sidechain output out of the parent body and pairs metadata with the right child', async () => {
    const { ctx, create } = await rig()
    const { agent } = await create('claude-sidechain')
    const status = () => ctx.harness.processStatus(agent.id)
    const secrets = [
      'alpha-secret-prompt', 'beta-secret-desc', 'alpha-sidechain-thinking', 'alpha-sidechain-text',
      'alpha-stream-leak', 'beta-sidechain-text', 'inner-secret-result', 'inner-stdout-secret', 'echo inner-secret',
    ]
    const assertNoPrivateText = async (): Promise<void> => {
      const serialized = JSON.stringify({ subagents: status()?.subagents, events: await agent.session.readEvents() })
      for (const secret of secrets) expect(serialized).not.toContain(secret)
    }
    await send(agent, 'subagent-stream')
    // The parent body carries only the parent's own words, streamed around the interleaved sidechain.
    expect(texts(agent).filter(text => text.length > 0)).toEqual(['计划', '完成'])
    const blocks = agent.session.deriveMessages()
      .filter((message): message is Extract<Message, { role: 'assistant' }> => message.role === 'assistant')
      .flatMap(message => message.content.flatMap(block => block.type === 'text' || block.type === 'reasoning' ? [block.text] : []))
    for (const secret of secrets) expect(blocks.join('\n')).not.toContain(secret)
    expect(status()).toMatchObject({ children: 0, contextUsed: 10 })
    expect(status()?.subagents).toHaveLength(2)
    expect(status()?.subagents).toContainEqual({
      id: 'task-alpha', name: 'alpha', role: 'researcher', model: 'claude-haiku-9',
      status: 'completed', startedAt: expect.any(Number), finishedAt: expect.any(Number),
      durationMs: 800, tokens: 321,
      sessionId: subagentChildId(agent.id, 'claude-code', 'task-alpha'),
    })
    expect(status()?.subagents).toContainEqual({
      id: 'sb-2', name: 'explorer', role: 'explorer', model: 'claude-opus-4-9',
      status: 'completed', startedAt: expect.any(Number), finishedAt: expect.any(Number), durationMs: expect.any(Number),
      sessionId: subagentChildId(agent.id, 'claude-code', 'sb-2'),
    })
    const { calls, results } = await externalTools(agent)
    expect(calls.map(call => call.args.input)).toEqual([
      { name: 'alpha', subagent_type: 'researcher' },
      { subagent_type: 'explorer' },
    ])
    expect(results.map(result => result.detail)).toMatchObject([
      { name: 'Agent', input: { name: 'alpha', subagent_type: 'researcher' },
        rawOutput: { status: 'completed', agentId: 'task-alpha', totalTokens: 321, totalDurationMs: 800, totalToolUseCount: 4 } },
      { name: 'Agent', input: { subagent_type: 'explorer' } },
    ])
    await assertNoPrivateText()
  })

  it('writes each subagent transcript into its own read-only child session, isolated from the parent and each other', async () => {
    const { ctx, create } = await rig()
    const { agent } = await create('claude-child-logs')
    await send(agent, 'subagent-stream')
    const childOf = (subagentId: string): string => subagentChildId(agent.id, 'claude-code', subagentId)
    const alphaSession = () => ctx.sessions.get(brandString<SessionId>(childOf('task-alpha')))
    const betaSession = () => ctx.sessions.get(brandString<SessionId>(childOf('sb-2')))
    // The bridge creates the read-only children asynchronously from the transcript events.
    for (let attempt = 0; attempt < 200; attempt++) {
      const alpha = await alphaSession()?.readEvents()
      const beta = await betaSession()?.readEvents()
      if (alpha?.some(event => event.type === 'turn/end') === true && beta?.some(event => event.type === 'turn/end') === true) break
      await new Promise(resolve => setTimeout(resolve, 10))
    }
    expect(alphaSession()).toBeDefined()
    expect(betaSession()).toBeDefined()
    const alphaEvents = await alphaSession()!.readEvents()
    const betaEvents = await betaSession()!.readEvents()
    // Alpha: prompt, then its sidechain reasoning and words, its final report, and a completed turn.
    expect(alphaEvents.map(event => event.type)).toEqual([
      'subagent/descriptor', 'turn/start', 'user/message', 'step/start', 'assistant/message', 'step/end', 'turn/end',
    ])
    expect(alphaEvents[0]?.data).toMatchObject({ version: 3, mode: 'one-shot', provider: 'harness-engine:claude-code' })
    const alphaUser = (alphaEvents.find(event => event.type === 'user/message')?.data as { content?: Array<{ text?: string }> })
    expect(alphaUser?.content?.[0]?.text).toBe('alpha-secret-prompt')
    const alphaAssistant = (alphaEvents.find(event => event.type === 'assistant/message')?.data as {
      message?: { content?: Array<{ type?: string; text?: string }> }
    })
    // Alpha forwarded its own final text; the launching result's report is only a fallback and must
    // not be appended beside it (that would read as "alpha-sidechain-textalpha done").
    expect(alphaAssistant?.message?.content).toEqual([
      { type: 'reasoning', text: 'alpha-sidechain-thinking' },
      { type: 'text', text: 'alpha-sidechain-text' },
    ])
    expect(alphaEvents.at(-1)?.data).toMatchObject({ reason: { kind: 'completed' } })
    // Beta: its own prompt, a real tool card with output, then its reply in the same native step.
    expect(betaEvents.map(event => event.type)).toEqual([
      'subagent/descriptor', 'turn/start', 'user/message', 'step/start', 'assistant/message', 'tool/call', 'tool/result',
      'assistant/message', 'step/end', 'turn/end',
    ])
    const betaUser = (betaEvents.find(event => event.type === 'user/message')?.data as { content?: Array<{ text?: string }> })
    expect(betaUser?.content?.[0]?.text).toBe('beta-secret-desc')
    const betaCall = betaEvents.find(event => event.type === 'tool/call')?.data as { arguments?: string }
    expect(betaCall?.arguments).toContain('echo inner-secret')
    const betaResult = betaEvents.find(event => event.type === 'tool/result')?.data as {
      message?: { isError?: boolean; content?: Array<{ text?: string }> }
      meta?: { harnessExternal?: { detail?: { output?: string; rawOutput?: Record<string, unknown> } } }
    }
    expect(betaResult?.message).toMatchObject({ isError: false, content: [{ type: 'text', text: 'inner-secret-result' }] })
    expect(betaResult?.meta?.harnessExternal?.detail).toMatchObject({ output: 'inner-secret-result', rawOutput: { stdout: 'inner-stdout-secret' } })
    const betaReply = betaEvents.filter(event => event.type === 'assistant/message').map(event => event.data as { message?: { content?: Array<{ text?: string }> } })
    expect(betaReply.at(-1)?.message?.content).toEqual([{ type: 'text', text: 'beta done' }])
    // Neither child sees the other's transcript, and the parent log holds only the catalog row.
    const alphaJson = JSON.stringify(alphaEvents.map(event => event.data))
    const betaJson = JSON.stringify(betaEvents.map(event => event.data))
    for (const secret of ['alpha-secret-prompt', 'alpha-sidechain-text', 'alpha done']) expect(betaJson).not.toContain(secret)
    for (const secret of ['beta-secret-desc', 'echo inner-secret', 'inner-secret-result', 'beta done']) expect(alphaJson).not.toContain(secret)
    const catalog = (await agent.session.readEvents()).filter(event => event.type === 'subagent/catalog')
    expect(catalog.map(event => (event.data as Record<string, unknown>).childId)).toEqual([childOf('task-alpha'), childOf('sb-2')])
    expect(JSON.stringify(catalog.map(event => event.data))).not.toContain('alpha-secret-prompt')
  })

  it('keeps a waiting subagent running until Claude reports its real end', async () => {
    const { ctx, create } = await rig()
    const { agent } = await create('claude-agent-waiting')
    const status = () => ctx.harness.processStatus(agent.id)
    await send(agent, 'agent-waiting')
    // waiting_on_agents reports a finished turn, not a finished child: no finishedAt, no duration.
    expect(status()?.subagents).toEqual([{
      id: 'task-w', name: 'lead', role: 'lead', status: 'running',
      startedAt: expect.any(Number), background: true,
      sessionId: subagentChildId(agent.id, 'claude-code', 'task-w'),
    }])
    const serialized = JSON.stringify({ subagents: status()?.subagents, events: await agent.session.readEvents() })
    expect(serialized).not.toContain('waiting-secret-summary')
    await send(agent, 'agent-waiting-end')
    expect(status()?.subagents).toEqual([{
      id: 'task-w', name: 'lead', role: 'lead', status: 'completed', startedAt: expect.any(Number),
      finishedAt: expect.any(Number), durationMs: 900, tokens: 64, background: true,
      sessionId: subagentChildId(agent.id, 'claude-code', 'task-w'),
    }])
  })

  it('re-keys a resumed subagent to its stable task id and settles it exactly once', { timeout: TIMEOUT }, async () => {
    const { ctx, create } = await rig()
    const { agent } = await create('claude-agent-resume')
    const status = () => ctx.harness.processStatus(agent.id)
    await send(agent, 'agent-resume')
    expect(status()?.subagents).toEqual([{
      id: 'sr-1', name: 'worker', role: 'worker', status: 'completed',
      startedAt: expect.any(Number), finishedAt: expect.any(Number), durationMs: expect.any(Number),
      sessionId: subagentChildId(agent.id, 'claude-code', 'sr-1'),
    }])
    await send(agent, 'agent-resume-again')
    const entries = status()?.subagents ?? []
    // The launching call id is gone; the engine task id is the one stable identity.
    expect(entries.filter(entry => entry.id === 'task-res')).toHaveLength(1)
    expect(entries.find(entry => entry.id === 'sr-2')).toBeUndefined()
    expect(entries).toContainEqual({
      id: 'task-res', name: 'worker', role: 'worker', status: 'completed', startedAt: expect.any(Number),
      finishedAt: expect.any(Number), durationMs: 1234, tokens: 99,
      sessionId: subagentChildId(agent.id, 'claude-code', 'task-res'),
    })
    expect(entries).toContainEqual({
      id: 'sr-1', name: 'worker', role: 'worker', status: 'completed',
      startedAt: expect.any(Number), finishedAt: expect.any(Number), durationMs: expect.any(Number),
      sessionId: subagentChildId(agent.id, 'claude-code', 'sr-1'),
    })
    // The launching result that follows the no-report notification still delivers its final answer.
    const resumedChild = () => ctx.sessions.get(brandString<SessionId>(subagentChildId(agent.id, 'claude-code', 'task-res')))
    await vi.waitFor(async () => {
      const events = await resumedChild()?.readEvents().catch(() => [])
      expect(events?.some(event => event.type === 'turn/end')).toBe(true)
    }, { timeout: 10_000 })
    const resumedEvents = await resumedChild()!.readEvents()
    expect(resumedEvents.map(event => event.type)).toEqual([
      'subagent/descriptor', 'turn/start', 'step/start', 'assistant/message', 'step/end', 'turn/end',
    ])
    const resumedAssistant = resumedEvents.find(event => event.type === 'assistant/message')?.data as { message?: { content?: Array<{ type?: string; text?: string }> } }
    expect(resumedAssistant.message?.content).toEqual([{ type: 'text', text: 'round two done' }])
    expect((resumedEvents.at(-1)?.data as { reason?: { kind?: string } }).reason?.kind).toBe('completed')
  })

  it('runs a resumed task id as independent flights: fresh prompt, answer, and second child turn', { timeout: TIMEOUT }, async () => {
    const { ctx, create } = await rig()
    const { agent } = await create('claude-agent-flights')
    const status = () => ctx.harness.processStatus(agent.id)
    const childOf = (subagentId: string): string => subagentChildId(agent.id, 'claude-code', subagentId)
    const child = () => ctx.sessions.get(brandString<SessionId>(childOf('task-flight')))
    const readChild = async () => await child()!.readEvents()
    const textOfUser = (event: { data?: unknown }): string => {
      const content = (event.data as { content?: Array<{ text?: string }> } | undefined)?.content ?? []
      return content.map(block => block.text ?? '').join('')
    }
    await send(agent, 'agent-flight-first')
    // A completed notification without a report must not finish the flight before the launching result arrives.
    expect(status()?.subagents).toContainEqual({
      id: 'task-flight', name: 'worker', role: 'worker', status: 'completed',
      startedAt: expect.any(Number), finishedAt: expect.any(Number), durationMs: 111, tokens: 11,
      sessionId: childOf('task-flight'),
    })
    await vi.waitFor(async () => {
      const events = await readChild().catch(() => [])
      expect(events.some(event => event.type === 'turn/end')).toBe(true)
    }, { timeout: 10_000 })
    const first = await readChild()
    expect(first.map(event => event.type)).toEqual([
      'subagent/descriptor', 'turn/start', 'user/message', 'step/start', 'assistant/message', 'step/end', 'turn/end',
    ])
    expect(textOfUser(first.find(event => event.type === 'user/message')!)).toBe('first prompt')
    const firstAssistant = first.find(event => event.type === 'assistant/message')?.data as { message?: { content?: Array<{ type?: string; text?: string }> } }
    expect(firstAssistant.message?.content).toEqual([{ type: 'text', text: 'first answer' }])
    expect((first.at(-1)?.data as { reason?: { kind?: string } }).reason?.kind).toBe('completed')

    await send(agent, 'agent-flight-again')
    // Same stable task id and child session; the second flight's state is its own.
    expect(status()?.subagents?.filter(entry => entry.id === 'task-flight')).toHaveLength(1)
    expect(status()?.subagents).toContainEqual({
      id: 'task-flight', name: 'worker', role: 'worker', status: 'completed',
      startedAt: expect.any(Number), finishedAt: expect.any(Number), durationMs: 222, tokens: 22,
      sessionId: childOf('task-flight'),
    })
    await vi.waitFor(async () => {
      const events = await readChild().catch(() => [])
      expect(events.filter(event => event.type === 'turn/end')).toHaveLength(2)
    }, { timeout: 10_000 })
    const both = await readChild()
    // Late events of the first flight (old launch call id) never reach the second flight's transcript.
    expect(JSON.stringify(both)).not.toContain('STALE')
    expect(both.map(event => event.type)).toEqual([
      'subagent/descriptor',
      'turn/start', 'user/message', 'step/start', 'assistant/message', 'step/end', 'turn/end',
      'turn/start', 'user/message', 'step/start', 'assistant/message', 'step/end', 'turn/end',
    ])
    expect(both.filter(event => event.type === 'user/message').map(textOfUser)).toEqual(['first prompt', 'second prompt'])
    const assistantTexts = both.filter(event => event.type === 'assistant/message').map(event =>
      ((event.data as { message?: { content?: Array<{ type?: string; text?: string }> } }).message?.content ?? [])
        .filter(block => block.type === 'text').map(block => block.text).join(''))
    expect(assistantTexts).toEqual(['first answer', 'second answer'])
    expect(both.filter(event => event.type === 'turn/end').map(event => (event.data as { reason?: { kind?: string } }).reason?.kind))
      .toEqual(['completed', 'completed'])
    expect((both.find(event => event.type === 'turn/start')?.data as { turn?: number }).turn).toBe(1)
    expect((both.filter(event => event.type === 'turn/start').at(-1)?.data as { turn?: number }).turn).toBe(2)
  })

  it('settles a no-report completed notification at parent turn end when no launching result follows', { timeout: TIMEOUT }, async () => {
    const { ctx, create } = await rig()
    const { agent } = await create('claude-agent-notify-only')
    const childId = subagentChildId(agent.id, 'claude-code', 'task-notify')
    await send(agent, 'agent-notify-only')
    expect(ctx.harness.processStatus(agent.id)?.subagents).toContainEqual({
      id: 'task-notify', name: 'notify-worker', role: 'worker', status: 'completed',
      startedAt: expect.any(Number), finishedAt: expect.any(Number), durationMs: expect.any(Number), tokens: 7, sessionId: childId,
    })
    const childSession = () => ctx.sessions.get(brandString<SessionId>(childId))
    await vi.waitFor(async () => {
      const events = await childSession()?.readEvents().catch(() => [])
      expect(events?.some(event => event.type === 'turn/end')).toBe(true)
    }, { timeout: 10_000 })
    const events = await childSession()!.readEvents()
    expect(events.map(event => event.type)).toEqual(['subagent/descriptor', 'turn/start', 'user/message', 'turn/end'])
    expect((events.at(-1)?.data as { reason?: { kind?: string } }).reason?.kind).toBe('completed')
  })

  it('forwards a subagent final answer once when its sidechain text and launching report repeat it', { timeout: TIMEOUT }, async () => {
    const { ctx, create } = await rig()
    const { agent } = await create('claude-agent-forwarded-final')
    const childId = subagentChildId(agent.id, 'claude-code', 'task-ff')
    const child = () => ctx.sessions.get(brandString<SessionId>(childId))
    await send(agent, 'agent-forwarded-final')
    await vi.waitFor(async () => {
      const events = await child()?.readEvents().catch(() => [])
      expect(events?.some(event => event.type === 'turn/end')).toBe(true)
    }, { timeout: 10_000 })
    const events = await child()!.readEvents()
    const content = events.filter(event => event.type === 'assistant/message').map(event =>
      ((event.data as { message?: { content?: Array<{ type?: string; text?: string }> } }).message?.content ?? []))
    expect(content).toEqual([[{ type: 'text', text: 'FINAL' }]])
    expect(events.filter(event => event.type === 'user/message')).toHaveLength(1)
    expect(events.filter(event => event.type === 'turn/end')).toHaveLength(1)
    expect((events.at(-1)?.data as { reason?: { kind?: string } }).reason?.kind).toBe('completed')
  })

  it('separates consecutive tool-only Claude requests into native steps and keeps the final answer in its own step', { timeout: TIMEOUT }, async () => {
    const { create } = await rig()
    const { agent } = await create('claude-two-tool-rounds')
    await send(agent, 'two-tool-rounds')
    // Tool-only steps settle with their tool cards and no prose; the answer lives in the third step.
    expect(texts(agent).filter(text => text.length > 0)).toEqual(['final answer'])
    const events = await agent.session.readEvents()
    const steps = events.filter(event => event.type === 'step/start').map(event => (event.data as { step: number }).step)
    expect(steps).toEqual([1, 2, 3])
    const calls = events.filter(event => event.type === 'tool/call').map(event => event.data as { step?: number; callId?: string; arguments?: string })
    const results = events.filter(event => event.type === 'tool/result').map((event) => {
      const data = event.data as { step?: number; message?: { toolCallId?: string } }
      return { step: data.step, toolCallId: data.message?.toolCallId }
    })
    expect(calls).toHaveLength(2)
    expect(results).toHaveLength(2)
    // Each tool-only request has its own native step, and the two cards keep request order.
    expect(calls.map(call => call.step)).toEqual([1, 2])
    expect(calls[0]?.arguments).toContain('src/a.ts')
    expect(calls[1]?.arguments).toContain('src/b.ts')
    expect(results.map(result => result.step)).toEqual([1, 2])
    expect(results[0]?.toolCallId).toBe(calls[0]?.callId)
    expect(results[1]?.toolCallId).toBe(calls[1]?.callId)
    const answers = events.filter(event => event.type === 'assistant/message').map(event => ({
      step: (event.data as { step?: number }).step,
      text: ((event.data as { message?: { content?: Array<{ type?: string; text?: string }> } }).message?.content ?? [])
        .filter(block => block.type === 'text').map(block => block.text).join(''),
    })).filter(entry => entry.text.length > 0)
    expect(answers).toEqual([{ step: 3, text: 'final answer' }])
    expect(await lastTurnEnd(agent)).toMatchObject({ reason: { kind: 'completed' } })
  })

  it('keeps a background subagent across turns but ends its open child turn when the session is disposed', { timeout: TIMEOUT }, async () => {
    const { ctx, create } = await rig()
    const handle = await create('claude-agent-close')
    const { agent } = handle
    const status = () => ctx.harness.processStatus(agent.id)
    const childId = subagentChildId(agent.id, 'claude-code', 'task-bg')
    const child = () => ctx.sessions.get(brandString<SessionId>(childId))
    await send(agent, 'agent-background-open')
    expect(status()?.subagents).toContainEqual({
      id: 'task-bg', name: 'bg-worker', role: 'worker', model: 'm1', status: 'running',
      startedAt: expect.any(Number), background: true, sessionId: childId,
    })
    await vi.waitFor(async () => {
      const events = await child()?.readEvents().catch(() => [])
      expect(events?.some(event => event.type === 'step/start')).toBe(true)
    }, { timeout: 10_000 })
    // The child's forwarded text is buffered in its open step until the step closes.
    const beforeClose = await child()!.readEvents()
    expect(beforeClose.map(event => event.type)).toEqual([
      'subagent/descriptor', 'turn/start', 'user/message', 'step/start',
    ])
    // The next parent turn neither stops nor re-ends the background child.
    await send(agent, 'next')
    expect(texts(agent).at(-1)).toBe('fresh:next')
    expect(status()?.subagents?.[0]).toMatchObject({ id: 'task-bg', status: 'running' })
    expect((await child()!.readEvents()).filter(event => event.type === 'turn/end')).toHaveLength(0)
    await handle.dispose()
    await vi.waitFor(async () => {
      const events = await child()?.readEvents().catch(() => [])
      expect(events?.filter(event => event.type === 'turn/end')).toHaveLength(1)
    }, { timeout: 10_000 })
    const events = await child()!.readEvents()
    expect(events.map(event => event.type)).toEqual([
      'subagent/descriptor', 'turn/start', 'user/message', 'step/start', 'assistant/message', 'step/end', 'turn/end',
    ])
    const flushed = events.find(event => event.type === 'assistant/message')?.data as { message?: { content?: Array<{ type?: string; text?: string }> } }
    expect(flushed.message?.content).toEqual([{ type: 'text', text: 'working on it' }])
    expect(events.filter(event => event.type === 'user/message')).toHaveLength(1)
    expect((events.at(-1)?.data as { reason?: { kind?: string } }).reason?.kind).toBe('aborted')
  })

  it('emits a closed step for a streamed tool_use request and not for the final answer request', async () => {
    const scripted = fakeSpawn((message, send) => {
      const content = (message.message as { content?: Array<{ text?: string }> } | undefined)?.content ?? []
      if (content.map(block => block.text ?? '').join(' ') !== 'closed-boundary') return
      send({ type: 'stream_event', event: { type: 'message_start', message: { id: 'm-tool', model: 'm1', usage: { input_tokens: 10, output_tokens: 1 } } } })
      send({ type: 'stream_event', event: { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'closed-1', name: 'Read', input: {} } } })
      send({ type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '{"file_path":"a.ts"}' } } })
      send({ type: 'stream_event', event: { type: 'content_block_stop', index: 0 } })
      send({ type: 'stream_event', event: { type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 4 } } })
      send({ type: 'stream_event', event: { type: 'message_stop' } })
      send({ type: 'assistant', message: { id: 'm-tool', model: 'm1', content: [
        { type: 'tool_use', id: 'closed-1', name: 'Read', input: { file_path: 'a.ts' } },
      ], usage: { input_tokens: 10, output_tokens: 4 } } })
      send({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'closed-1', content: 'body' }] } })
      send({ type: 'stream_event', event: { type: 'message_start', message: { id: 'm-answer', model: 'm1', usage: { input_tokens: 20, output_tokens: 1 } } } })
      send({ type: 'stream_event', event: { type: 'content_block_start', index: 0, content_block: { type: 'text' } } })
      send({ type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'final' } } })
      send({ type: 'stream_event', event: { type: 'content_block_stop', index: 0 } })
      send({ type: 'stream_event', event: { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 2 } } })
      send({ type: 'stream_event', event: { type: 'message_stop' } })
      send({ type: 'assistant', message: { id: 'm-answer', model: 'm1', content: [{ type: 'text', text: 'final' }], usage: { input_tokens: 20, output_tokens: 2 } } })
      send({ type: 'result', subtype: 'success', session_id: 'session-closed', is_error: false, result: 'final', usage: { input_tokens: 30, output_tokens: 6 } })
    })
    const conversation = await openClaudeConversation(conversationSpec(scripted.spawn), openRequest())
    const events: HarnessEngineEvent[] = []
    const outcome = await conversation.turn({
      content: ['closed-boundary'], text: ['closed-boundary'], images: [], signal: new AbortController().signal,
      emit: event => { events.push(event) }, delivered: () => {}, decide: async () => 'allow',
    })
    expect(outcome).toEqual({ kind: 'completed' })
    const steps = events.filter((event): event is Extract<HarnessEngineEvent, { kind: 'step' }> => event.kind === 'step')
    expect(steps.filter(event => event.closed === true)).toHaveLength(1)
    expect(steps.at(-1)?.closed).not.toBe(true)
    const closedIndex = events.findIndex(event => event.kind === 'step' && event.closed === true)
    const toolStart = events.findIndex(event => event.kind === 'tool' && event.status === 'in_progress')
    const toolEnd = events.findIndex(event => event.kind === 'tool' && event.status === 'completed')
    expect(toolStart).toBeGreaterThan(-1)
    expect(toolStart).toBeLessThan(closedIndex)
    expect(closedIndex).toBeLessThan(toolEnd)
    expect(events.filter(event => event.kind === 'text').map(event => [event.text, event.phase])).toEqual([['final', 'answer']])
    await conversation.close()
  })

  it('emits assistant text blocks that surround a tool_use in order', async () => {
    const { create } = await rig()
    const { agent } = await create('claude-text-around')
    await send(agent, 'text-around-tool')
    // Empty strings are the tool_use block's own message; the surrounding text keeps its order.
    // The host merges consecutive text of one round into one message.
    expect(texts(agent).filter(text => text.length > 0)).toEqual(['先看 ', ' 再看around-done'])
    const { calls, results } = await externalTools(agent)
    expect(calls[0]?.args).toMatchObject({ action: 'Read', kind: 'read', tool: 'Read', input: { file_path: 'src/a.ts' } })
    expect(results[0]).toMatchObject({ isError: false, text: 'body' })
  })

  it('passes Edit tool_use input and structuredPatch diffs through the external tool card', async () => {
    const { create } = await rig()
    const { agent } = await create('claude-tools-edit')
    await send(agent, 'tools-edit')
    const { calls, results } = await externalTools(agent)
    expect(calls).toHaveLength(2)
    expect(calls[0]).toMatchObject({
      name: 'harness_external',
      args: {
        action: 'Edit', engine: 'claude-code', kind: 'edit', tool: 'Edit',
        input: { file_path: 'src/a.ts', old_string: 'const a = 1', new_string: 'const a = 2', replace_all: false },
      },
    })
    expect(results[0]).toMatchObject({ isError: false, text: 'The file src/a.ts has been updated.' })
    expect(results[0]?.detail).toMatchObject({
      name: 'Edit',
      input: { file_path: 'src/a.ts', old_string: 'const a = 1', new_string: 'const a = 2', replace_all: false },
      output: 'The file src/a.ts has been updated.',
      diffs: [{ path: 'src/a.ts', oldText: 'const a = 1\n', newText: 'const a = 2\n' }],
      locations: [{ path: 'src/a.ts' }],
      rawOutput: { filePath: 'src/a.ts', userModified: false, replaceAll: false },
    })
    expect(results[0]?.detail?.exitCode).toBeUndefined()
    // Without a structuredPatch the input's old_string/new_string still form the diff.
    expect(results[1]?.detail).toMatchObject({
      name: 'Edit',
      input: { file_path: 'src/b.ts', old_string: 'foo', new_string: 'bar', replace_all: true },
      diffs: [{ path: 'src/b.ts', oldText: 'foo', newText: 'bar' }],
    })
  })

  it('shows a new Write as a diff from null to the written content', async () => {
    const { create } = await rig()
    const { agent } = await create('claude-tools-write')
    await send(agent, 'tools-write')
    const { calls, results } = await externalTools(agent)
    expect(calls[0]?.args).toMatchObject({
      action: 'Write', kind: 'edit', tool: 'Write',
      input: { file_path: 'src/new.ts', content: 'export const n = 1\n' },
    })
    expect(results[0]).toMatchObject({ isError: false, text: 'File created successfully at: src/new.ts' })
    expect(results[0]?.detail).toMatchObject({
      name: 'Write',
      input: { file_path: 'src/new.ts', content: 'export const n = 1\n' },
      output: 'File created successfully at: src/new.ts',
      diffs: [{ path: 'src/new.ts', oldText: null, newText: 'export const n = 1\n' }],
      locations: [{ path: 'src/new.ts' }],
      rawOutput: { type: 'create', filePath: 'src/new.ts' },
    })
  })

  it('captures Bash output, description, structured streams, real exit codes, and is_error failures', async () => {
    const { create } = await rig()
    const { agent } = await create('claude-tools-bash')
    await send(agent, 'tools-bash')
    const { calls, results } = await externalTools(agent)
    expect(calls[0]?.args).toMatchObject({
      action: 'Bash', kind: 'execute', tool: 'Bash', description: 'List files',
      input: { command: 'ls -la', description: 'List files' },
    })
    expect(results[0]).toMatchObject({ isError: false, text: 'a.txt\nb.txt\n' })
    expect(results[0]?.detail).toMatchObject({
      name: 'Bash',
      input: { command: 'ls -la', description: 'List files' },
      description: 'List files',
      output: 'a.txt\nb.txt\n',
      exitCode: 0,
      rawOutput: { stdout: 'a.txt\nb.txt\n', stderr: 'warning: something\n', interrupted: false, exitCode: 0 },
    })
    expect(results[0]?.detail?.diffs).toBeUndefined()
    expect(results[0]?.detail?.locations).toBeUndefined()
    // is_error maps to failed; no numeric exitCode is invented from the error text.
    expect(results[1]).toMatchObject({ isError: true })
    expect(results[1]?.text).toContain('Exit code 1')
    expect(results[1]?.detail).toMatchObject({
      name: 'Bash',
      input: { command: 'npm run missing', description: 'Run missing script' },
      rawOutput: { stdout: '', stderr: 'boom\n', interrupted: false },
      error: expect.stringContaining('Exit code 1'),
    })
    expect(results[1]?.detail?.exitCode).toBeUndefined()
  })

  it('captures Read locations and MCP inputs with readable text and image placeholders', async () => {
    const { ctx, create } = await rig()
    const { agent } = await create('claude-tools-read-mcp')
    await send(agent, 'tools-read-mcp')
    const { calls, results } = await externalTools(agent)
    expect(calls[0]?.args).toMatchObject({
      action: 'Read', kind: 'read', tool: 'Read',
      input: { file_path: 'src/a.ts', offset: 1, limit: 20 },
    })
    expect(results[0]).toMatchObject({ isError: false, text: '     1\tconst a = 2' })
    expect(results[0]?.detail).toMatchObject({
      name: 'Read',
      input: { file_path: 'src/a.ts', offset: 1, limit: 20 },
      output: '     1\tconst a = 2',
      locations: [{ path: 'src/a.ts', line: 1 }],
      rawOutput: { type: 'text', file: { filePath: 'src/a.ts', numLines: 1, startLine: 1, totalLines: 20 } },
    })
    expect(calls[1]?.args).toMatchObject({
      action: 'mcp__github__search_issues', kind: 'mcp', tool: 'mcp__github__search_issues',
      input: { query: 'bug', per_page: 5 },
    })
    expect(results[1]?.detail).toMatchObject({
      name: 'mcp__github__search_issues',
      input: { query: 'bug', per_page: 5 },
      output: 'issue #1\n[图片: image/png]',
    })
    // Inline image bytes stay out of the structured snapshot and never replace readable output.
    expect(JSON.stringify(results[1]?.detail)).not.toContain('QUFBQUFB')
    const mcpRaw = results[1]?.detail?.rawOutput as { content?: Array<{ type?: string; source?: { media_type?: string; data?: string } }> } | undefined
    expect(mcpRaw?.content?.[0]).toEqual({ type: 'text', text: 'issue #1' })
    expect(mcpRaw?.content?.[1]?.source?.media_type).toBe('image/png')
    expect(mcpRaw?.content?.[1]?.source?.data).toBeUndefined()
    const tools = ctx.harness.processStatus(agent.id)?.tools ?? []
    expect(tools).toHaveLength(2)
    expect(tools.every(tool => tool.status === 'completed')).toBe(true)
  })

  it('associates parallel tool calls by tool_use id when results arrive out of order and settles cleanly', async () => {
    const { ctx, create } = await rig()
    const { agent } = await create('claude-tools-parallel')
    await send(agent, 'tools-parallel')
    const { calls, results } = await externalTools(agent)
    expect(calls.map(call => call.args.action)).toEqual(['Read', 'Bash'])
    expect(calls[0]?.args).toMatchObject({ kind: 'read', tool: 'Read', input: { file_path: 'src/one.ts' } })
    expect(calls[1]?.args).toMatchObject({ kind: 'execute', tool: 'Bash', input: { command: 'echo two' } })
    expect(results).toHaveLength(2)
    expect(results[0]).toMatchObject({ isError: false, text: 'two\n' })
    expect(results[0]?.detail).toMatchObject({
      name: 'Bash', input: { command: 'echo two' }, output: 'two\n',
      rawOutput: { stdout: 'two\n', stderr: '' },
    })
    expect(results[0]?.detail?.locations).toBeUndefined()
    expect(results[1]).toMatchObject({ isError: false, text: 'one' })
    expect(results[1]?.detail).toMatchObject({
      name: 'Read', input: { file_path: 'src/one.ts' }, output: 'one',
      locations: [{ path: 'src/one.ts', line: 1 }],
    })
    const tools = ctx.harness.processStatus(agent.id)?.tools ?? []
    expect(tools).toHaveLength(2)
    expect(tools.every(tool => tool.status === 'completed')).toBe(true)
    expect(tools.map(tool => tool.name)).toEqual(expect.arrayContaining(['Read', 'Bash']))
    // The next turn starts with a fresh tool map; nothing from the previous turn leaks into it.
    await send(agent, 'hello')
    expect(ctx.harness.processStatus(agent.id)?.tools ?? []).toEqual([])
  })

  it('records a streamed tool_use at content_block_stop once and keeps its finalized detail', async () => {
    const { ctx, create } = await rig()
    const { agent } = await create('claude-tools-stream')
    await send(agent, 'tools-stream')
    const { calls, results } = await externalTools(agent)
    expect(calls).toHaveLength(1)
    expect(calls[0]?.args).toMatchObject({
      action: 'Bash', engine: 'claude-code', kind: 'execute', tool: 'Bash', description: 'Say hi',
      input: { command: 'echo hi', description: 'Say hi' },
    })
    expect(results).toHaveLength(1)
    expect(results[0]).toMatchObject({ isError: false, text: 'hi\n' })
    expect(results[0]?.detail).toMatchObject({
      name: 'Bash', input: { command: 'echo hi', description: 'Say hi' },
      output: 'hi\n', rawOutput: { stdout: 'hi\n', stderr: '' },
    })
    expect((await agent.session.readEvents()).filter(event => event.type === 'tool/call')).toHaveLength(1)
    expect((ctx.harness.processStatus(agent.id)?.tools ?? []).map(tool => [tool.name, tool.status])).toEqual([['Bash', 'completed']])
  })

  it('omits diffs for failed Edit, Write, and MultiEdit results while keeping input, locations, error, and safe raw data', async () => {
    const { create } = await rig()
    const { agent } = await create('claude-tools-failed-edit')
    await send(agent, 'tools-failed-edit')
    const { calls, results } = await externalTools(agent)
    expect(calls.map(call => [call.args.action, call.args.kind])).toEqual([['Edit', 'edit'], ['Write', 'edit'], ['MultiEdit', 'edit']])
    expect(results).toHaveLength(3)
    expect(results.map(result => result.isError)).toEqual([true, true, true])
    expect(results[0]?.text).toBe('String to replace not found in file.')
    // Failed Edit: no fallback to the requested old_string/new_string.
    expect(results[0]?.detail).toMatchObject({
      name: 'Edit',
      input: { file_path: 'src/missing.ts', old_string: 'nope', new_string: 'yes' },
      error: 'String to replace not found in file.',
      locations: [{ path: 'src/missing.ts' }],
      rawOutput: { filePath: 'src/missing.ts' },
    })
    expect(results[0]?.detail).not.toHaveProperty('diffs')
    // Failed Write: not even a structuredPatch or the requested content becomes a diff.
    expect(results[1]?.detail).toMatchObject({
      name: 'Write',
      input: { file_path: 'src/locked.ts', content: 'blocked\n' },
      error: 'Permission denied',
      locations: [{ path: 'src/locked.ts' }],
      rawOutput: { type: 'update', filePath: 'src/locked.ts' },
    })
    expect(results[1]?.detail).not.toHaveProperty('diffs')
    // Failed MultiEdit: no diff list is synthesized from input.edits.
    expect(results[2]?.detail).toMatchObject({
      name: 'MultiEdit',
      input: { file_path: 'src/multi.ts', edits: [{ old_string: 'a', new_string: 'b' }, { old_string: 'c', new_string: 'd' }] },
      error: 'Edit failed',
      locations: [{ path: 'src/multi.ts' }],
    })
    expect(results[2]?.detail).not.toHaveProperty('diffs')
  })

  it('maps search, web, generic agent, and execute tools to distinct toolKind categories', async () => {
    const { create } = await rig()
    const { agent } = await create('claude-tools-kinds')
    await send(agent, 'tools-kinds')
    const { calls, results } = await externalTools(agent)
    expect(calls.map(call => [call.args.action, call.args.tool, call.args.kind])).toEqual([
      ['Grep', 'Grep', 'search'],
      ['Glob', 'Glob', 'search'],
      ['WebFetch', 'WebFetch', 'web'],
      ['WebSearch', 'WebSearch', 'web'],
      ['PowerShell', 'PowerShell', 'execute'],
    ])
    expect(calls[0]?.args).toMatchObject({ input: { pattern: 'foo', path: 'src' } })
    expect(calls[2]?.args).toMatchObject({ input: { url: 'https://example.com', prompt: 'summarize' } })
    expect(results[0]?.detail).toMatchObject({
      name: 'Grep', input: { pattern: 'foo', path: 'src' }, output: 'src/a.ts:1:foo',
      locations: [{ path: 'src/a.ts' }], rawOutput: { filenames: ['src/a.ts'], numFiles: 1, durationMs: 3 },
    })
    expect(results[1]?.detail).toMatchObject({ name: 'Glob', output: 'src/a.ts', locations: [{ path: 'src/a.ts' }] })
    expect(results[2]?.detail).toMatchObject({
      name: 'WebFetch', output: 'Example Domain',
      rawOutput: { bytes: 14, code: 200, codeText: 'OK', durationMs: 5, url: 'https://example.com' },
    })
    expect(results[3]?.detail).toMatchObject({ name: 'WebSearch', output: 'results', rawOutput: { query: 'foo', results: [] } })
    expect(results[4]?.detail).toMatchObject({ name: 'PowerShell', output: 'a.txt\n', rawOutput: { stdout: 'a.txt\n' } })
    expect(results[2]?.detail).not.toHaveProperty('diffs')
    expect(results[3]?.detail).not.toHaveProperty('diffs')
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

  it('adds isolation switches only to capability-aware argv without changing legacy ordering', () => {
    const spec = conversationSpec(fakeSpawn().spawn)
    const legacy = claudeArgv(spec, 'm1', 'high', 'session-1', 'brief.md', 'mcp.json')
    expect(legacy).toEqual([
      'claude', '-p', '--input-format', 'stream-json', '--output-format', 'stream-json',
      '--forward-subagent-text',
      '--model', 'm1', '--effort', 'high', '--resume', 'session-1',
      '--append-system-prompt-file', 'brief.md', '--mcp-config', 'mcp.json',
    ])
    expect(claudeArgv(spec, 'm1', 'high', 'session-1', 'brief.md', 'mcp.json', true))
      .toEqual([...legacy, '--disable-slash-commands', '--strict-mcp-config'])
    expect(resolveClaudeConfigDir(undefined, {})).toBe(join(homedir(), '.claude'))
  })

  it('merges raw native MCP entries, filters false selections, and lets the DSH bridge win name collisions', async () => {
    const root = directory('dsh-claude-config-')
    writeFileSync(join(root, '.claude.json'), JSON.stringify({
      mcpServers: {
        nativeStdio: { type: 'stdio', command: 'node', args: ['srv.js'], env: { NATIVE: '1' } },
        nativeHttp: { type: 'http', url: 'http://127.0.0.1:4301/mcp', headers: { 'X-Native': 'yes' }, custom: 'keep-me' },
        nativeSse: { type: 'sse', url: 'http://127.0.0.1:4302/sse', headers: { 'X-SSE': 'yes' } },
        off: { type: 'http', url: 'http://127.0.0.1:4303/mcp' },
        dsh: { type: 'http', url: 'http://127.0.0.1:9999/native-loses' },
      },
    }))
    const capabilities = claudeCapabilities({ off: false, dsh: false })
    const text = await claudeIsolatedMcpConfig([
      { name: 'dsh', url: 'http://127.0.0.1:1234/mcp', headers: { authorization: 'Bearer dummy-bridge' } },
      { name: 'extra', url: 'http://127.0.0.1:1235/mcp' },
    ], capabilities, root)
    const config = JSON.parse(text!) as { mcpServers: Record<string, unknown> }
    expect(Object.keys(config.mcpServers)).toEqual(['nativeStdio', 'nativeHttp', 'nativeSse', 'dsh', 'extra'])
    expect(config.mcpServers.nativeStdio).toEqual({ type: 'stdio', command: 'node', args: ['srv.js'], env: { NATIVE: '1' } })
    expect(config.mcpServers.nativeHttp).toEqual({
      type: 'http', url: 'http://127.0.0.1:4301/mcp', headers: { 'X-Native': 'yes' }, custom: 'keep-me',
    })
    expect(config.mcpServers.nativeSse).toEqual({ type: 'sse', url: 'http://127.0.0.1:4302/sse', headers: { 'X-SSE': 'yes' } })
    expect(config.mcpServers.dsh).toEqual({
      type: 'http', url: 'http://127.0.0.1:1234/mcp', headers: { authorization: 'Bearer dummy-bridge' },
    })
    expect(config.mcpServers.off).toBeUndefined()
    expect(await claudeIsolatedMcpConfig(undefined, claudeCapabilities({
      nativeStdio: false, nativeHttp: false, nativeSse: false, off: false, dsh: false,
    }), root)).toBeUndefined()
  })

  it('runs capability-aware Claude with isolation switches and a private merged config removed on close', async () => {
    const root = directory('dsh-claude-isolated-')
    const settingsFile = join(root, 'settings.json')
    writeFileSync(settingsFile, JSON.stringify({ env: { ANTHROPIC_BASE_URL: 'http://127.0.0.1:9' } }))
    writeFileSync(join(root, '.claude.json'), JSON.stringify({
      mcpServers: {
        nativeStdio: { type: 'stdio', command: 'node', args: ['fake.js'], env: { PROBE: 'dummy-native-secret' } },
        nativeSse: { type: 'sse', url: 'http://127.0.0.1:4302/sse', headers: { 'X-Probe': 'dummy-sse-secret' } },
        off: { type: 'http', url: 'http://127.0.0.1:4303/mcp' },
        dsh: { type: 'http', url: 'http://127.0.0.1:9999/native-loses' },
      },
    }))
    const { spawn, invocations } = fakeSpawn()
    const warn = vi.fn()
    const spec = conversationSpec(spawn, { settingsFile, warn })
    const conversation = await openClaudeConversation(spec, openRequest({
      mcpServers: [{ name: 'dsh', url: 'http://127.0.0.1:1234/mcp', headers: { authorization: 'Bearer dummy-bridge' } }],
      capabilities: claudeCapabilities({ off: false }),
    }))
    expect(invocations).toHaveLength(1)
    const argv = invocations[0]!.argv
    expect(argv).toContain('--disable-slash-commands')
    expect(argv).toContain('--strict-mcp-config')
    expect(argv).not.toContain('--setting-sources')
    const file = argv[argv.indexOf('--mcp-config') + 1]!
    expect(existsSync(file)).toBe(true)
    if (process.platform !== 'win32') expect(statSync(file).mode & 0o777).toBe(0o600)
    const config = JSON.parse(readFileSync(file, 'utf8')) as { mcpServers: Record<string, unknown> }
    expect(Object.keys(config.mcpServers)).toEqual(['nativeStdio', 'nativeSse', 'dsh'])
    expect(config.mcpServers.nativeStdio).toMatchObject({ type: 'stdio', command: 'node' })
    expect(config.mcpServers.dsh).toMatchObject({ type: 'http', url: 'http://127.0.0.1:1234/mcp' })
    expect(warn).not.toHaveBeenCalled()
    await conversation.close()
    await vi.waitFor(() => expect(existsSync(file)).toBe(false), { timeout: 5_000 })
  })

  it('keeps legacy Claude argv/config and ignores native .claude.json without capabilities', async () => {
    const root = directory('dsh-claude-legacy-')
    const settingsFile = join(root, 'settings.json')
    writeFileSync(settingsFile, '{}')
    writeFileSync(join(root, '.claude.json'), JSON.stringify({
      mcpServers: { nativeStdio: { type: 'stdio', command: 'node', args: ['native.js'] } },
    }))
    const { spawn, invocations } = fakeSpawn()
    const conversation = await openClaudeConversation(conversationSpec(spawn, { settingsFile }), openRequest({
      mcpServers: [{ name: 'dsh', url: 'http://127.0.0.1:1234/mcp', headers: {} }],
    }))
    const argv = invocations[0]!.argv
    expect(argv).not.toContain('--disable-slash-commands')
    expect(argv).not.toContain('--strict-mcp-config')
    const file = argv[argv.indexOf('--mcp-config') + 1]!
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({
      mcpServers: { dsh: { type: 'http', url: 'http://127.0.0.1:1234/mcp', headers: {} } },
    })
    await conversation.close()
    await vi.waitFor(() => expect(existsSync(file)).toBe(false), { timeout: 5_000 })
  })

  it('falls back to CLAUDE_CONFIG_DIR for isolated native MCP when no settings file is configured', async () => {
    const root = directory('dsh-claude-env-dir-')
    writeFileSync(join(root, '.claude.json'), JSON.stringify({
      mcpServers: { envNative: { type: 'stdio', command: 'node', args: ['env.js'] } },
    }))
    const { spawn, invocations } = fakeSpawn()
    const conversation = await openClaudeConversation(conversationSpec(spawn), openRequest({
      env: { CLAUDE_CONFIG_DIR: root }, capabilities: claudeCapabilities(),
    }))
    const argv = invocations[0]!.argv
    const file = argv[argv.indexOf('--mcp-config') + 1]!
    const config = JSON.parse(readFileSync(file, 'utf8')) as { mcpServers: Record<string, unknown> }
    expect(Object.keys(config.mcpServers)).toEqual(['envNative'])
    await conversation.close()
  })

  it('still isolates slash commands and default MCP when capabilities select no server', async () => {
    const root = directory('dsh-claude-no-mcp-')
    const settingsFile = join(root, 'settings.json')
    writeFileSync(settingsFile, '{}')
    writeFileSync(join(root, '.claude.json'), JSON.stringify({
      mcpServers: { off: { type: 'http', url: 'http://127.0.0.1:4303/mcp' } },
    }))
    const { spawn, invocations } = fakeSpawn()
    const conversation = await openClaudeConversation(conversationSpec(spawn, { settingsFile }), openRequest({
      capabilities: claudeCapabilities({ off: false }),
    }))
    const argv = invocations[0]!.argv
    expect(argv).toContain('--disable-slash-commands')
    expect(argv).toContain('--strict-mcp-config')
    expect(argv).not.toContain('--mcp-config')
    await conversation.close()
  })

  it('requests forwarded subagent text once in argv and declares it on initialize', async () => {
    const spec = conversationSpec(fakeSpawn().spawn)
    const generated = claudeArgv(spec, 'm1', undefined, undefined)
    expect(generated.filter(arg => arg === '--forward-subagent-text')).toHaveLength(1)
    expect(generated.indexOf('--forward-subagent-text')).toBeLessThan(generated.indexOf('--model'))
    const custom = conversationSpec(fakeSpawn().spawn, {
      args: ['-p', '--output-format', 'stream-json', '--forward-subagent-text', '--custom', 'kept'],
    })
    const argv = claudeArgv(custom, 'm1', undefined, undefined)
    expect(argv.filter(arg => arg === '--forward-subagent-text')).toHaveLength(1)
    expect(argv.slice(argv.indexOf('--forward-subagent-text') + 1)).toEqual(['--custom', 'kept', '--model', 'm1'])
    const { spawn, invocations, messages } = fakeSpawn()
    const conversation = await openClaudeConversation(conversationSpec(spawn), openRequest())
    expect(invocations[0]!.argv.filter(arg => arg === '--forward-subagent-text')).toHaveLength(1)
    expect(messages.find(message => message.type === 'control_request')).toMatchObject({
      request: { subtype: 'initialize', protocolVersion: '1.0', forwardSubagentText: true },
    })
    await conversation.close()
  })

  it('classifies streamed Claude text by block order: commentary with tool_use, trailing answer without', async () => {
    const scripted = fakeSpawn((message, send) => {
      const content = (message.message as { content?: Array<{ text?: string }> } | undefined)?.content ?? []
      if (content.map(block => block.text ?? '').join(' ') !== 'phase-stream') return
      send({ type: 'stream_event', event: { type: 'message_start', message: { id: 'm-1', model: 'm1', usage: { input_tokens: 10, output_tokens: 0 } } } })
      send({ type: 'stream_event', event: { type: 'content_block_start', index: 0, content_block: { type: 'thinking' } } })
      send({ type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: '先想' } } })
      send({ type: 'stream_event', event: { type: 'content_block_stop', index: 0 } })
      send({ type: 'stream_event', event: { type: 'content_block_start', index: 1, content_block: { type: 'text' } } })
      send({ type: 'stream_event', event: { type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: '我先读' } } })
      send({ type: 'stream_event', event: { type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: '文件。' } } })
      send({ type: 'stream_event', event: { type: 'content_block_stop', index: 1 } })
      send({ type: 'stream_event', event: { type: 'content_block_start', index: 2, content_block: { type: 'tool_use', id: 'call-1', name: 'Read', input: { file_path: 'a.ts' } } } })
      send({ type: 'stream_event', event: { type: 'content_block_delta', index: 2, delta: { type: 'input_json_delta', partial_json: '{"file_path":"a.ts"}' } } })
      send({ type: 'stream_event', event: { type: 'content_block_stop', index: 2 } })
      send({ type: 'stream_event', event: { type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 5 } } })
      send({ type: 'stream_event', event: { type: 'message_stop' } })
      send({ type: 'assistant', message: { id: 'm-1', model: 'm1', content: [
        { type: 'thinking', thinking: '先想' },
        { type: 'text', text: '我先读文件。' },
        { type: 'tool_use', id: 'call-1', name: 'Read', input: { file_path: 'a.ts' } },
      ], usage: { input_tokens: 10, output_tokens: 5 } } })
      send({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'call-1', content: 'body' }] },
        tool_use_result: { type: 'text', file: { filePath: 'a.ts', content: 'body', numLines: 1, startLine: 1, totalLines: 1 } } })
      send({ type: 'stream_event', event: { type: 'message_start', message: { id: 'm-2', model: 'm1', usage: { input_tokens: 20, output_tokens: 0 } } } })
      send({ type: 'stream_event', event: { type: 'content_block_start', index: 0, content_block: { type: 'text' } } })
      send({ type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: '最终' } } })
      send({ type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: '答案' } } })
      send({ type: 'stream_event', event: { type: 'content_block_stop', index: 0 } })
      send({ type: 'stream_event', event: { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 2 } } })
      send({ type: 'stream_event', event: { type: 'message_stop' } })
      send({ type: 'result', subtype: 'success', session_id: 'session-x', is_error: false, result: '最终答案', usage: { input_tokens: 20, output_tokens: 7 } })
    })
    const conversation = await openClaudeConversation(conversationSpec(scripted.spawn), openRequest())
    const events: HarnessEngineEvent[] = []
    const outcome = await conversation.turn({
      content: ['phase-stream'], text: ['phase-stream'], images: [], signal: new AbortController().signal,
      emit: event => { events.push(event) }, delivered: () => {}, decide: async () => 'allow',
    })
    expect(outcome).toEqual({ kind: 'completed' })
    expect(events.filter(event => event.kind === 'text').map(event => [event.text, event.phase])).toEqual([
      ['我先读', 'commentary'], ['文件。', 'commentary'], ['最终', 'answer'], ['答案', 'answer'],
    ])
    expect(events.filter(event => event.kind === 'reasoning').map(event => event.text)).toEqual(['先想'])
    expect(events.filter(event => event.kind === 'tool').map(event => [event.callId, event.status])).toEqual([
      ['call-1', 'in_progress'], ['call-1', 'completed'],
    ])
    expect(events.filter(event => event.kind !== 'usage' && event.kind !== 'step').map(event => event.kind))
      .toEqual(['reasoning', 'text', 'text', 'tool', 'tool', 'text', 'text'])
    await conversation.close()
  })

  it('keeps text around a tool_use in one message as commentary, in order, before the trailing answer', async () => {
    const scripted = fakeSpawn((message, send) => {
      const content = (message.message as { content?: Array<{ text?: string }> } | undefined)?.content ?? []
      if (content.map(block => block.text ?? '').join(' ') !== 'phase-snapshot') return
      send({ type: 'assistant', message: { model: 'm1', content: [
        { type: 'text', text: '先看 ' },
        { type: 'thinking', thinking: '真实思考' },
        { type: 'tool_use', id: 'snap-tool', name: 'Read', input: { file_path: 'src/a.ts' } },
        { type: 'text', text: ' 再看' },
      ] } })
      send({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'snap-tool', content: 'body' }] } })
      send({ type: 'assistant', message: { model: 'm1', content: [{ type: 'text', text: '最终回答' }] } })
      send({ type: 'result', subtype: 'success', session_id: 'session-y', is_error: false, result: '最终回答' })
    })
    const conversation = await openClaudeConversation(conversationSpec(scripted.spawn), openRequest())
    const events: HarnessEngineEvent[] = []
    const outcome = await conversation.turn({
      content: ['phase-snapshot'], text: ['phase-snapshot'], images: [], signal: new AbortController().signal,
      emit: event => { events.push(event) }, delivered: () => {}, decide: async () => 'allow',
    })
    expect(outcome).toEqual({ kind: 'completed' })
    expect(events.filter(event => event.kind === 'text').map(event => [event.text, event.phase])).toEqual([
      ['先看 ', 'commentary'], [' 再看', 'commentary'], ['最终回答', 'answer'],
    ])
    expect(events.filter(event => event.kind === 'reasoning').map(event => event.text)).toEqual(['真实思考'])
    expect(events.filter(event => event.kind !== 'usage' && event.kind !== 'step').map(event => event.kind))
      .toEqual(['text', 'reasoning', 'tool', 'tool', 'text', 'text'])
    expect(events.filter(event => event.kind === 'tool').map(event => [event.callId, event.status])).toEqual([
      ['snap-tool', 'in_progress'], ['snap-tool', 'completed'],
    ])
    await conversation.close()
  })

  it('releases held narration and thinking in order before the cancelled outcome when the grace timer expires', async () => {
    let controller = new AbortController()
    const scripted = fakeSpawn((message, send) => {
      const content = (message.message as { content?: Array<{ text?: string }> } | undefined)?.content ?? []
      if (content.map(block => block.text ?? '').join(' ') !== 'cancel-timeout') return
      send({ type: 'assistant', message: { model: 'm1', content: [
        { type: 'thinking', thinking: '先想' },
        { type: 'text', text: '工具之前' },
        { type: 'tool_use', id: 'timeout-tool', name: 'Read', input: { file_path: 'a.ts' } },
        { type: 'text', text: '工具之后旁白' },
        { type: 'thinking', thinking: '工具之后思考' },
      ] } })
      // No tool result and no result line arrive; the interrupt is left unanswered on purpose.
      setTimeout(() => controller.abort(), 20)
    })
    const conversation = await openClaudeConversation(conversationSpec(scripted.spawn, { cancelGraceMs: 60 }), openRequest())
    const events: HarnessEngineEvent[] = []
    const outcome = await conversation.turn({
      content: ['cancel-timeout'], text: ['cancel-timeout'], images: [], signal: controller.signal,
      emit: event => { events.push(event) }, delivered: () => {}, decide: async () => 'allow',
    })
    expect(outcome).toEqual({ kind: 'cancelled' })
    expect(events.filter(event => event.kind === 'text').map(event => [event.text, event.phase])).toEqual([
      ['工具之前', 'commentary'], ['工具之后旁白', 'commentary'],
    ])
    expect(events.filter(event => event.kind === 'reasoning').map(event => event.text)).toEqual(['先想', '工具之后思考'])
    expect(events.filter(event => event.kind !== 'usage' && event.kind !== 'step').map(event => event.kind))
      .toEqual(['reasoning', 'text', 'tool', 'text', 'reasoning'])
    expect(events.filter(event => event.kind === 'tool').map(event => [event.callId, event.status])).toEqual([
      ['timeout-tool', 'in_progress'],
    ])
    await conversation.close()
  })

  it('keeps held narration when a cancelled turn receives an error result before the grace timer', async () => {
    const scripted = fakeSpawn((message, send) => {
      const content = (message.message as { content?: Array<{ text?: string }> } | undefined)?.content ?? []
      if (content.map(block => block.text ?? '').join(' ') !== 'cancel-result') return
      send({ type: 'assistant', message: { model: 'm1', content: [
        { type: 'tool_use', id: 'cancel-tool', name: 'Read', input: { file_path: 'a.ts' } },
        { type: 'text', text: '取消前已生成的旁白' },
      ] } })
      controller.abort()
      send({ type: 'result', subtype: 'error_during_execution', session_id: 'session-z', is_error: true, result: 'interrupted' })
    })
    const controller = new AbortController()
    const conversation = await openClaudeConversation(conversationSpec(scripted.spawn), openRequest())
    const events: HarnessEngineEvent[] = []
    const outcome = await conversation.turn({
      content: ['cancel-result'], text: ['cancel-result'], images: [], signal: controller.signal,
      emit: event => { events.push(event) }, delivered: () => {}, decide: async () => 'allow',
    })
    expect(outcome).toEqual({ kind: 'cancelled' })
    expect(events.filter(event => event.kind === 'text').map(event => [event.text, event.phase])).toEqual([
      ['取消前已生成的旁白', 'commentary'],
    ])
    expect(events.filter(event => event.kind === 'tool').map(event => [event.callId, event.status])).toEqual([
      ['cancel-tool', 'in_progress'],
    ])
    await conversation.close()
  })
})
