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
import { askForm, providerOverrides } from '../src/conversation.ts'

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

async function rig(options: {
  permission?: codex.PermissionConfig
  resume?: 'fail'
  configFile?: string
  capabilityCatalog?: object
} = {}): Promise<Rig> {
  const state = directory('dsh-codex-state-')
  const sessions = directory('dsh-codex-sessions-')
  const workspace = directory('dsh-codex-workspace-')
  const capabilityFile = join(state, 'capabilities.json')
  if (options.capabilityCatalog !== undefined) writeFileSync(capabilityFile, JSON.stringify(options.capabilityCatalog))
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
  await ctx.plugin(HarnessService, { capabilities: { catalogFile: capabilityFile } })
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

async function toolEvents(agent: Agent): Promise<{
  calls: Array<{ callId?: string; name?: string; arguments?: string }>
  results: Array<{
    message?: { isError?: boolean, content?: Array<{ text?: string }> }
    meta?: { harnessExternal?: { detail?: Record<string, unknown> } }
  }>
}> {
  const events = await agent.session.readEvents()
  return {
    calls: events.filter(event => event.type === 'tool/call').map(event => event.data as { callId?: string, name?: string, arguments?: string }),
    results: events.filter(event => event.type === 'tool/result').map(event => event.data as {
      message?: { isError?: boolean, content?: Array<{ text?: string }> }
      meta?: { harnessExternal?: { detail?: Record<string, unknown> } }
    }),
  }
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
    expect(argv).toContain('mcp_servers.dsh.bearer_token_env_var=')
    expect(argv).not.toContain('token=')
  })

  it('keeps legacy Codex skills and native MCP arguments when capabilities are absent', { timeout: TIMEOUT }, async () => {
    const root = directory('dsh-codex-legacy-')
    const configFile = join(root, 'config.toml')
    writeFileSync(configFile, [
      'model = "m1"',
      '[mcp_servers.native_legacy]',
      'url = "http://127.0.0.1:1/legacy"',
    ].join('\n'))
    const { create, starts } = await rig({ configFile })
    const { agent } = await create('codex-legacy-policy')
    await send(agent, 'hello')
    const argv = starts().at(-1) ?? ''
    expect(argv).toContain('mcp_servers.dsh.url="http://127.0.0.1:')
    expect(argv).not.toContain('skills.include_instructions=false')
    expect(argv).not.toContain('mcp_servers.native_legacy.enabled=false')
  })

  it('enforces resolved skills and native MCP capabilities through app-server arguments', { timeout: TIMEOUT }, async () => {
    const root = directory('dsh-codex-policy-')
    const configFile = join(root, 'config.toml')
    writeFileSync(configFile, [
      'model = "m1"',
      '[model_providers.custom]',
      'experimental_bearer_token = "native-secret-should-not-leak"',
      '[mcp_servers.native_off]',
      'url = "http://127.0.0.1:1/off"',
      '[mcp_servers.native_on]',
      'url = "http://127.0.0.1:1/on"',
      '[mcp_servers.native_unlisted]',
      'url = "http://127.0.0.1:1/unlisted"',
      '[mcp_servers.dsh]',
      'url = "http://127.0.0.1:1/native-dsh"',
    ].join('\n'))
    const capabilityCatalog = {
      schemaVersion: 1,
      engines: ['codex'],
      skills: [{
        id: 'unified-probe', name: 'unified-probe', description: 'Unified probe skill',
        path: 'C:/skills/unified-probe/SKILL.md', origin: 'dsh', valid: true,
        engines: { codex: { enabled: true, supported: true } },
      }],
      mcp: [
        {
          name: 'native_off', origin: 'codex', bindings: [{ engine: 'codex' }],
          engines: { codex: { enabled: false, supported: true } },
        },
        {
          name: 'native_on', origin: 'codex', bindings: [{ engine: 'codex' }],
          engines: { codex: { enabled: true, supported: true } },
        },
        {
          name: 'configured_unknown', origin: 'codex', bindings: [{ engine: 'codex' }],
          engines: { codex: { enabled: false, supported: true } },
        },
        {
          name: 'dsh', origin: 'dsh', bindings: [],
          engines: { codex: { enabled: true, supported: true } },
        },
      ],
    }
    const { create, starts, state } = await rig({ configFile, capabilityCatalog })
    const { agent } = await create('codex-policy')
    await send(agent, 'hello')
    const argv = starts().at(-1) ?? ''
    expect(argv).toContain('-c skills.include_instructions=false')
    expect(argv).toContain('mcp_servers.native_off.enabled=false')
    expect(argv).not.toContain('mcp_servers.native_on.enabled=')
    expect(argv).not.toContain('mcp_servers.native_unlisted.enabled=')
    expect(argv).not.toContain('mcp_servers.configured_unknown.enabled=')
    expect(argv).not.toContain('mcp_servers.dsh.enabled=false')
    expect(argv).toContain('mcp_servers.dsh.url="http://127.0.0.1:')
    expect(argv).not.toContain('native-secret-should-not-leak')
    const thread = JSON.parse(readFileSync(join(state, 'thread.json'), 'utf8')) as {
      params?: { developerInstructions?: string }
    }
    expect(thread.params?.developerInstructions).toContain('unified-probe')
    expect(thread.params?.developerInstructions).toContain('C:/skills/unified-probe/SKILL.md')
  })

  it('configures a Responses provider without exposing keys in arguments', () => {
    const env = { DSH_CODEX_BASE_URL: 'http://[::1]:8888/v1/', OPENAI_API_KEY: 'test-secret' }
    const args = providerOverrides(env)
    expect(args).toContain('model_provider="dsh_switch"')
    expect(args).toContain('model_providers.dsh_switch.base_url="http://[::1]:8888/v1"')
    expect(args).toContain('model_providers.dsh_switch.env_key="OPENAI_API_KEY"')
    expect(args.join(' ')).not.toContain('test-secret')
    expect(providerOverrides({ DSH_CODEX_BASE_URL: env.DSH_CODEX_BASE_URL })).toEqual([])
    for (const url of ['http://example.org', 'https://u:p@example.org', 'https://example.org?api_key=abc', 'file:///tmp/a']) {
      expect(() => providerOverrides({ ...env, DSH_CODEX_BASE_URL: url })).toThrow()
    }
  })

  it('declines URL prompts, invalid values and unanswered forms', async () => {
    const ask = vi.fn(async () => ({ amount: ['3.5'], yes: ['是'] }))
    const schema = { type: 'object', properties: {
      amount: { type: 'integer' }, yes: { type: 'boolean' },
    } }
    expect(await askForm(ask, { mode: 'url', requestedSchema: schema })).toBeUndefined()
    expect(ask).not.toHaveBeenCalled()
    expect(await askForm(ask, { mode: 'form', requestedSchema: schema })).toBeUndefined()
    expect(await askForm(async () => ({}), { requestedSchema: schema })).toBeUndefined()
    schema.properties.amount.type = 'number'
    expect(await askForm(ask, { requestedSchema: schema })).toMatchObject({ action: 'accept', content: { yes: true, amount: 3.5 } })
  })

  it('asks through the host and exposes only MCP metadata in the activity log', async () => {
    const { create, ctx } = await rig()
    const ask = vi.fn(async ({ questions }: { questions: { id: string }[] }) => ({
      answers: questions.map(q => ({ id: q.id, selected: [q.id === 'color' ? '绿' : '3'] })),
    }))
    ctx.provide('userQuestions' as never, { ask } as never)
    const { agent } = await create('codex-user-input')
    await send(agent, 'ask-user')
    expect(texts(agent).at(-1)).toBe('fresh:ask-user:绿')
    expect(ask).toHaveBeenCalledWith(expect.objectContaining({
      questions: [expect.objectContaining({ id: 'color', options: [{ label: '红' }, { label: '绿' }] })],
    }))
    const status = ctx.harness.processStatus(agent.id)
    expect(status?.plan).toEqual(['已完成 · 选色'])
    expect(JSON.stringify(status?.tools)).toContain('dsh.memory')
    expect(JSON.stringify(status)).not.toContain('private')
    await send(agent, 'ask-form')
    expect(texts(agent).at(-1)).toBe('fresh:ask-form:accept:{"count":3}')
  })

  it('steers the running turn by id, then compacts the idle thread', { timeout: TIMEOUT }, async () => {
    const { create, ctx, state } = await rig()
    const { agent } = await create('codex-steer')
    const control = (method: string, value = '') => Reflect.get(ctx.harness, 'operate').call(
      ctx.harness, method, { sessionId: agent.id, value }, new AbortController().signal)
    const pending = send(agent, 'hang')
    await vi.waitFor(() => expect(existsSync(join(state, 'busy'))).toBe(true), { timeout: 10_000 })
    await vi.waitFor(() => control('steer', '补充'), { timeout: 5_000 })
    await pending
    const last = () => JSON.parse(readFileSync(join(state, 'control.json'), 'utf8'))
    expect(last()).toMatchObject({ method: 'turn/steer', params: { threadId: 'thread-1', expectedTurnId: 'turn-1', input: [{ text: '补充' }] } })
    await control('compact')
    expect(last()).toMatchObject({ method: 'thread/compact/start', params: { threadId: 'thread-1' } })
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
    const spawned = status()?.subagents ?? []
    expect(spawned.map(child => ({ id: child.id, name: child.name, status: child.status }))).toEqual([
      { id: 'child', name: 'Ada', status: 'waiting' },
      { id: 'second', name: 'review', status: 'running' },
    ])
    const child = spawned[0]!
    expect(child).toMatchObject({
      id: 'child', name: 'Ada', status: 'waiting', role: 'general-purpose', model: 'gpt-5-codex',
      parentId: 'thread-1', tokens: 150, lastActivity: '等待审批', background: true,
    })
    expect(typeof child.startedAt).toBe('number')
    expect(child.finishedAt).toBeUndefined()
    expect(child.durationMs).toBeUndefined()
    expect(spawned[1]).toMatchObject({ id: 'second', name: 'review', status: 'running', parentId: 'thread-1' })
    expect(typeof spawned[1]!.startedAt).toBe('number')
    expect(JSON.stringify(spawned)).not.toMatch(/private|instructions|output/u)
    // Real nested child items became read-only activity labels: parallel children never
    // cross-stream, and their bodies, tools and usage never reach the parent turn.
    expect(child.lastActivity).toBe('等待审批')
    expect(spawned[1]!.lastActivity).toBe('调用 MCP 工具')
    expect(await toolEvents(agent)).toEqual({ calls: [], results: [] })
    expect(status()?.tools ?? []).toEqual([])
    const startedAt = child.startedAt!
    await new Promise(resolve => setTimeout(resolve, 10))
    await send(agent, 'finish-agents')
    const settled = status()?.subagents ?? []
    expect(settled.map(child => ({ id: child.id, name: child.name, status: child.status }))).toEqual([
      { id: 'child', name: 'Ada', status: 'failed' },
      { id: 'second', name: 'review', status: 'completed' },
    ])
    const finished = settled[0]!
    expect(finished.startedAt).toBe(startedAt)
    expect(finished.finishedAt).toBeGreaterThanOrEqual(startedAt)
    expect(finished.durationMs).toBe(finished.finishedAt! - startedAt)
    expect(finished.durationMs).toBeGreaterThanOrEqual(10)
    expect(finished.lastActivity).toBeUndefined()
    expect(finished).toMatchObject({ role: 'general-purpose', model: 'gpt-5-codex', tokens: 150, parentId: 'thread-1', background: true })
    expect(settled[1]).toMatchObject({ status: 'completed', parentId: 'thread-1' })
    expect(settled[1]!.lastActivity).toBeUndefined()
    expect(typeof settled[1]!.durationMs).toBe('number')
    expect(JSON.stringify(settled)).not.toMatch(/private|instructions|output/u)
    expect(texts(agent)).toEqual(['fresh:spawn-agents', 'fresh:finish-agents'])
  })

  it('shows Codex commentary as its own visible progress message before the final answer', { timeout: TIMEOUT }, async () => {
    const { create } = await rig()
    const rounds = await create('codex-process-rounds')
    await send(rounds.agent, 'process-rounds')
    // The closed tool request ends the progress step; the final answer lands in the next assistant message.
    // A reasoning-only native message contributes no visible text.
    expect(texts(rounds.agent).filter(text => text.length > 0)).toEqual(['先检查。', '最终答复。'])
    expect(await lastTurnEnd(rounds.agent)).toMatchObject({ reason: { kind: 'completed' } })
    const roundTools = await toolEvents(rounds.agent)
    expect(roundTools.calls).toHaveLength(1)
    expect(roundTools.results).toHaveLength(1)
    expect(JSON.stringify(roundTools.results[0])).toContain('PRIVATE_PROCESS_OUTPUT')
    expect(texts(rounds.agent).join('')).not.toContain('PRIVATE_PROCESS_OUTPUT')

    const direct = await create('codex-process-direct')
    await send(direct.agent, 'process-direct')
    expect(texts(direct.agent).filter(text => text.length > 0)).toEqual(['先检查。', '直接结论。'])

    const chain = await create('codex-process-chain')
    await send(chain.agent, 'process-tool-chain')
    // Even though the second tool likely began another request, the host still shows one progress
    // message followed by the final answer, with both tool cards grouped in that progress.
    expect(texts(chain.agent).filter(text => text.length > 0)).toEqual(['先检查。', '直接结论。'])
    const chainTools = await toolEvents(chain.agent)
    expect(chainTools.calls).toHaveLength(2)
    expect(chainTools.results).toHaveLength(2)
  })

  it('writes real Codex child transcripts into their own read-only sessions and keeps them out of the parent', { timeout: TIMEOUT }, async () => {
    const { ctx, create } = await rig()
    const { agent } = await create('codex-team-sessions')
    await send(agent, 'delegate-team')
    const first = ctx.harness.processStatus(agent.id)!
    const rows = first.subagents ?? []
    expect(rows.map(child => ({ id: child.id, status: child.status }))).toEqual([
      { id: 'gamma', status: 'running' }, { id: 'alpha', status: 'completed' }, { id: 'beta', status: 'completed' },
    ])
    const ids = Object.fromEntries(rows.map(child => [child.id, child.sessionId]))
    const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
    for (const id of Object.values(ids)) expect(id).toMatch(UUID)
    expect(new Set(Object.values(ids)).size).toBe(3)
    const sessionOf = (name: string) => ctx.sessions.get(brandString<SessionId>(ids[name]!))
    const logOf = async (name: string) => await sessionOf(name)!.readEvents()
    const messagesOf = (events: Awaited<ReturnType<typeof logOf>>) => events
      .filter(event => event.type === 'user/message' || event.type === 'assistant/message')
      .flatMap(event => {
        const data = event.data as { message?: { role?: string, content?: Array<Record<string, unknown>> }, role?: string, content?: Array<Record<string, unknown>> }
        // assistant/message wraps the message under `message`; user/message is the message itself.
        const message = data.message ?? (event.type === 'user/message' ? { role: data.role, content: data.content } : undefined)
        return message === undefined ? [] : [message]
      })
    const userTexts = (events: Awaited<ReturnType<typeof logOf>>) => messagesOf(events)
      .filter(message => message.role === 'user')
      .map(message => (message.content ?? []).filter(block => block.type === 'text').map(block => String(block.text)).join(''))
    const assistantText = (events: Awaited<ReturnType<typeof logOf>>) => messagesOf(events)
      .filter(message => message.role === 'assistant')
      .map(message => (message.content ?? []).filter(block => block.type === 'text').map(block => String(block.text)).join('')).join('\n')
    const assistantReasoning = (events: Awaited<ReturnType<typeof logOf>>) => messagesOf(events)
      .flatMap(message => (message.content ?? []).filter(block => block.type === 'reasoning').map(block => String(block.text)))

    // The bridge ingests events asynchronously; wait until both parallel children finished their tools.
    await vi.waitFor(async () => {
      expect((await logOf('alpha')).filter(event => event.type === 'tool/result')).toHaveLength(3)
      expect((await logOf('beta')).filter(event => event.type === 'tool/result')).toHaveLength(3)
      expect((await logOf('gamma')).some(event => event.type === 'user/message')).toBe(true)
    }, { timeout: 10_000, interval: 20 })
    const [alpha, beta, gamma] = [await logOf('alpha'), await logOf('beta'), await logOf('gamma')]
    // Each child is a real native conversation: its own prompt, reasoning, commentary and final answer.
    expect(userTexts(alpha)).toEqual(['PRIVATE_TEAM_PROMPT'])
    expect(userTexts(beta)).toEqual(['PRIVATE_TEAM_PROMPT'])
    expect(userTexts(gamma)).toEqual(['PRIVATE_TEAM_PROMPT'])
    expect(assistantReasoning(alpha)).toEqual(['PRIVATE_ALPHA_THOUGHT STILL_THINKING'])
    expect(assistantReasoning(beta)).toEqual(['PRIVATE_BETA_THOUGHT'])
    expect(assistantText(alpha)).toContain('PRIVATE_ALPHA_NOTE CHECKING')
    expect(assistantText(beta)).toContain('PRIVATE_BETA_ANSWER DONE')
    // Child text without tool work stays buffered by the host until its turn closes.
    expect(assistantText(gamma)).toBe('')
    expect(assistantText(alpha).split('PRIVATE_ALPHA_NOTE ')).toHaveLength(2)
    expect(assistantText(beta).split('PRIVATE_BETA_ANSWER ')).toHaveLength(2)
    // Every visible child tool became paired harness_external cards with structured, redacted details.
    const toolCalls = (events: Awaited<ReturnType<typeof logOf>>) => events.filter(event => event.type === 'tool/call')
    expect(toolCalls(alpha)).toHaveLength(3)
    expect(toolCalls(beta)).toHaveLength(3)
    expect(toolCalls(gamma)).toHaveLength(0)
    for (const call of [...toolCalls(alpha), ...toolCalls(beta)]) expect(call.data).toMatchObject({ name: 'harness_external' })
    const resultTexts = (events: Awaited<ReturnType<typeof logOf>>) => events
      .filter(event => event.type === 'tool/result')
      .map(event => { const data = event.data as { message?: { content?: Array<{ text?: string }> } }; return data.message?.content?.[0]?.text ?? '' })
    expect(resultTexts(alpha).join('\n')).toContain('PRIVATE_ALPHA_TOOL_OUTPUT')
    expect(resultTexts(beta).join('\n')).toContain('PRIVATE_BETA_MCP_OUTPUT')
    expect(resultTexts(beta).join('\n')).toContain('PRIVATE_BETA_DYNAMIC_OUTPUT')
    expect(JSON.stringify(beta)).toContain('PRIVATE_BETA_IMAGE.png')
    // Completed turns are not terminal: none of the children has ended yet.
    for (const events of [alpha, beta, gamma]) expect(events.filter(event => event.type === 'turn/end')).toHaveLength(0)

    await send(agent, 'settle-team')
    await vi.waitFor(async () => {
      expect((await logOf('alpha')).filter(event => event.type === 'turn/end')).toHaveLength(2)
      expect((await logOf('beta')).filter(event => event.type === 'turn/end')).toHaveLength(1)
      expect((await logOf('gamma')).filter(event => event.type === 'turn/end')).toHaveLength(1)
    }, { timeout: 10_000, interval: 20 })
    const [alphaEnd, betaEnd, gammaEnd] = [await logOf('alpha'), await logOf('beta'), await logOf('gamma')]
    const ends = (events: Awaited<ReturnType<typeof logOf>>) => events.filter(event => event.type === 'turn/end').map(event => event.data)
    expect(ends(alphaEnd)).toMatchObject([{ reason: { kind: 'completed' } }, { reason: { kind: 'completed' } }])
    expect(ends(betaEnd)).toMatchObject([{ reason: { kind: 'error' } }])
    expect(ends(gammaEnd)).toMatchObject([{ reason: { kind: 'aborted' } }])
    expect(userTexts(alphaEnd)).toEqual(['PRIVATE_TEAM_PROMPT', 'PRIVATE_ALPHA_FOLLOWUP'])
    expect(userTexts(betaEnd)).toEqual(['PRIVATE_TEAM_PROMPT'])
    expect(userTexts(gammaEnd)).toEqual(['PRIVATE_TEAM_PROMPT'])
    expect(assistantText(alphaEnd)).toContain('PRIVATE_ALPHA_SECOND_ANSWER')
    expect(assistantReasoning(alphaEnd)).toContain('PRIVATE_ALPHA_SECOND_THOUGHT')
    for (const fragment of ['PRIVATE_GAMMA_SILENT_COMMENTARY', 'PRIVATE_GAMMA_PARTIAL', 'PRIVATE_GAMMA_UNPHASED']) {
      expect(assistantText(gammaEnd).split(fragment)).toHaveLength(2)
    }
    // Child logs are isolated from each other, from non-children, and from late events after the end.
    const jsonAlpha = JSON.stringify(alphaEnd)
    const jsonBeta = JSON.stringify(betaEnd)
    const jsonGamma = JSON.stringify(gammaEnd)
    for (const foreign of ['PRIVATE_BETA_', 'PRIVATE_GAMMA_', 'PRIVATE_OUTSIDER', 'PRIVATE_GRANDCHILD', 'PRIVATE_ALPHA_LATE', 'PRIVATE_ALPHA_RAW']) expect(jsonAlpha).not.toContain(foreign)
    for (const foreign of ['PRIVATE_ALPHA_', 'PRIVATE_GAMMA_', 'PRIVATE_OUTSIDER', 'PRIVATE_GRANDCHILD', 'PRIVATE_BETA_LATE', 'PRIVATE_BETA_RAW_REASONING']) expect(jsonBeta).not.toContain(foreign)
    for (const foreign of ['PRIVATE_ALPHA_', 'PRIVATE_BETA_', 'PRIVATE_OUTSIDER', 'PRIVATE_GRANDCHILD', 'PRIVATE_GAMMA_LATE']) expect(jsonGamma).not.toContain(foreign)
    expect(jsonAlpha).toContain('PRIVATE_ALPHA_SECOND_ANSWER')
    expect(jsonBeta).toContain('PRIVATE_BETA_MCP_OUTPUT')
    expect(jsonGamma).toContain('PRIVATE_GAMMA_UNPHASED')
    // The parent keeps only its own answers; its log, tools and public status never carry child bodies.
    expect(texts(agent)).toEqual(['fresh:delegate-team', 'fresh:settle-team'])
    expect(await toolEvents(agent)).toEqual({ calls: [], results: [] })
    const parentJson = JSON.stringify((await agent.session.readEvents()).map(event => event.data))
    expect(parentJson).not.toContain('PRIVATE_')
    expect(JSON.stringify(ctx.harness.processStatus(agent.id))).not.toContain('PRIVATE_')
    // Repeated status polls neither duplicate nor reopen a finished child transcript.
    const counts = [alphaEnd.length, betaEnd.length, gammaEnd.length]
    for (let attempt = 0; attempt < 5; attempt += 1) ctx.harness.processStatus(agent.id)
    expect([(await logOf('alpha')).length, (await logOf('beta')).length, (await logOf('gamma')).length]).toEqual(counts)
  })


  it('reopens the same read-only child session for a follow-up after its completed flight ended', { timeout: TIMEOUT }, async () => {
    const { ctx, create } = await rig()
    const { agent } = await create('codex-recycle-sessions')
    await send(agent, 'recycle-team')
    const status = () => ctx.harness.processStatus(agent.id)!
    let childSessionId = ''
    await vi.waitFor(async () => {
      const rows = status().subagents ?? []
      expect(rows).toHaveLength(1)
      expect(rows[0]).toMatchObject({ id: 'rec', name: 'Rae', role: 'worker', model: 'gpt-5-codex', status: 'completed', tokens: 80, background: true })
      childSessionId = rows[0]!.sessionId
      const log = await ctx.sessions.get(brandString<SessionId>(childSessionId))!.readEvents()
      expect(log.filter(event => event.type === 'turn/end')).toHaveLength(2)
      expect(JSON.stringify(log)).toContain('PRIVATE_RECYCLE_SECOND_ANSWER')
      expect(log.filter(event => event.type === 'tool/result')).toHaveLength(1)
    }, { timeout: 10_000, interval: 20 })
    const child = ctx.sessions.get(brandString<SessionId>(childSessionId))!
    const events = await child.readEvents()
    // Both flights live in the one deterministic native child session and each produced a completed turn.
    expect(child.id).toBe(childSessionId)
    expect(events.filter(event => event.type === 'turn/start')).toHaveLength(2)
    expect(events.filter(event => event.type === 'turn/end').map(event => event.data)).toMatchObject([
      { reason: { kind: 'completed' } }, { reason: { kind: 'completed' } },
    ])
    const messages = events
      .filter(event => event.type === 'user/message' || event.type === 'assistant/message')
      .map(event => {
        const data = event.data as { message?: { role?: string, content?: Array<Record<string, unknown>> } }
        return data.message ?? (data as unknown as { role?: string, content?: Array<Record<string, unknown>> })
      })
    const textOf = (role: string) => messages
      .filter(message => message.role === role)
      .map(message => (message.content ?? []).filter(block => block.type === 'text').map(block => String(block.text)).join('')).join('' + String.fromCharCode(10))
    expect(textOf('user')).toBe(['PRIVATE_RECYCLE_PROMPT', 'PRIVATE_RECYCLE_FOLLOWUP'].join(String.fromCharCode(10)))
    expect(textOf('assistant')).toContain('PRIVATE_RECYCLE_FIRST_ANSWER')
    expect(textOf('assistant')).toContain('PRIVATE_RECYCLE_COMMENTARY')
    expect(textOf('assistant')).toContain('PRIVATE_RECYCLE_SECOND_ANSWER')
    const reasoning = messages.flatMap(message => (message.content ?? []).filter(block => block.type === 'reasoning').map(block => String(block.text))).join('' + String.fromCharCode(10))
    expect(reasoning).toContain('PRIVATE_RECYCLE_SECOND_THOUGHT')
    const calls = events.filter(event => event.type === 'tool/call')
    const results = events.filter(event => event.type === 'tool/result')
    expect(calls).toHaveLength(1)
    expect(calls[0]!.data).toMatchObject({ name: 'harness_external' })
    expect(JSON.stringify(results[0])).toContain('PRIVATE_RECYCLE_TOOL_OUTPUT')
    // The native tool card inside the child retains its real arguments (the parent never sees them).
    expect(JSON.stringify(calls[0])).toContain('PRIVATE_RECYCLE_CMD')
    expect(JSON.stringify(calls[0])).toContain('D:/repo')
    // Stale old-turn events, raw reasoning and everything after permanent closure never enter either turn.
    for (const forbidden of ['PRIVATE_RECYCLE_STALE_DELTA', 'PRIVATE_RECYCLE_STALE_CMD', 'PRIVATE_RECYCLE_SECOND_RAW', 'PRIVATE_RECYCLE_LATE', 'PRIVATE_RECYCLE_THIRD']) {
      expect(JSON.stringify(events)).not.toContain(forbidden)
    }
    // The parent keeps only its own answer; public status stays coarse and does not reopen on repeated polls.
    expect(texts(agent)).toEqual(['fresh:recycle-team'])
    expect(await toolEvents(agent)).toEqual({ calls: [], results: [] })
    expect(JSON.stringify((await agent.session.readEvents()).map(event => event.data))).not.toContain('PRIVATE_')
    expect(JSON.stringify(status())).not.toMatch(/PRIVATE_|npm test|D:\/repo/u)
    const count = events.length
    for (let attempt = 0; attempt < 5; attempt += 1) {
      expect(status().subagents).toHaveLength(1)
      expect(status().subagents![0]!.sessionId).toBe(childSessionId)
    }
    expect((await child.readEvents()).length).toBe(count)
  })
  it('attaches structured tool facts for Codex-native tools without leaking collaboration prompts', { timeout: TIMEOUT }, async () => {
    const { ctx, create } = await rig()
    const { agent } = await create('codex-tool-details')
    await send(agent, 'tool-details')
    const { calls, results } = await toolEvents(agent)
    expect(calls).toHaveLength(8)
    expect(results).toHaveLength(8)
    const args = calls.map(call => JSON.parse(call.arguments ?? '{}') as Record<string, unknown>)
    expect(args.map(entry => entry.tool)).toEqual([
      'commandExecution', 'commandExecution', 'fileChange', 'github.search', 'github.create_issue', 'lookup', 'webSearch', 'imageView',
    ])
    expect(args[0]).toMatchObject({
      action: '执行命令', kind: 'execute', tool: 'commandExecution', input: { command: 'npm test -- --run', cwd: 'D:/repo' },
    })
    expect(args[1]).toMatchObject({
      action: '执行命令', kind: 'execute', tool: 'commandExecution', input: { command: 'exit 7', cwd: 'D:/repo' },
    })
    expect(args[2]).toMatchObject({ action: '修改文件', kind: 'edit', tool: 'fileChange' })
    expect(args[3]).toMatchObject({
      action: 'github.search', kind: 'mcp', tool: 'github.search',
      input: { server: 'github', tool: 'search', arguments: { query: 'codex' } },
    })
    expect(args[5]).toMatchObject({ action: 'lookup', kind: 'tool', tool: 'lookup', input: { tool: 'lookup', arguments: { id: 1 } } })
    expect(args[6]).toMatchObject({ action: '搜索网页', kind: 'search', tool: 'webSearch', input: { query: 'dsh harness' } })
    expect(args[7]).toMatchObject({ action: '查看图片', kind: 'read', tool: 'imageView', input: { path: 'C:/tmp/shot.png' } })
    expect(JSON.stringify(args[2])).not.toContain('@@')
    const details = results.map(result => result.meta?.harnessExternal?.detail ?? {})
    expect(details[0]).toMatchObject({
      name: 'commandExecution', input: { command: 'npm test -- --run', cwd: 'D:/repo' }, output: 'all good\n', exitCode: 0,
    })
    expect(details[0]).not.toHaveProperty('error')
    expect(results[0]?.message).toMatchObject({ isError: false, content: [{ type: 'text', text: 'all good\n' }] })
    expect(details[1]).toMatchObject({
      name: 'commandExecution', input: { command: 'exit 7', cwd: 'D:/repo' }, output: 'boom\n', exitCode: 7, error: 'boom',
    })
    expect(results[1]?.message).toMatchObject({ isError: true, content: [{ type: 'text', text: 'boom\n' }] })
    expect(details[2]).toMatchObject({
      name: 'fileChange',
      input: { changes: [
        { path: 'src/added.ts', kind: 'add' },
        { path: 'src/updated.ts', kind: 'update', movePath: 'src/moved.ts' },
        { path: 'src/removed.ts', kind: 'delete' },
      ] },
      diffs: [
        { path: 'src/added.ts', oldText: null, newText: 'export const a = 1\nexport const b = 2' },
        { path: 'src/updated.ts', oldText: 'const a = 1\nconst b = 2\nexport { a, b }', newText: 'const a = 1\nconst b = 3\nexport { a, b }' },
        { path: 'src/removed.ts', oldText: 'export const gone = true', newText: '' },
      ],
      locations: [{ path: 'src/added.ts' }, { path: 'src/updated.ts' }, { path: 'src/removed.ts' }],
    })
    const fileRaw = details[2]?.rawOutput as { changes?: Array<{ diff?: string }> } | undefined
    expect(fileRaw?.changes?.[1]?.diff).toContain('-const b = 2')
    expect(JSON.stringify(details[2]?.input)).not.toContain('@@')
    expect(details[3]).toMatchObject({
      name: 'github.search',
      input: { server: 'github', tool: 'search', arguments: { query: 'codex' } },
      rawOutput: { result: { content: [{ type: 'text', text: 'found' }] }, durationMs: 42, status: 'completed' },
    })
    expect(String(details[3]?.output)).toContain('found')
    expect(details[3]).not.toHaveProperty('error')
    expect(details[4]).toMatchObject({
      name: 'github.create_issue', input: { server: 'github', tool: 'create_issue', arguments: { title: 'x' } },
      output: 'permission denied', error: 'permission denied',
      rawOutput: { error: { message: 'permission denied' }, durationMs: 9, status: 'failed' },
    })
    expect(results[4]?.message).toMatchObject({ isError: true, content: [{ type: 'text', text: 'permission denied' }] })
    expect(details[5]).toMatchObject({
      name: 'lookup', input: { tool: 'lookup', arguments: { id: 1 } }, output: 'dynamic result',
      rawOutput: { success: true, durationMs: 5, status: 'completed', contentItems: [{ type: 'inputText', text: 'dynamic result' }] },
    })
    expect(details[6]).toMatchObject({
      name: 'webSearch', input: { query: 'dsh harness', action: { type: 'search', query: 'dsh harness' } }, description: 'dsh harness',
    })
    expect(details[7]).toMatchObject({
      name: 'imageView', input: { path: 'C:/tmp/shot.png' }, locations: [{ path: 'C:/tmp/shot.png' }],
    })
    expect(JSON.stringify(calls)).not.toContain('collab-private')
    expect(JSON.stringify(calls)).not.toContain('private child instructions')
    expect(JSON.stringify(results)).not.toContain('private child instructions')
    const tools = ctx.harness.processStatus(agent.id)?.tools ?? []
    expect(tools.find(tool => tool.id === 'cmd-1')).toMatchObject({
      title: '执行命令', kind: 'execute', name: 'commandExecution', status: 'completed', exitCode: 0,
      summary: 'npm test -- --run', outputPreview: 'all good\n',
    })
    expect(tools.find(tool => tool.id === 'cmd-2')).toMatchObject({ status: 'failed', exitCode: 7, error: 'boom' })
    expect(tools.find(tool => tool.id === 'mcp-1')).toMatchObject({ title: 'github.search', kind: 'mcp', name: 'github.search', status: 'completed' })
  })

  it('keeps Codex dsh loopback MCP calls native while still reporting their detail', { timeout: TIMEOUT }, async () => {
    const { ctx, create } = await rig()
    const ask = vi.fn(async ({ questions }: { questions: { id: string }[] }) => ({
      answers: questions.map(question => ({ id: question.id, selected: [question.id === 'color' ? '绿' : '3'] })),
    }))
    ctx.provide('userQuestions' as never, { ask } as never)
    const { agent } = await create('codex-dsh-loopback')
    await send(agent, 'ask-user')
    expect(texts(agent).at(-1)).toBe('fresh:ask-user:绿')
    const { calls, results } = await toolEvents(agent)
    expect(calls.filter(call => call.name === 'harness_external')).toHaveLength(0)
    expect(results).toHaveLength(0)
    const tool = ctx.harness.processStatus(agent.id)?.tools?.find(entry => entry.id === 'test-mcp')
    expect(tool).toMatchObject({ title: 'dsh.memory', kind: 'mcp', name: 'dsh.memory', status: 'completed', summary: 'dsh.memory' })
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
    expect((await agent.session.readEvents()).filter(event => String(event.type) === 'plugin:harness/delivered')).toHaveLength(2)
  })

  it('keeps the final message after a streamed item and ignores a stale completion', async () => {
    const { create } = await rig()
    const { agent } = await create('codex-mixed')
    await send(agent, 'mixed')
    expect(texts(agent)).toEqual(['partial fresh:mixed'])
    expect(await lastTurnEnd(agent)).toMatchObject({ reason: { kind: 'completed' } })
  })

  it('keeps streamed Codex commentary visible as text, recovers silent commentary once and never emits it as reasoning', async () => {
    const { create } = await rig()
    const { agent } = await create('codex-commentary')
    await send(agent, 'commentary')
    expect(texts(agent)).toEqual(['先检查。再修改。静默旁白。最终答复。'])
    const visible = agent.session.deriveMessages()
      .filter((message): message is Extract<Message, { role: 'assistant' }> => message.role === 'assistant')
      .flatMap(message => message.content.flatMap(block => block.type === 'reasoning' || block.type === 'text'
        ? [{ type: block.type, text: block.text }] : []))
    // Commentary is visible progress narration: streamed asides land once, a commentary item
    // that settles without deltas is recovered once as text, and none of it is folded into
    // reasoning. The final answer is ordinary answer text; the host joins adjacent text rows.
    expect(visible).toEqual([
      { type: 'text', text: '先检查。再修改。静默旁白。最终答复。' },
    ])
    expect(await lastTurnEnd(agent)).toMatchObject({ reason: { kind: 'completed' } })
  })

  it('keeps partial answers visible as text until the final answer completes the turn', async () => {
    const { create } = await rig()
    const { agent } = await create('codex-partial')
    await send(agent, 'partial')
    // Providers emit phases inconsistently; a partial answer is real answer content and
    // must survive an interrupted turn, so it never collapses into reasoning. The host
    // joins adjacent text rows, so both answers land in one visible text block.
    expect(texts(agent)).toEqual(['部分答复。最终答复。'])
    const visible = agent.session.deriveMessages()
      .filter((message): message is Extract<Message, { role: 'assistant' }> => message.role === 'assistant')
      .flatMap(message => message.content.flatMap(block => block.type === 'reasoning' || block.type === 'text'
        ? [{ type: block.type, text: block.text }] : []))
    expect(visible).toEqual([{ type: 'text', text: '部分答复。最终答复。' }])
    expect(await lastTurnEnd(agent)).toMatchObject({ reason: { kind: 'completed' } })
  })

  it('records only the last valid prompt, disjoint from cache hits, even before the start reply', async () => {
    const { ctx, create } = await rig()
    const { agent } = await create('codex-usage')
    await send(agent, 'usage')
    // Context occupancy is the raw prompt (3600 + 2300 + 100); the 255 output is not context yet.
    expect(ctx.harness.processStatus(agent.id)).toMatchObject({ contextWindow: 128_000, contextUsed: 6000 })
    const settled = (await agent.session.readEvents()).find(event => event.type === 'assistant/message')
    expect(settled?.data.usage).toEqual({
      inputTokens: 3600, outputTokens: 255, cacheReadTokens: 2300, cacheWriteTokens: 100,
      reasoningTokens: 70, totalTokens: 6255,
    })
    const overview = await Reflect.get(ctx.harness, 'operate').call(ctx.harness, 'overview', { sessionId: agent.id }, new AbortController().signal)
    expect(overview.metrics[0]).toMatchObject({ input: 11000, output: 510 })
  })

  it('streams reasoning summaries as native reasoning blocks without duplicating raw or completed copies', async () => {
    const { create } = await rig()
    const { agent } = await create('codex-reasoning')
    await send(agent, 'reasoning')
    await send(agent, 'reasoning-fallback')
    expect(texts(agent)).toEqual(['fresh:reasoning', 'fresh:reasoning-fallback'])
    const reasoning = agent.session.deriveMessages()
      .filter((message): message is Extract<Message, { role: 'assistant' }> => message.role === 'assistant')
      .flatMap(message => message.content.flatMap(block => block.type === 'reasoning' ? [block.text] : []))
    expect(reasoning).toEqual(['先检查。再回答。', '原始推理'])
  })

  it('accepts a command when the harness policy allows it', { timeout: TIMEOUT }, async () => {
    const { create } = await rig({ permission: { presets: {}, fallback: 'allow' } })
    const { agent } = await create('codex-permission')
    await send(agent, 'needs-permission')
    expect(texts(agent)).toEqual(['fresh:needs-permission:accept'])
  })

  it('routes Codex-tagged MCP approval elicitations through the session permission policy', { timeout: TIMEOUT }, async () => {
    const allowed = await rig({ permission: { presets: {}, fallback: 'allow' } })
    const { agent } = await allowed.create('codex-mcp-approved')
    await send(agent, 'mcp-approval')
    expect(texts(agent)).toEqual(['fresh:mcp-approval:accept:{}'])
    const denied = await rig({ permission: { presets: {}, fallback: 'reject' } })
    const blocked = await denied.create('codex-mcp-denied')
    await send(blocked.agent, 'mcp-approval')
    expect(texts(blocked.agent)).toEqual(['fresh:mcp-approval:decline:null'])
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

  it('rebuilds a lost Codex thread with local history before sending the current message', { timeout: TIMEOUT }, async () => {
    const { ctx, create } = await rig({ resume: 'fail' })
    const handle = await create('codex-lost')
    await send(handle.agent, 'first')
    await handle.dispose()
    const resumed = await ctx.agents.resume({
      resumeSessionId: brandString<SessionId>('codex-lost'),
      setup: async (agentCtx: Context) => { await ctx.agentPresets.mount(agentCtx, 'harness-mock') },
    })
    await send(resumed.agent, 'second')
    expect(await lastTurnEnd(resumed.agent)).toMatchObject({ reason: { kind: 'completed' } })
    const reply = texts(resumed.agent).at(-1)
    expect(reply).toContain('"role":"user","text":"first"')
    expect(reply).toContain('历史结束。 second')
  })
})
