import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setImmediate as tick } from 'node:timers/promises'
import { Context } from '@deepseek-ai/cordis'
import Group from '@deepseek-ai/cordis-plugin-group'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Agent } from '@deepseek-ai/dsh-agent'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import AgentPresets from '@deepseek-ai/dsh-agent-preset-registry'
import { brandString } from '@deepseek-ai/dsh-brand'
import { createUserMessage, LlmAdapter } from '@deepseek-ai/dsh-llm'
import type { ContentBlock, GenerateOptions, LlmModelInfo, LlmProviderInfo, Message, ReasoningEffortId, StreamChunk } from '@deepseek-ai/dsh-llm'
import type { SessionEvent, SessionId } from '@deepseek-ai/dsh-session'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import * as Sessions from '@deepseek-ai/dsh-session-persistence-jsonl'
import * as Spawn from '@deepseek-ai/dsh-subagent-spawn-in-process'
import Subagents from '@deepseek-ai/dsh-subagent'
import { collaborate } from '../src/collaborate.ts'
import HarnessService from '../src/index.ts'
import type { Config } from '../src/index.ts'
import type { HarnessEngine, HarnessEngineConversation, HarnessEngineImage, HarnessEngineOpenRequest, HarnessPermissionPolicy } from '../src/types.ts'

declare module '@deepseek-ai/dsh-llm/types' {
  interface LlmRequestPurposeMap {
    'harness-test': true
  }
}

/** Native routes `alpha` and `beta`, answering with their route and the latest user text. */
class EchoAdapter extends LlmAdapter {
  readonly requests: GenerateOptions[] = []

  override providerInfo(provider: string): LlmProviderInfo {
    return { id: provider, name: provider }
  }

  override listModels(provider: string): Promise<readonly LlmModelInfo[]> {
    return Promise.resolve([{ provider, id: 'a', name: 'A' }, { provider, id: 'b', name: 'B' }])
  }

  // oxlint-disable-next-line typescript/require-await -- the adapter contract is an AsyncIterable; the echo needs no await
  override async * stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    this.requests.push(options)
    const last = options.messages.findLast(message => message.role === 'user' && message.source?.kind === 'user')
    const text = `${options.provider}/${options.model}: ${last === undefined ? '' : textOf(last.content)}`
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'text-delta', index: 0, text }
    yield { type: 'block-end', index: 0, block: { type: 'text', text } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

function textOf(content: readonly { readonly type: string; readonly text?: string }[]): string {
  return content.flatMap(block => block.type === 'text' && block.text !== undefined ? [block.text] : []).join('')
}

/** What the fake engine observed. */
interface EngineLog {
  invoke?: (url: string) => Promise<void>
  failTurn?: boolean
  loseSession?: boolean
  leaveToolOpen?: boolean
  /** Emit structured external tool detail plus one bridged native tool call. */
  richTools?: boolean
  /** Emit two internal model-request steps with fixed timing and usage. */
  steps?: boolean
  /** Await this gate after the steps are emitted and before the turn settles. */
  holdSteps?: Promise<void>
  readonly opens: HarnessEngineOpenRequest[]
  readonly turns: string[][]
  readonly images: HarnessEngineImage[][]
  readonly aborted: boolean[]
  readonly conversations: HarnessEngineConversation[]
  readonly decisions?: string[]
  closes?: number
  probePermission?: { readonly toolName: string; readonly title: string; readonly before?: Promise<void> }
}

/** An engine whose conversations echo each turn's input and report one tool call. */
function fakeEngine(log: EngineLog, options: { hang?: boolean; auxiliary?: boolean; permission?: HarnessPermissionPolicy } = {}): HarnessEngine {
  return {
    ...options.auxiliary === false ? {} : { auxiliaryRoute: { provider: 'alpha', model: 'a' } },
    id: 'fake',
    displayName: 'Fake Engine',
    preset: 'harness-fake',
    routes: {
      fake: {
        displayName: 'Fake',
        models: [
          { id: 'm1', name: 'M1', efforts: ['max'], defaultEffort: 'max' },
          { id: 'm2', name: 'M2', contextWindow: 256_000 },
          { id: 'm3', name: 'M3', inputModalities: ['text', 'image'] },
        ],
        env: {},
        credentialEnv: {},
      },
    },
    defaultModel: { provider: 'fake', model: 'm1' },
    permission: options.permission ?? { presets: {}, fallback: 'reject' },
    idleTimeoutMs: 60_000,
    open: (request) => {
      log.opens.push(request)
      if (log.loseSession && request.resume) throw Object.assign(new Error('lost'), { code: 'HARNESS_ENGINE_SESSION_LOST' })
      const ended = Promise.withResolvers<void>()
      const conversation: HarnessEngineConversation = {
        externalSessionId: request.resume?.externalSessionId ?? `conversation-${log.opens.length}`,
        closed: ended.promise,
        close: () => {
          log.closes = (log.closes ?? 0) + 1
          ended.resolve()
          return Promise.resolve()
        },
        turn: async (turn) => {
          log.turns.push([...turn.text])
          log.images.push([...turn.images])
          turn.delivered()
          if (log.probePermission) {
            if (log.probePermission.before !== undefined) await log.probePermission.before
            const decision = await turn.decide({ toolName: log.probePermission.toolName, title: log.probePermission.title })
            if (log.decisions === undefined) log.decisions = []
            log.decisions.push(decision)
            if (!turn.signal.aborted) turn.emit({ kind: 'text', text: `decision:${decision}` })
            return { kind: 'completed' }
          }
          if (log.invoke) {
            await log.invoke(request.mcpServers![0]!.url)
            turn.emit({ kind: 'text', text: 'done' })
            return { kind: 'completed' as const }
          }
          if (log.failTurn) return { kind: 'failed', code: 'HARNESS_ENGINE_TURN_FAILED', message: 'failed' }
          if (log.leaveToolOpen) {
            turn.emit({ kind: 'tool', callId: 'open-1', title: 'Long command', toolKind: 'execute', status: 'in_progress' })
            turn.emit({ kind: 'tool', callId: 'open-1', title: 'Long command', toolKind: 'execute', status: 'in_progress' })
            return { kind: 'cancelled' }
          }
          if (log.richTools) {
            turn.emit({ kind: 'tool', callId: 'exec-1', title: 'Run tests', toolKind: 'execute', status: 'in_progress', detail: { name: 'bash', description: 'Run tests', input: { command: 'npm test', cwd: 'D:/repo' } } })
            turn.emit({ kind: 'tool', callId: 'exec-1', title: 'Run tests', toolKind: 'execute', status: 'completed', detail: { name: 'bash', input: { command: 'npm test', cwd: 'D:/repo' }, output: 'all good', rawOutput: { stdout: 'all good' }, exitCode: 0 } })
            // A late non-terminal update for the settled call must be ignored by live status and the closed card.
            turn.emit({ kind: 'tool', callId: 'exec-1', title: 'Run tests', toolKind: 'execute', status: 'in_progress', detail: { name: 'bash', output: 'late noise', exitCode: 9 } })
            turn.emit({ kind: 'tool', callId: 'edit-1', title: 'Edit file', toolKind: 'edit', status: 'completed', detail: { name: 'edit', description: 'src/a.ts', input: { file_path: 'src/a.ts', old_string: 'a', new_string: 'b' }, diffs: [{ path: 'src/a.ts', oldText: 'a', newText: 'b' }], locations: [{ path: 'src/a.ts', line: 1 }] } })
            turn.emit({ kind: 'tool', callId: 'dsh-native', title: 'mcp__dsh__bash', toolKind: 'execute', status: 'completed', detail: { name: 'bash', input: { command: 'echo native' }, output: 'native' } })
            turn.emit({ kind: 'text', text: `engine:${request.model}:${turn.text.join('|')}` })
            return { kind: 'completed' }
          }
          turn.emit({ kind: 'tool', callId: 'call-1', title: 'Read file', toolKind: 'read', status: 'pending' })
          turn.emit({ kind: 'tool', callId: 'call-1', title: '', toolKind: 'read', status: 'completed' })
          if (log.steps === true) {
            const now = Date.now()
            turn.emit({
              kind: 'step', startedAt: now - 100, firstTokenAt: now - 60, completedAt: now - 20,
              usage: { inputTokens: 10, outputTokens: 5, cacheReadTokens: 20, cacheWriteTokens: 2, totalTokens: 37 },
            })
            turn.emit({
              kind: 'step', startedAt: now - 20, firstTokenAt: now - 5, completedAt: now,
              usage: { inputTokens: 4, outputTokens: 8, cacheReadTokens: 30, cacheWriteTokens: 1, totalTokens: 43 },
            })
            if (log.holdSteps !== undefined) await log.holdSteps
          }
          turn.emit({ kind: 'text', text: `engine:${request.model}:${turn.text.join('|')}` })
          if (options.hang === true) {
            // A turn that only ends when the caller cancels it.
            return await new Promise((resolve) => {
              turn.signal.addEventListener('abort', () => {
                log.aborted.push(true)
                resolve({ kind: 'cancelled' })
              }, { once: true })
            })
          }
          return { kind: 'completed' }
        },
      }
      log.conversations.push(conversation)
      return Promise.resolve(conversation)
    },
  }
}

/** One durable image reference with the bytes the fake attachment store returns. */
const IMAGE_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47])

function imageBlock(): { type: 'image', attachment: { attachmentId: never, mediaType: 'image/png', bytes: number, width: number, height: number, name?: string } } {
  return {
    type: 'image',
    attachment: {
      attachmentId: brandString<never>('sha256:0123456789abcdef'),
      mediaType: 'image/png',
      bytes: IMAGE_BYTES.length,
      width: 2,
      height: 2,
      name: 'shot.png',
    },
  }
}

/** The two attachment reads an engine route uses, answered without a stored object. */
function fakeAttachments(): { imageHostPath: () => string | undefined, readImageRequest: (ref: { mediaType: string, width: number, height: number }) => Promise<{ data: Uint8Array, mediaType: string, width: number, height: number }> } {
  return {
    imageHostPath: () => undefined,
    readImageRequest: ref => Promise.resolve({ data: IMAGE_BYTES, mediaType: ref.mediaType, width: ref.width, height: ref.height }),
  }
}

interface Harness {
  readonly ctx: Context
  readonly log: EngineLog
  readonly engine: { dispose(): Promise<void> }
  readonly nativeRequests: GenerateOptions[]
}

const contexts: Context[] = []
const directories: string[] = []

afterEach(async () => {
  for (const ctx of contexts.splice(0)) await ctx.fiber.dispose()
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true })
})

async function harness(options: { config?: Config; presets?: readonly string[]; attachments?: boolean; hang?: boolean; children?: boolean; auxiliary?: boolean; native?: boolean; permission?: HarnessPermissionPolicy } = {}): Promise<Harness> {
  const ctx = new Context()
  contexts.push(ctx)
  ctx.baseUrl = new URL('./', import.meta.url).href
  await ctx.plugin(Loader)
  ctx.loader.builtins.group = Group
  await mountAgentLoopTestDependencies(ctx, { workingDirectory: !!options.children })
  if (options.children) {
    const root = mkdtempSync(join(tmpdir(), 'dsh-harness-children-'))
    directories.push(root)
    await ctx.plugin(Sessions, { root, compression: 'none' })
    await ctx.plugin(Subagents)
    await ctx.plugin(Spawn, { providerName: 'spawn' })
  }
  await ctx.plugin(AgentLoop, {})
  await ctx.plugin(AgentPresets, { default: 'standard' })
  for (const id of options.presets ?? ['standard', 'harness-fake']) {
    await ctx.plugin({
      inject: ['agentPresets'],
      async* apply(child: Context) { yield await child.agentPresets.register({ id, plugins: [] }) },
    })
  }
  if (options.attachments === true) ctx.provide('attachments', fakeAttachments())
  await ctx.plugin(HarnessService, options.config ?? {})
  const nativeAdapter = new EchoAdapter()
  if (options.native !== false) ctx.llm.registerAdapter(['alpha', 'beta'], nativeAdapter)
  const log: EngineLog = { opens: [], turns: [], images: [], aborted: [], conversations: [], decisions: [], closes: 0 }
  const engine = ctx.plugin({
    inject: ['harness'],
    apply: (child: Context) => {
      child.harness.registerEngine(fakeEngine(log, { hang: options.hang, auxiliary: options.auxiliary, permission: options.permission }))
    },
  })
  await engine
  return { ctx, log, engine, nativeRequests: nativeAdapter.requests }
}

async function agentOn(ctx: Context, id: string, preset: string, provider: string, model: string): Promise<Agent> {
  const directory = mkdtempSync(join(tmpdir(), 'dsh-harness-'))
  directories.push(directory)
  const handle = await ctx.agents.create({
    sessionId: brandString<SessionId>(id),
    agentOptions: { provider, model },
    meta: { cwd: directory, agentPreset: preset },
    setup: async (agentCtx: Context) => { await ctx.agentPresets.mount(agentCtx, preset) },
  })
  return handle.agent
}

async function send(agent: Agent, text: string): Promise<void> {
  agent.followup(createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } }))
  await agent.whenIdle()
}

async function sendContent(agent: Agent, content: readonly ContentBlock[]): Promise<void> {
  agent.followup(createUserMessage({ content: [...content], source: { kind: 'user' } }))
  await agent.whenIdle()
}

function assistantTexts(agent: Agent): string[] {
  return agent.session.deriveMessages()
    .filter((message): message is Extract<Message, { role: 'assistant' }> => message.role === 'assistant')
    .map(message => textOf(message.content))
    .filter(text => text.length > 0)
}

async function events(agent: Agent, type: string): Promise<SessionEvent[]> {
  return (await agent.session.readEvents()).filter(event => event.type === type)
}

async function streamTurn(ctx: Context, agent: Agent, text: string): Promise<StreamChunk[]> {
  const chunks: StreamChunk[] = []
  for await (const chunk of ctx.llm.stream({
    provider: 'fake', model: 'm1', sessionId: agent.id,
    messages: [createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } })],
  })) chunks.push(chunk)
  return chunks
}

function streamText(chunks: readonly StreamChunk[]): string {
  return chunks.flatMap(chunk => chunk.type === 'text-delta' ? [chunk.text] : []).join('')
}

function provideAnswerMode(ctx: Context, read: (agent: Agent) => unknown): void {
  ctx.provide('answerMode' as never, { effectiveMode: read } as never)
}

async function waitFor(predicate: () => boolean): Promise<void> {
  for (let index = 0; index < 200; index++) {
    if (predicate()) return
    await tick()
  }
  throw new Error('condition was not reached')
}

it('runs DSH spawn children through native and external adapters without rebinding the parent', async () => {
  const { ctx, log } = await harness({ children: true })
  const parent = await agentOn(ctx, 'main-session', 'standard', 'beta', 'b')
  await send(parent, 'original')
  const payload = {
    sessionId: parent.id, mode: 'compare', prompt: 'child work',
    routes: [{ provider: 'alpha', model: 'a' }, { provider: 'fake', model: 'm1' }],
  }
  const rows = await collaborate(ctx, parent, payload, new AbortController().signal, [])
  expect(rows).toMatchObject([
    { model: 'a', status: 'completed', text: expect.stringContaining('alpha/a') },
    { model: 'm1', status: 'completed', text: expect.stringContaining('child work') },
  ])
  expect(log.turns).toHaveLength(1)
  expect(ctx.harness.bindingOf(parent.session)).toMatchObject({ provider: 'beta', model: 'b' })
  expect(assistantTexts(parent)).toEqual(['beta/b: original'])
})

describe('harness binding', () => {
  it('applies saved models and engine defaults to the real adapter, roster and first turn', async () => {
    const { ctx, log } = await harness({ config: { enginePreferences: [{
      id: 'fake', idleTimeoutMs: 45_000, preferred: { provider: 'fake', model: 'extra' },
      models: [
        { provider: 'fake', id: 'm2', name: 'Renamed', contextWindow: 123456 },
        { provider: 'fake', id: 'extra', name: 'Extra', efforts: ['high'], defaultEffort: 'high', inputModalities: ['text', 'image'] },
      ],
    }] } })
    expect((await ctx.llm.listModels('fake')).map(m => m.name)).toEqual(['M1', 'Renamed', 'M3', 'Extra'])
    expect((await ctx.llm.resolveModelInfo('fake', 'm2')).context).toEqual({ contextWindow: 123456 })
    const agent = await agentOn(ctx, 'new-model', 'standard', 'fake', 'extra')
    expect(ctx.sessionProjections.getProjections(agent.session).values.harnessEngines?.engines)
      .toContainEqual(expect.objectContaining({ id: 'fake', model: 'extra', reasoningEffort: 'high' }))
    await send(agent, 'hello')
    expect(log.opens).toHaveLength(1)
    expect(log.opens[0]?.model).toBe('extra')
    expect(ctx.bail('api-session/model-selecting', agent, { provider: 'fake', model: 'm2' })).toBeTruthy()
  })

  it('binds a native session at its first step and keeps the input of a step that names another model', async () => {
    const { ctx } = await harness()
    const agent = await agentOn(ctx, 'native-1', 'standard', 'alpha', 'a')

    await send(agent, 'hello')
    expect(assistantTexts(agent)).toEqual(['alpha/a: hello'])
    expect(ctx.harness.bindingOf(agent.session)).toEqual({ engine: 'deepseek-harness', preset: 'standard', provider: 'alpha', model: 'a' })
    expect(ctx.bail('api-session/model-selecting', agent, { provider: 'alpha', model: 'a' })).toBeUndefined()
    expect(ctx.bail('api-session/model-selecting', agent, { provider: 'beta', model: 'b' }))
      .toEqual({ reason: expect.stringContaining('已锁定为 DeepSeek Harness · alpha/a') })

    expect(() => agent.model.select({ provider: 'beta', model: 'b' })).toThrow('已锁定')
    expect(agent.model.current()).toMatchObject({ provider: 'alpha', model: 'a' })
    await send(agent, 'again')
    expect(assistantTexts(agent)).toEqual(['alpha/a: hello', 'alpha/a: again'])
  })

  it('leaves selection open before the first step', async () => {
    const { ctx } = await harness()
    const agent = await agentOn(ctx, 'blank-1', 'standard', 'alpha', 'a')
    expect(ctx.harness.bindingOf(agent.session)).toBeNull()
    expect(ctx.bail('api-session/model-selecting', agent, { provider: 'beta', model: 'b' })).toBeUndefined()
  })

  it('explicitly locks the current selection before the first step and keeps the existing guards', async () => {
    const { ctx } = await harness()
    const modes = new WeakMap<Agent, boolean>()
    const teams = {
      isEnabled: (agent: Agent) => modes.get(agent) === true,
      async setEnabled(agent: Agent, enabled: boolean) { modes.set(agent, enabled) },
    }
    ctx.provide('agentTeams' as never, teams as never)
    await tick()
    const agent = await agentOn(ctx, 'explicit-native', 'standard', 'alpha', 'a')
    await teams.setEnabled(agent, true)
    expect(ctx.harness.bindingOf(agent.session)).toBeNull()
    const lock = await ctx.harness.lockSelection(agent, { provider: 'alpha', model: 'a' })
    expect(lock).toEqual({ selection: { provider: 'alpha', model: 'a' } })
    expect(ctx.harness.bindingOf(agent.session)).toEqual({
      engine: 'deepseek-harness', preset: 'standard', provider: 'alpha', model: 'a', collaboration: true,
    })
    expect(ctx.sessionProjections.getProjections(agent.session).values.modelSelectionLock).toEqual(lock)
    expect(await ctx.harness.lockSelection(agent)).toEqual(lock)
    expect(await events(agent, 'plugin:harness/bound')).toHaveLength(1)
    // A stale request cannot silently lock another route.
    await expect(ctx.harness.lockSelection(agent, { provider: 'beta', model: 'b' })).rejects.toThrow('invalid')
    expect(() => agent.model.select({ provider: 'beta', model: 'b' })).toThrow('已锁定')
    expect(ctx.bail('api-session/model-selecting', agent, { provider: 'beta', model: 'b' }))
      .toEqual({ reason: expect.stringContaining('已锁定为 DeepSeek Harness · alpha/a') })
    await expect(teams.setEnabled(agent, false)).rejects.toMatchObject({ code: 'HARNESS_CONFIG_LOCKED' })
    expect(teams.isEnabled(agent)).toBe(true)
    await send(agent, 'hello')
    expect(assistantTexts(agent)).toEqual(['alpha/a: hello'])
    expect(ctx.harness.bindingOf(agent.session)?.model).toBe('a')
    expect(await events(agent, 'plugin:harness/bound')).toHaveLength(1)
  })

  it('explicitly locks an external engine route and runs its first turn on that route', async () => {
    const { ctx, log } = await harness()
    const agent = await agentOn(ctx, 'explicit-external', 'standard', 'fake', 'm2')
    const lock = await ctx.harness.lockSelection(agent, { provider: 'fake', model: 'm2' })
    expect(lock).toEqual({ selection: { provider: 'fake', model: 'm2' } })
    expect(ctx.harness.bindingOf(agent.session)).toEqual({
      engine: 'fake', preset: 'standard', provider: 'fake', model: 'm2',
    })
    expect(ctx.sessionProjections.getProjections(agent.session).values.modelSelectionLock).toEqual(lock)
    await send(agent, 'external hello')
    expect(log.opens).toHaveLength(1)
    expect(log.opens[0]?.model).toBe('m2')
    expect(log.turns).toEqual([['external hello']])
    expect(() => agent.model.select({ provider: 'fake', model: 'm1' })).toThrow('已锁定')
    await expect(ctx.harness.lockSelection(agent, { provider: 'fake', model: 'm1' })).rejects.toThrow('invalid')
    expect(await ctx.harness.lockSelection(agent)).toEqual(lock)
    expect(await events(agent, 'plugin:harness/bound')).toHaveLength(1)
  })

  it('dispatches explicit lock with its requested route through the settings operation', async () => {
    const { ctx } = await harness()
    const agent = await agentOn(ctx, 'explicit-rpc', 'standard', 'beta', 'b')
    const operate = (ctx.harness as unknown as {
      operate(method: string, payload: unknown, signal: AbortSignal): Promise<unknown>
    }).operate.bind(ctx.harness)
    const lock = await operate('lock', {
      sessionId: agent.id, selection: { provider: 'beta', model: 'b' },
    }, new AbortController().signal)
    expect(lock).toEqual({ selection: { provider: 'beta', model: 'b' } })
    expect(ctx.harness.bindingOf(agent.session)).toMatchObject({ provider: 'beta', model: 'b' })
    await expect(operate('lock', {
      sessionId: agent.id, selection: { provider: 'alpha', model: 'a' },
    }, new AbortController().signal)).rejects.toThrow('invalid')
    expect(ctx.harness.bindingOf(agent.session)).toMatchObject({ provider: 'beta', model: 'b' })
    await expect(operate('lock', { sessionId: 'missing-session' }, new AbortController().signal)).rejects.toThrow('no-process')
    await expect(operate('lock', {}, new AbortController().signal)).rejects.toThrow('invalid')
  })

  it('dispatches structured probe-receipt while keeping the legacy probe string return', async () => {
    const { ctx } = await harness()
    const agent = await agentOn(ctx, 'probe-rpc', 'standard', 'alpha', 'a')
    const operate = (ctx.harness as unknown as {
      operate(method: string, payload: unknown, signal: AbortSignal): Promise<unknown>
    }).operate.bind(ctx.harness)
    const receipt = await operate('probe-receipt', {
      sessionId: agent.id, provider: 'alpha', model: 'a',
    }, new AbortController().signal)
    expect(receipt).toMatchObject({ accepted: true, completed: true, upstreamConfirmed: false })
    expect(receipt).toHaveProperty('message', expect.stringMatching(/^模型已回复/u))
    const legacy = await operate('probe', {
      sessionId: agent.id, provider: 'alpha', model: 'a',
    }, new AbortController().signal)
    expect(typeof legacy).toBe('string')
    expect(legacy).toMatch(/^模型已回复/u)
  })

  it('locks agent teamwork as soon as the Session binds', async () => {
    const { ctx } = await harness()
    const modes = new WeakMap<Agent, boolean>()
    const calls: boolean[] = []
    const teams = {
      calls,
      isEnabled: (agent: Agent) => modes.get(agent) === true,
      async setEnabled(agent: Agent, enabled: boolean) {
        calls.push(enabled)
        modes.set(agent, enabled)
      },
    }
    ctx.provide('agentTeams' as never, teams as never)
    await tick()
    const agent = await agentOn(ctx, 'team-lock', 'standard', 'alpha', 'a')
    await teams.setEnabled(agent, true)
    await send(agent, 'hello')
    expect(ctx.harness.bindingOf(agent.session)?.model).toBe('a')
    const before = calls.length
    await expect(teams.setEnabled(agent, false)).rejects.toMatchObject({ code: 'HARNESS_CONFIG_LOCKED' })
    expect(teams.isEnabled(agent)).toBe(true)
    await teams.setEnabled(agent, true)
    expect(calls).toHaveLength(before + 1)
    expect(ctx.harness.bindingOf(agent.session)).toMatchObject({ collaboration: true })
  })

  it('records the teamwork snapshot and fails closed when teamwork drifts after binding', async () => {
    const { ctx, nativeRequests } = await harness()
    const modes = new WeakMap<Agent, boolean>()
    const teams = {
      isEnabled: (agent: Agent) => modes.get(agent) === true,
      async setEnabled(agent: Agent, enabled: boolean) { modes.set(agent, enabled) },
    }
    ctx.provide('agentTeams' as never, teams as never)
    await tick()
    const agent = await agentOn(ctx, 'team-drift', 'standard', 'alpha', 'a')
    await teams.setEnabled(agent, true)
    await send(agent, 'hello')
    expect(ctx.harness.bindingOf(agent.session)).toMatchObject({ collaboration: true })
    const requests = nativeRequests.length
    // Simulate a direct team/mode write that bypasses the guarded service.
    modes.set(agent, false)
    await expect(teams.setEnabled(agent, true)).rejects.toMatchObject({ code: 'HARNESS_CONFIG_LOCKED' })
    await send(agent, 'blocked by drift')
    const ended = (await events(agent, 'turn/end')).at(-1)
    expect(ended?.data).toMatchObject({
      reason: { kind: 'error', error: { code: 'HARNESS_CONFIG_LOCKED' } },
    })
    expect(nativeRequests).toHaveLength(requests)
    expect(assistantTexts(agent)).toEqual(['alpha/a: hello'])
  })

  it('applies new-session defaults as the initial selection and binds at the first model step', async () => {
    const { ctx, nativeRequests } = await harness({ config: { sessionDefaults: {
      selection: { provider: 'beta', model: 'b' }, collaboration: true,
    } } })
    const modes = new WeakMap<Agent, boolean>()
    const teams = {
      isEnabled: (agent: Agent) => modes.get(agent) === true,
      async setEnabled(agent: Agent, enabled: boolean) { modes.set(agent, enabled) },
    }
    ctx.provide('agentTeams' as never, teams as never)
    await tick()
    const agent = await agentOn(ctx, 'defaults-start', 'standard', 'alpha', 'a')
    expect(agent.model.current()).toMatchObject({ provider: 'beta', model: 'b' })
    expect(ctx.harness.bindingOf(agent.session)).toBeNull()
    expect(teams.isEnabled(agent)).toBe(true)
    expect(() => agent.model.select({ provider: 'alpha', model: 'a' })).not.toThrow()
    expect(agent.model.current()).toMatchObject({ provider: 'alpha', model: 'a' })
    // Teamwork also stays editable until the Session binds.
    await teams.setEnabled(agent, false)
    expect(teams.isEnabled(agent)).toBe(false)
    await teams.setEnabled(agent, true)
    expect(teams.isEnabled(agent)).toBe(true)
    agent.model.select({ provider: 'beta', model: 'b' })
    await send(agent, 'hello')
    expect(nativeRequests.at(-1)).toMatchObject({ provider: 'beta', model: 'b' })
    expect(assistantTexts(agent)).toEqual(['beta/b: hello'])
    expect(ctx.harness.bindingOf(agent.session)).toEqual({
      engine: 'deepseek-harness', preset: 'standard', provider: 'beta', model: 'b', collaboration: true,
    })
    expect(() => agent.model.select({ provider: 'alpha', model: 'a' })).toThrow('已锁定')
    await expect(teams.setEnabled(agent, false)).rejects.toMatchObject({ code: 'HARNESS_CONFIG_LOCKED' })
  })

  it('uses an engine-owned default with a validated effort and rejects unavailable defaults', async () => {
    const configured = await harness({ config: { sessionDefaults: {
      selection: { provider: 'fake', model: 'm1', reasoningEffort: 'max' },
    } } })
    const engineAgent = await agentOn(configured.ctx, 'defaults-engine', 'harness-fake', 'alpha', 'a')
    expect(configured.ctx.harness.bindingOf(engineAgent.session)).toBeNull()
    expect(engineAgent.model.current()).toMatchObject({ provider: 'fake', model: 'm1', reasoningEffort: 'max' })
    await send(engineAgent, 'hello')
    expect(configured.ctx.harness.bindingOf(engineAgent.session)).toEqual({
      engine: 'fake', preset: 'harness-fake', provider: 'fake', model: 'm1', reasoningEffort: 'max',
    })
    expect(configured.log.opens[0]?.model).toBe('m1')
    expect(await configured.ctx.harness.validateSessionDefaults({
      selection: { provider: 'fake', model: 'm1', reasoningEffort: 'max' },
    })).toBe(true)
    expect(await configured.ctx.harness.validateSessionDefaults({
      selection: { provider: 'fake', model: 'm1', reasoningEffort: 'low' },
    })).toBe(false)
    const missing = await harness({ config: { sessionDefaults: {
      selection: { provider: 'missing', model: 'none' },
    } } })
    const open = await agentOn(missing.ctx, 'defaults-missing', 'standard', 'alpha', 'a')
    expect(missing.ctx.harness.bindingOf(open.session)).toBeNull()
    expect(open.model.current()).toMatchObject({ provider: 'alpha', model: 'a' })
  })

  it('applies saved defaults only to Sessions created later and leaves existing blank choices alone', async () => {
    const { ctx } = await harness()
    const modes = new WeakMap<Agent, boolean>()
    const teams = {
      isEnabled: (agent: Agent) => modes.get(agent) === true,
      async setEnabled(agent: Agent, enabled: boolean) { modes.set(agent, enabled) },
    }
    ctx.provide('agentTeams' as never, teams as never)
    await tick()
    const blank = await agentOn(ctx, 'defaults-existing-blank', 'standard', 'alpha', 'a')
    blank.model.select({ provider: 'beta', model: 'b' })
    await teams.setEnabled(blank, true)
    const defaults = { selection: { provider: 'alpha', model: 'a' }, collaboration: false }
    const config = ctx.harness.config as unknown as { sessionDefaults: { get(): typeof defaults } }
    config.sessionDefaults = { get: () => defaults }
    expect('reconcileSessionDefaults' in ctx.harness).toBe(false)
    expect(ctx.harness.bindingOf(blank.session)).toBeNull()
    expect(blank.model.current()).toMatchObject({ provider: 'beta', model: 'b' })
    expect(teams.isEnabled(blank)).toBe(true)
    const future = await agentOn(ctx, 'defaults-future', 'standard', 'beta', 'b')
    expect(future.model.current()).toMatchObject({ provider: 'alpha', model: 'a' })
    expect(teams.isEnabled(future)).toBe(false)
  })

  it('validates the model default before changing teamwork', async () => {
    const configured = await harness({ config: { sessionDefaults: {
      selection: { provider: 'missing', model: 'none' }, collaboration: true,
    } } })
    const modes = new WeakMap<Agent, boolean>()
    const teams = {
      isEnabled: (agent: Agent) => modes.get(agent) === true,
      async setEnabled(agent: Agent, enabled: boolean) { modes.set(agent, enabled) },
    }
    configured.ctx.provide('agentTeams' as never, teams as never)
    await tick()
    const open = await agentOn(configured.ctx, 'defaults-invalid-team', 'standard', 'alpha', 'a')
    expect(configured.ctx.harness.bindingOf(open.session)).toBeNull()
    expect(open.model.current()).toMatchObject({ provider: 'alpha', model: 'a' })
    expect(teams.isEnabled(open)).toBe(false)
  })
})

describe('harness engines', () => {
  it('hands the Session system prompt to a new engine conversation', async () => {
    const { ctx, log } = await harness()
    const agent = await agentOn(ctx, 'brief-session', 'harness-fake', 'fake', 'm1')
    await send(agent, 'hello')
    const instructions = log.opens[0]?.instructions ?? ''
    expect(instructions).toContain('DeepSeek Harness')
    expect(instructions).toContain('## Execution environment')
    expect(instructions).toContain('Fake Engine')
  })

  it('exposes only the current session’s child identifiers, names and states', async () => {
    const { ctx, log } = await harness()
    const agent = await agentOn(ctx, 'active-session', 'harness-fake', 'fake', 'm1')
    await send(agent, 'hello')
    Object.assign(log.conversations[0]!, {
      childCount: 2,
      subagents: [{ id: 'first', name: 'review', status: 'running', prompt: 'private' }],
    })
    const status = ctx.harness.processStatus(agent.id)
    expect(status).toMatchObject({
      engine: 'Fake Engine', engineName: 'Fake Engine', busy: false, children: 2,
      provider: 'fake', model: 'm1', turnTokens: 0, turnDurationMs: expect.any(Number),
      tools: [{ id: 'call-1', title: 'Read file', status: 'completed', kind: 'read', summary: 'Read file' }],
      subagents: [{ id: 'first', name: 'review', status: 'running' }],
    })
    expect(status?.startedAt).toEqual(expect.any(Number))
    expect(status?.lastActiveAt).toEqual(expect.any(Number))
    expect(status?.tools?.[0]?.startedAt).toEqual(expect.any(Number))
    expect(status?.tools?.[0]?.finishedAt).toEqual(expect.any(Number))
    expect(JSON.stringify(status)).not.toContain('private')
    expect(ctx.harness.processStatus('other-session')).toBeNull()
  })

  it('runs every step as a turn of one persistent conversation and sends only new input', async () => {
    const { ctx, log } = await harness()
    const agent = await agentOn(ctx, 'engine-1', 'harness-fake', 'fake', 'm1')

    await send(agent, 'first')
    await send(agent, 'second')
    expect(assistantTexts(agent)).toEqual(['engine:m1:first', 'engine:m1:second'])
    expect(log.opens).toHaveLength(1)
    expect(log.turns).toEqual([['first'], ['second']])
    expect(ctx.harness.bindingOf(agent.session)).toEqual({ engine: 'fake', preset: 'harness-fake', provider: 'fake', model: 'm1' })
    expect((await events(agent, 'plugin:harness/engine-session')).map(event => event.data))
      .toEqual([{ engine: 'fake', externalSessionId: 'conversation-1', cwd: agent.session.header.cwd }])
    expect(await events(agent, 'plugin:harness/delivered')).toHaveLength(2)

    // Engine-owned tools use native observation events, never reasoning text or executable model blocks.
    const calls = await events(agent, 'tool/call')
    const results = await events(agent, 'tool/result')
    expect(calls).toHaveLength(2)
    expect(results).toHaveLength(2)
    expect(calls[0]?.data).toMatchObject({ name: 'harness_external', arguments: JSON.stringify({ action: 'Read file', engine: 'fake', kind: 'read' }) })
    expect(results[0]?.data.message).toMatchObject({ role: 'tool', isError: false, content: [{ type: 'text', text: '已完成' }] })
    const all = agent.session.deriveMessages().filter((message): message is Extract<Message, { role: 'assistant' }> => message.role === 'assistant')
    expect(all.flatMap(message => message.content.flatMap(block => block.type === 'reasoning' ? [block.text] : []))).toEqual([])
    expect(all.flatMap(message => message.content.flatMap(block => block.type === 'tool-call' ? [block.name] : []))).toEqual(['harness_external', 'harness_external'])
  })

  it('records repeated in-progress updates once and closes interrupted calls as failed', async () => {
    const { ctx, log } = await harness()
    log.leaveToolOpen = true
    const agent = await agentOn(ctx, 'engine-tools-open', 'harness-fake', 'fake', 'm1')
    await send(agent, 'first')
    const calls = await events(agent, 'tool/call')
    const results = await events(agent, 'tool/result')
    expect(calls).toHaveLength(1)
    expect(calls[0]?.data).toMatchObject({ name: 'harness_external', arguments: JSON.stringify({ action: 'Long command', engine: 'fake', kind: 'execute' }) })
    expect(results).toHaveLength(1)
    expect(results[0]?.data.message).toMatchObject({ isError: true, content: [{ type: 'text', text: '执行失败' }] })
    expect((await events(agent, 'plugin:harness/turn')).at(-1)?.data).toMatchObject({
      status: 'cancelled', tools: [{ id: 'open-1', status: 'failed' }],
    })
  })

  it('records structured tool facts for cards and keeps persisted turn tools compact', async () => {
    const { ctx, log } = await harness()
    log.richTools = true
    const agent = await agentOn(ctx, 'engine-rich-tools', 'harness-fake', 'fake', 'm1')
    await send(agent, 'rich')
    const calls = await events(agent, 'tool/call')
    const results = await events(agent, 'tool/result')
    // The bridged dsh tool stays native and never becomes a synthetic external call.
    expect(calls).toHaveLength(2)
    expect(results).toHaveLength(2)
    expect(JSON.parse(calls[0]!.data.arguments as string)).toMatchObject({
      action: 'Run tests', engine: 'fake', engineName: 'Fake Engine', kind: 'execute', tool: 'bash', description: 'Run tests',
      input: { command: 'npm test', cwd: 'D:/repo' },
    })
    expect(results[0]?.data.message).toMatchObject({ isError: false, content: [{ type: 'text', text: 'all good' }] })
    expect(results[0]?.data.meta).toMatchObject({ harnessExternal: { detail: {
      name: 'bash', input: { command: 'npm test', cwd: 'D:/repo' }, output: 'all good', exitCode: 0, rawOutput: { stdout: 'all good' },
    } } })
    expect(JSON.parse(calls[1]!.data.arguments as string)).toMatchObject({
      action: 'Edit file', kind: 'edit', tool: 'edit', description: 'src/a.ts',
      input: { file_path: 'src/a.ts', old_string: 'a', new_string: 'b' },
    })
    expect(results[1]?.data.meta).toMatchObject({ harnessExternal: { detail: {
      diffs: [{ path: 'src/a.ts', oldText: 'a', newText: 'b' }], locations: [{ path: 'src/a.ts', line: 1 }],
    } } })
    expect(results[1]?.data.message).toMatchObject({ isError: false, content: [{ type: 'text', text: '已完成' }] })
    const status = ctx.harness.processStatus(agent.id)
    const exec = status?.tools?.find(tool => tool.id === 'exec-1')
    const edit = status?.tools?.find(tool => tool.id === 'edit-1')
    expect(exec).toMatchObject({ title: 'Run tests', status: 'completed', kind: 'execute', name: 'bash', summary: 'npm test', exitCode: 0, outputPreview: 'all good' })
    expect(exec?.startedAt).toEqual(expect.any(Number))
    expect(exec?.finishedAt).toEqual(expect.any(Number))
    expect(edit).toMatchObject({ title: 'Edit file', status: 'completed', kind: 'edit', name: 'edit', summary: 'src/a.ts', diffs: [{ path: 'src/a.ts', oldText: 'a', newText: 'b' }] })
    expect(edit?.exitCode).toBeUndefined()
    const turn = (await events(agent, 'plugin:harness/turn')).at(-1)?.data as { tools: Record<string, unknown>[] }
    for (const tool of turn.tools) expect(Object.keys(tool).sort()).toEqual(['id', 'status', 'title'])
  })

  it('resumes the recorded conversation after its process ends and sends only undelivered input', async () => {
    const { ctx, log } = await harness()
    const agent = await agentOn(ctx, 'engine-2', 'harness-fake', 'fake', 'm1')
    await send(agent, 'first')
    await log.conversations[0]?.close()
    await tick()

    await send(agent, 'second')
    expect(log.opens).toHaveLength(2)
    expect(log.opens[1]?.resume).toEqual({ externalSessionId: 'conversation-1' })
    expect(log.turns).toEqual([['first'], ['second']])
  })

  it('handles an empty continuation without resending the delivered user message', async () => {
    const { ctx, log } = await harness()
    const agent = await agentOn(ctx, 'engine-continue', 'harness-fake', 'fake', 'm1')
    await send(agent, 'original')
    await sendContent(agent, [])
    await send(agent, 'next')
    expect(log.turns).toEqual([
      ['original'], [expect.stringContaining('继续')], ['next'],
    ])
    expect(await events(agent, 'plugin:harness/delivered')).toHaveLength(3)
  })

  it('publishes the external capacity through the native request context', async () => {
    const { ctx, log } = await harness()
    const agent = await agentOn(ctx, 'engine-capacity', 'harness-fake', 'fake', 'm2')
    await send(agent, 'first')
    expect(agent.session.requestContext()?.contextWindow).toBe(256_000)
    Object.assign(log.conversations[0]!, { contextWindow: 128_000 })
    await send(agent, 'second')
    expect(agent.session.requestContext()?.contextWindow).toBe(128_000)
  })

  it('rebuilds a lost process once, with history and no duplicate delivery', async () => {
    const { ctx, log } = await harness()
    const agent = await agentOn(ctx, 'engine-lost', 'harness-fake', 'fake', 'm1')
    await send(agent, 'first')
    await log.conversations[0]?.close()
    await tick()
    log.loseSession = true
    await send(agent, 'next')
    await send(agent, 'third')
    expect(log.opens.map(row => row.resume?.externalSessionId)).toEqual([undefined, 'conversation-1', undefined])
    expect(log.turns).toEqual([['first'], [expect.stringContaining('engine:m1:first'), 'next'], ['third']])
    expect((await events(agent, 'plugin:harness/turn')).at(-1)?.data).toMatchObject({
      model: 'm1', status: 'completed', tools: [{ title: 'Read file', status: 'completed' }],
    })
  })

  it('prepares an independent fallback without replaying a failed request', async () => {
    const { ctx, log } = await harness({ config: { enginePreferences: [{
      id: 'fake', models: [], fallback: { provider: 'fake', model: 'm2', automatic: true },
    }] } })
    const agent = await agentOn(ctx, 'failed', 'harness-fake', 'fake', 'm1')
    const ready = Promise.withResolvers<Agent>()
    ctx.provide('sessionController' as never, {
      async fork({ atSeq }: { atSeq: number }) {
        const data = await agent.session.data.fork(brandString<SessionId>('backup'), {
          at: atSeq as SessionEvent['seq'], meta: { cwd: agent.session.header.cwd, agentPreset: 'harness-fake' },
        })
        const child = await ctx.agents.createFromData(data, {
          mode: 'create', agentOptions: { provider: 'fake', model: 'm1' },
          setup: async scope => { await ctx.agentPresets.mount(scope, 'harness-fake') },
        })
        ready.resolve(child.agent)
        return { sessionId: child.agent.id }
      },
    } as never)
    log.failTurn = true
    await send(agent, 'prior instruction')
    const child = await ready.promise
    await tick()
    expect(child.model.current()?.model).toBe('m2')
    expect(ctx.harness.bindingOf(child.session)).toBeNull()
    expect(ctx.harness.bindingOf(agent.session)?.model).toBe('m1')
    expect(log.turns).toHaveLength(1)
    log.failTurn = false
    await send(child, 'inspect first')
    expect(log.turns[1]).toEqual([expect.stringContaining('prior instruction'), 'inspect first'])
    expect(ctx.harness.bindingOf(child.session)?.model).toBe('m2')
  })

  it('publishes a configured context window as the adapter context capacity', async () => {
    const { ctx } = await harness()
    await expect(ctx.llm.resolveModelInfo('fake', 'm2')).resolves.toMatchObject({
      provider: 'fake',
      id: 'm2',
      context: { contextWindow: 256_000 },
    })
    const omitted = await ctx.llm.resolveModelInfo('fake', 'm1')
    expect(omitted.context).toBeUndefined()
  })

  it('forwards auxiliary requests to the explicit route with host sampling options and without engine effort', async () => {
    const { ctx, nativeRequests, log } = await harness()
    const options = (overrides: Partial<GenerateOptions> = {}): GenerateOptions => ({
      provider: 'fake',
      model: 'm1',
      purpose: 'harness-test',
      reasoningEffort: brandString<ReasoningEffortId>('max'),
      system: 'title system',
      temperature: 0.2,
      maxTokens: 64,
      messages: [createUserMessage({ content: [{ type: 'text', text: 'title please' }], source: { kind: 'user' } })],
      ...overrides,
    })
    const texts: string[] = []
    for await (const chunk of ctx.llm.stream(options())) {
      if (chunk.type === 'text-delta') texts.push(chunk.text)
    }
    expect(texts).toEqual(['alpha/a: title please'])
    expect(nativeRequests.at(-1)).toMatchObject({
      provider: 'alpha', model: 'a', purpose: 'harness-test', system: 'title system', temperature: 0.2, maxTokens: 64,
    })
    expect(nativeRequests.at(-1)).not.toHaveProperty('reasoningEffort')
    expect(log.opens).toHaveLength(0)
  })

  it('uses nativeDefault for auxiliary requests when the engine has no explicit auxiliary route', async () => {
    const { ctx, nativeRequests, log } = await harness({ auxiliary: false, config: { nativeDefault: { provider: 'beta', model: 'b' } } })
    const texts: string[] = []
    for await (const chunk of ctx.llm.stream({
      provider: 'fake', model: 'm1', purpose: 'harness-test', sessionId: brandString<SessionId>('synthetic-one-shot'),
      messages: [createUserMessage({ content: [{ type: 'text', text: 'title please' }], source: { kind: 'user' } })],
    })) {
      if (chunk.type === 'text-delta') texts.push(chunk.text)
    }
    expect(texts).toEqual(['beta/b: title please'])
    expect(nativeRequests.at(-1)).toMatchObject({ provider: 'beta', model: 'b', sessionId: 'synthetic-one-shot' })
    expect(log.turns).toHaveLength(0)
  })

  it('uses the host default model for auxiliary requests when no harness default is configured', async () => {
    const { ctx } = await harness({ auxiliary: false })
    ctx.provide('agentDefaultModel' as never, { currentSelection: () => ({ provider: 'beta', model: 'b' }) } as never)
    const texts: string[] = []
    for await (const chunk of ctx.llm.stream({
      provider: 'fake', model: 'm1', purpose: 'harness-test',
      messages: [createUserMessage({ content: [{ type: 'text', text: 'title please' }], source: { kind: 'user' } })],
    })) {
      if (chunk.type === 'text-delta') texts.push(chunk.text)
    }
    expect(texts).toEqual(['beta/b: title please'])
  })

  it('skips engine-owned defaults for auxiliary requests', async () => {
    const { ctx, nativeRequests } = await harness({ auxiliary: false, config: { nativeDefault: { provider: 'fake', model: 'm1' } } })
    ctx.provide('agentDefaultModel' as never, {
      currentSelection: () => ({ provider: 'fake', model: 'm1' }),
    } as never)
    const texts: string[] = []
    for await (const chunk of ctx.llm.stream({
      provider: 'fake', model: 'm1', purpose: 'harness-test',
      messages: [createUserMessage({ content: [{ type: 'text', text: 'title please' }], source: { kind: 'user' } })],
    })) {
      if (chunk.type === 'text-delta') texts.push(chunk.text)
    }
    expect(texts).toEqual(['alpha/a: title please'])
    expect(nativeRequests.at(-1)).toMatchObject({ provider: 'alpha', model: 'a' })
  })

  it('answers synthetic or session-less one-shot requests without consuming an engine turn', async () => {
    const { ctx, nativeRequests, log } = await harness({ auxiliary: false, config: { nativeDefault: { provider: 'alpha', model: 'a' } } })
    for (const sessionId of [brandString<SessionId>('dshmarket'), undefined]) {
      const texts: string[] = []
      for await (const chunk of ctx.llm.stream({
        provider: 'fake', model: 'm1', ...sessionId === undefined ? {} : { sessionId },
        messages: [createUserMessage({ content: [{ type: 'text', text: 'rank these plugins' }], source: { kind: 'user' } })],
      })) {
        if (chunk.type === 'text-delta') texts.push(chunk.text)
      }
      expect(texts).toEqual(['alpha/a: rank these plugins'])
    }
    expect(nativeRequests).toHaveLength(2)
    expect(log.opens).toHaveLength(0)
    expect(log.turns).toHaveLength(0)
  })

  it('reports HARNESS_AUXILIARY_UNAVAILABLE when no native route can answer', async () => {
    const { ctx } = await harness({ auxiliary: false, native: false })
    const chunks: StreamChunk[] = []
    for await (const chunk of ctx.llm.stream({
      provider: 'fake', model: 'm1', purpose: 'harness-test',
      messages: [createUserMessage({ content: [{ type: 'text', text: 'title please' }], source: { kind: 'user' } })],
    })) {
      chunks.push(chunk)
    }
    expect(chunks.filter(chunk => chunk.type === 'text-delta')).toEqual([])
    expect(chunks.at(-1)).toMatchObject({ type: 'finish', reason: { kind: 'error', failure: { code: 'HARNESS_AUXILIARY_UNAVAILABLE' } } })
  })

  it('rejects an auxiliary cycle closed when a second engine registers', async () => {
    const { ctx } = await harness()
    const log: EngineLog = { opens: [], turns: [], images: [], aborted: [], conversations: [] }
    const candidate = (id: string, provider: string, auxiliaryProvider: string): HarnessEngine => ({
      ...fakeEngine(log),
      id, displayName: id, preset: `preset-${id}`,
      routes: { [provider]: { displayName: provider, models: [{ id: 'm1', name: 'M1' }], env: {}, credentialEnv: {} } },
      defaultModel: { provider, model: 'm1' },
      auxiliaryRoute: { provider: auxiliaryProvider, model: 'm1' },
    })
    const first = ctx.harness.registerEngine(candidate('first', 'route-first', 'route-second'))
    expect(() => ctx.harness.registerEngine(candidate('second', 'route-second', 'route-first')))
      .toThrow(/auxiliary route.*(cycle|lead back)/u)
    await first()
  })

  it('rejects an auxiliary route back to the engine itself', async () => {
    const { ctx } = await harness()
    const log: EngineLog = { opens: [], turns: [], images: [], aborted: [], conversations: [] }
    const self: HarnessEngine = {
      ...fakeEngine(log, { auxiliary: false }), id: 'self', displayName: 'Self', preset: 'preset-self',
      routes: { 'route-self': { displayName: 'Self', models: [{ id: 'm1', name: 'M1' }], env: {}, credentialEnv: {} } },
      defaultModel: { provider: 'route-self', model: 'm1' }, auxiliaryRoute: { provider: 'route-self', model: 'm1' },
    }
    expect(() => ctx.harness.registerEngine(self)).toThrow(/must not lead back to this engine/u)
  })

  it('withdraws the engine routes and closes conversations when the registration is disposed', async () => {
    const { ctx, log, engine } = await harness()
    const agent = await agentOn(ctx, 'engine-3', 'harness-fake', 'fake', 'm1')
    await send(agent, 'first')
    const closed = log.conversations[0]?.closed
    await engine.dispose()
    expect(ctx.llm.listProviders().map(provider => provider.id)).not.toContain('fake')
    await expect(closed).resolves.toBeUndefined()
  })

  it('serializes overlapping turns, skips cancelled waiters and advances the delivery cursor', async () => {
    const { ctx, log } = await harness({ hang: true })
    const agent = await agentOn(ctx, 'engine-overlap', 'standard', 'fake', 'm1')
    const messages = ['first', 'second'].map(text => createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } }))
    const stream = (count: number, signal?: AbortSignal) => ctx.llm.stream({
      provider: 'fake', model: 'm1', sessionId: agent.id, messages: messages.slice(0, count), signal,
    })[Symbol.asyncIterator]()
    const first = stream(1)
    const cancelled = new AbortController()
    const waiter = stream(2, cancelled.signal)
    const next = stream(2)
    const started = first.next()
    const waiting = waiter.next()
    const following = next.next()
    await started
    await tick()
    expect(log.turns).toEqual([['first']])
    cancelled.abort()
    expect(await waiting).toMatchObject({ value: { type: 'finish', reason: { kind: 'aborted' } } })
    await first.return?.()
    await following
    await next.return?.()
    expect(log.opens).toHaveLength(1)
    expect(log.turns).toEqual([['first'], ['second']])
    expect(log.aborted).toEqual([true, true])
  })

  it('cancels the engine turn when the consumer stops reading', async () => {
    const { ctx, log } = await harness({ hang: true })
    const agent = await agentOn(ctx, 'engine-abandon', 'harness-fake', 'fake', 'm1')

    for await (const _chunk of ctx.llm.stream({
      provider: 'fake',
      model: 'm1',
      sessionId: agent.id,
      messages: [createUserMessage({ content: [{ type: 'text', text: 'hello' }], source: { kind: 'user' } })],
    })) {
      break
    }
    await tick()
    expect(log.turns).toEqual([['hello']])
    expect(log.aborted).toEqual([true])
    expect(agent.session.deriveMessages().some(message => message.role === 'assistant')).toBe(false)
  })

  it('folds internal model-request steps into harnessStats while the turn is running', async () => {
    const { ctx, log } = await harness()
    const agent = await agentOn(ctx, 'engine-stats-live', 'harness-fake', 'fake', 'm1')
    const gate = Promise.withResolvers<void>()
    log.steps = true
    log.holdSteps = gate.promise
    const pending = send(agent, 'first')
    try {
      await waitFor(() => (ctx.sessionProjections.getProjections(agent.session).values.harnessStats?.steps ?? 0) === 2)
      expect(ctx.sessionProjections.getProjections(agent.session).values.harnessStats).toMatchObject({
        turns: 1, steps: 2, llmMs: 100, ttftMs: 55, ttftSteps: 2, decodeMs: 45, decodeTokens: 13,
        uncachedInputTokens: 14, outputTokens: 13, cacheReadTokens: 50, cacheWriteTokens: 3, usageComplete: true,
      })
      expect(await events(agent, 'plugin:harness/step')).toHaveLength(2)
      expect(await events(agent, 'plugin:harness/turn')).toHaveLength(0)
    } finally {
      gate.resolve()
    }
    await pending
    const turn = (await events(agent, 'plugin:harness/turn')).at(-1)?.data
    expect(turn).toMatchObject({
      turn: 1, hostStep: 1,
      stats: {
        steps: 2, llmMs: 100, ttftMs: 55, ttftSteps: 2, decodeMs: 45, decodeTokens: 13,
        uncachedInputTokens: 14, outputTokens: 13, cacheReadTokens: 50, cacheWriteTokens: 3, usageComplete: true,
      },
    })
    // The turn record also carries its regular metrics + tool observations.
    expect(turn).toMatchObject({ model: 'm1', status: 'completed', tools: [{ title: 'Read file', status: 'completed' }] })
    expect((await events(agent, 'plugin:harness/turn'))).toHaveLength(1)
    expect(ctx.sessionProjections.getProjections(agent.session).values.harnessStats).toMatchObject({ turns: 1, steps: 2 })
  })

  it('retains host-owned timing for adapters that do not report internal steps', async () => {
    const { ctx } = await harness()
    const agent = await agentOn(ctx, 'engine-stats-native-fallback', 'harness-fake', 'fake', 'm1')
    await send(agent, 'first')
    expect(ctx.sessionProjections.getProjections(agent.session).values.harnessStats).toMatchObject({ turns: 1, steps: 0 })
  })

  it('keeps statistics for both host steps of one steered turn', async () => {
    const { ctx, log } = await harness()
    const agent = await agentOn(ctx, 'engine-stats-steered', 'harness-fake', 'fake', 'm1')
    const gate = Promise.withResolvers<void>()
    log.steps = true
    log.holdSteps = gate.promise
    const pending = send(agent, 'first')
    try {
      await waitFor(() => (ctx.sessionProjections.getProjections(agent.session).values.harnessStats?.steps ?? 0) === 2)
      agent.steer(createUserMessage({ content: [{ type: 'text', text: 'steer' }], source: { kind: 'user' } }))
    } finally {
      gate.resolve()
    }
    await pending
    expect((await events(agent, 'step/start')).map(event => event.data)).toEqual([
      { turn: 1, step: 1 }, { turn: 1, step: 2 },
    ])
    expect(await events(agent, 'plugin:harness/step')).toHaveLength(4)
    expect(await events(agent, 'plugin:harness/turn')).toHaveLength(2)
    expect(ctx.sessionProjections.getProjections(agent.session).values.harnessStats).toMatchObject({
      turns: 1, steps: 4, llmMs: 200, decodeTokens: 26,
      uncachedInputTokens: 28, outputTokens: 26, cacheReadTokens: 100, cacheWriteTokens: 6, usageComplete: true,
    })
  })
})

describe('engine image input', () => {
  it('advertises the modalities each model declares', async () => {
    const { ctx } = await harness()
    await expect(ctx.llm.resolveModelInfo('fake', 'm3')).resolves.toMatchObject({ inputModalities: ['text', 'image'] })
    await expect(ctx.llm.resolveModelInfo('fake', 'm1')).resolves.toMatchObject({ inputModalities: ['text'] })
    await expect(ctx.llm.listModels('fake')).resolves.toMatchObject([
      { id: 'm1', inputModalities: ['text'] },
      { id: 'm2', inputModalities: ['text'], badge: { text: '256K', tone: 'neutral' } },
      { id: 'm3', inputModalities: ['text', 'image'] },
    ])
  })

  it('carries the images of the new input into the turn of a model that declares image input', async () => {
    const { ctx, log } = await harness({ attachments: true })
    const agent = await agentOn(ctx, 'image-1', 'harness-fake', 'fake', 'm3')

    await sendContent(agent, [{ type: 'text', text: 'look' }, imageBlock()])
    expect(log.turns).toEqual([['look']])
    expect(log.images[0]).toHaveLength(1)
    expect(log.images[0]?.[0]).toMatchObject({ mediaType: 'image/png', width: 2, height: 2, name: 'shot.png' })
    expect([...(log.images[0]?.[0]?.data ?? [])]).toEqual([...IMAGE_BYTES])
    expect(assistantTexts(agent)).toEqual(['engine:m3:look'])
  })

  it('sends text in place of an image the model does not accept', async () => {
    const { ctx, log } = await harness({ attachments: true })
    const agent = await agentOn(ctx, 'image-2', 'harness-fake', 'fake', 'm1')

    await sendContent(agent, [{ type: 'text', text: 'look' }, imageBlock()])
    expect(log.images).toEqual([[]])
    expect(log.turns[0]?.join('|')).toContain('image omitted because this model accepts text only')
    expect(assistantTexts(agent)).toHaveLength(1)
  })

  it('advances the delivery cursor for an image-only message', async () => {
    const { ctx, log } = await harness({ attachments: true })
    const agent = await agentOn(ctx, 'image-3', 'harness-fake', 'fake', 'm3')

    await sendContent(agent, [imageBlock()])
    await sendContent(agent, [{ type: 'text', text: 'next' }])
    expect(log.images[0]).toHaveLength(1)
    expect(log.turns).toEqual([[], ['next']])
  })
})

describe('engine choice beside the mode', () => {
  it('keeps the session preset when the model belongs to an engine', async () => {
    const { ctx } = await harness()
    const agent = await agentOn(ctx, 'engine-mode', 'standard', 'fake', 'm1')
    await send(agent, 'hello')
    expect(ctx.agentPresets.presetForSession(agent.session)).toBe('standard')
    expect(ctx.harness.bindingOf(agent.session)).toMatchObject({ engine: 'fake', preset: 'standard', provider: 'fake', model: 'm1' })
  })
})

/** A registered Host tool the bridge lists and calls. */
function memorySearchTool(): ToolDefinition {
  return {
    name: 'memory_search',
    description: 'Search the long-term memory.',
    parameters: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] },
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: String(value) }],
    },
    execute: async args => `found:${String((args as { query?: string }).query ?? '')}`,
  }
}

interface McpEnvelope { status: number, message?: Record<string, unknown> }

/** POST one JSON-RPC body, reading a plain JSON or single-event SSE answer. */
async function mcpRequest(url: string, body: unknown): Promise<McpEnvelope> {
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    body: JSON.stringify(body),
  })
  const text = await response.text()
  if (text.length === 0) return { status: response.status }
  const type = response.headers.get('content-type') ?? ''
  const payload = type.includes('text/event-stream')
    ? text.split('\n').filter(line => line.startsWith('data:')).map(line => line.slice(5).trim()).join('')
    : text
  // A refused connection answers with plain text, not a JSON-RPC envelope.
  try {
    return { status: response.status, message: JSON.parse(payload) as Record<string, unknown> }
  } catch {
    return { status: response.status }
  }
}

/** Initialize a connection and list the tools an endpoint offers. */
async function toolsOf(url: string): Promise<Array<{ name: string }>> {
  await mcpRequest(url, {
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'harness-test', version: '0' } },
  })
  await mcpRequest(url, { jsonrpc: '2.0', method: 'notifications/initialized' })
  const listed = await mcpRequest(url, { jsonrpc: '2.0', id: 2, method: 'tools/list' })
  return ((listed.message?.result as { tools?: Array<{ name: string }> } | undefined)?.tools) ?? []
}

/** Call one tool and return its first text block. */
async function callTool(url: string, name: string, args: Record<string, unknown>): Promise<string> {
  const called = await mcpRequest(url, { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name, arguments: args } })
  const result = called.message?.result as { content?: Array<{ text?: string }> } | undefined
  return result?.content?.[0]?.text ?? ''
}

describe('harness mcp bridge', () => {
  it('keeps parallel MCP calls paired in the history even when the last one finishes first', async () => {
    const { ctx, log } = await harness()
    const slow = Promise.withResolvers<void>()
    const started = Promise.withResolvers<void>()
    const order: string[] = []
    ctx.tools.register({
      ...memorySearchTool(),
      execute: async args => {
        const { query } = args as { query: string }
        if (query === 'slow') {
          started.resolve()
          await slow.promise
        }
        order.push(query)
        return query
      },
    })
    const agent = await agentOn(ctx, 'mcp-parallel', 'harness-fake', 'fake', 'm1')
    log.invoke = async url => {
      const first = callTool(url, 'memory_search', { query: 'slow' })
      await started.promise
      try { await callTool(url, 'memory_search', { query: 'fast' }) } finally { slow.resolve() }
      await first
    }
    await send(agent, 'parallel')
    expect(order).toEqual(['fast', 'slow'])
    const messages = agent.session.deriveMessages()
    const calls = await events(agent, 'tool/call')
    const results = await events(agent, 'tool/result')
    expect(calls).toHaveLength(2)
    expect(results).toHaveLength(2)
    const advertised = messages.flatMap(message => message.role === 'assistant'
      ? message.content.flatMap(block => block.type === 'tool-call' ? [{ ...block, message }] : []) : [])
    expect(advertised).toHaveLength(2)
    for (const message of messages) {
      if (message.role !== 'tool') continue
      const call = advertised.find(entry => entry.id === message.toolCallId)
      expect(call).toMatchObject({ arguments: JSON.stringify({ query: textOf(message.content) }) })
      expect(messages.indexOf(call!.message)).toBeLessThan(messages.indexOf(message))
    }
    expect(results.map(event => event.sourceEventSeqs)).toEqual([[calls[1]!.seq], [calls[0]!.seq]])
  })

  it('forwards skill context, memory, and child results once without filtering pending tasks', async () => {
    const { ctx, log } = await harness()
    const agent = await agentOn(ctx, 'native-context', 'harness-fake', 'fake', 'm1')
    const content = [
      ['skill-catalog', 'catalog'], ['skill-invocation', 'instructions'],
      ['session-reference', 'recall'], ['subagent-settled', 'notice'],
    ]
    for (const [kind, form] of content) {
      agent.followup(createUserMessage({ source: { kind, form, summary: 'test' } as never, content: [{ type: 'text', text: kind! }] }))
      await agent.whenIdle()
    }
    await send(agent, 'next')
    expect(log.turns).toEqual([...content.map(([kind]) => [kind]), ['next']])
  })

  it('serves the session tools over the endpoint it hands to the engine', async () => {
    const { ctx, log } = await harness({ config: { mcp: { tools: ['memory_search'] } } })
    ctx.tools.register(memorySearchTool())
    const agent = await agentOn(ctx, 'mcp-session', 'harness-fake', 'fake', 'm1')

    await send(agent, 'hello')
    const endpoint = log.opens[0]?.mcpServers?.[0]
    expect(endpoint?.name).toBe('dsh')
    const url = endpoint?.url ?? ''
    expect(url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/mcp\?token=[0-9a-f]{64}$/)
    expect(await toolsOf(url)).toEqual([expect.objectContaining({ name: 'memory_search' })])
    const list = vi.spyOn(ctx.tools, 'getAll')
    try {
      expect(await callTool(url, 'memory_search', { query: 'roadmap' })).toBe('found:roadmap')
      expect(list.mock.calls.length).toBe(0)
    } finally {
      list.mockRestore()
    }
    expect(log.opens[0]?.instructions).toContain('mounted as the MCP server `dsh`')
  })

  it.each([{}, { mcp: { enabled: true } }])('follows native tools being mounted and unmounted with %j', async config => {
    const { ctx, log } = await harness({ config })
    const agent = await agentOn(ctx, 'mcp-live', 'harness-fake', 'fake', 'm1')
    await send(agent, 'start')
    const url = log.opens[0]?.mcpServers?.[0]?.url ?? ''
    const remove = ctx.tools.register(memorySearchTool())
    expect((await toolsOf(url)).map(row => row.name)).toContain('memory_search')
    expect(await callTool(url, 'memory_search', { query: 'shared' })).toBe('found:shared')
    remove()
    expect((await toolsOf(url)).map(row => row.name)).not.toContain('memory_search')
    expect(await callTool(url, 'memory_search', { query: 'shared' })).toContain('unknown tool')
  })

  it('passes native image results to the external client', async () => {
    const { ctx, log } = await harness({ attachments: true })
    const tool = memorySearchTool()
    ctx.tools.register({ ...tool, output: { schema: { type: 'string' }, render: () => [imageBlock()] } })
    await send(await agentOn(ctx, 'tool-image', 'harness-fake', 'fake', 'm3'), 'start')
    const url = log.opens[0]?.mcpServers?.[0]?.url ?? ''
    const response = await mcpRequest(url, { jsonrpc: '2.0', id: 4, method: 'tools/call',
      params: { name: 'memory_search', arguments: { query: 'image' } } })
    expect(response.message?.result).toMatchObject({
      content: [{ type: 'image', mimeType: 'image/png', data: Buffer.from(IMAGE_BYTES).toString('base64') }],
    })
  })

  it('honors an explicitly empty tool allowlist', async () => {
    const { ctx, log } = await harness({ config: { mcp: { tools: [] } } })
    ctx.tools.register(memorySearchTool())
    await send(await agentOn(ctx, 'empty-list', 'harness-fake', 'fake', 'm1'), 'test')
    const url = log.opens[0]?.mcpServers?.[0]?.url ?? ''
    expect(await toolsOf(url)).toEqual([])
    expect(await callTool(url, 'memory_search', { query: 'shared' })).toContain('unknown tool')
  })

  it('refuses a token the bridge does not know', async () => {
    const { ctx, log } = await harness({ config: { mcp: { tools: ['memory_search'] } } })
    ctx.tools.register(memorySearchTool())
    const agent = await agentOn(ctx, 'mcp-unknown', 'harness-fake', 'fake', 'm1')

    await send(agent, 'hello')
    const url = (log.opens[0]?.mcpServers?.[0]?.url ?? '').replace(/token=.*$/, 'token=0000')
    const listed = await mcpRequest(url, { jsonrpc: '2.0', id: 2, method: 'tools/list' })
    expect(listed.status).toBe(401)
  })

  it('leaves the engine without an endpoint when the profile disables it', async () => {
    const { ctx, log } = await harness({ config: { mcp: { enabled: false } } })
    const agent = await agentOn(ctx, 'mcp-off', 'harness-fake', 'fake', 'm1')

    await send(agent, 'hello')
    expect(log.opens[0]?.mcpServers).toBeUndefined()
    expect(log.opens[0]?.instructions).toContain('are not mounted in this engine')
  })

  it.each(['chat', 'plan', 'debug', 'agent'] as const)('gates external engine turns under %s answer mode', async mode => {
    const { ctx, log } = await harness()
    provideAnswerMode(ctx, () => mode)
    const agent = await agentOn(ctx, `answer-gate-${mode}`, 'harness-fake', 'fake', 'm1')
    const chunks = await streamTurn(ctx, agent, 'hello')
    if (mode === 'chat' || mode === 'plan') {
      expect(chunks.filter(chunk => chunk.type === 'text-delta')).toEqual([])
      expect(chunks.at(-1)).toMatchObject({
        type: 'finish', reason: { kind: 'error', failure: { code: 'HARNESS_ANSWER_MODE_RESTRICTED' } },
      })
      expect(log.opens).toHaveLength(0)
      expect(log.turns).toHaveLength(0)
      expect(log.conversations).toHaveLength(0)
    } else {
      expect(streamText(chunks)).toBe('engine:m1:hello')
      expect(log.opens).toHaveLength(1)
      expect(log.turns).toEqual([['hello']])
    }
  })

  it('fails closed when the answer mode service is malformed or unreadable', async () => {
    let index = 0
    for (const service of [
      { effectiveMode() { throw new Error('corrupt state') } },
      { effectiveMode: () => 'unknown' },
      {},
    ]) {
      const { ctx, log } = await harness()
      ctx.provide('answerMode' as never, service as never)
      const agent = await agentOn(ctx, `answer-broken-${index++}`, 'harness-fake', 'fake', 'm1')
      const chunks = await streamTurn(ctx, agent, 'hello')
      expect(chunks.at(-1)).toMatchObject({
        type: 'finish', reason: { kind: 'error', failure: { code: 'HARNESS_ANSWER_MODE_RESTRICTED' } },
      })
      expect(log.opens).toHaveLength(0)
      expect(log.turns).toHaveLength(0)
    }
  })

  it.each([
    ['chat', 'allow'],
    ['chat', 'ask'],
    ['plan', 'allow'],
    ['plan', 'ask'],
  ] as const)('denies an in-flight external permission request under %s when the preset is %s', async (mode, fallback) => {
    const { ctx, log } = await harness({ permission: { presets: {}, fallback } })
    let current: 'agent' | 'chat' | 'plan' = 'agent'
    provideAnswerMode(ctx, () => current)
    let approvals = 0
    ctx.provide('approval' as never, {
      async request() {
        approvals += 1
        return 'allowed-once' as const
      },
    } as never)
    const gate = Promise.withResolvers<void>()
    log.probePermission = { toolName: 'write', title: 'write file', before: gate.promise }
    const agent = await agentOn(ctx, `permission-${mode}-${fallback}`, 'harness-fake', 'fake', 'm1')
    const pending = streamTurn(ctx, agent, 'permission')
    await waitFor(() => log.turns.length === 1)
    current = mode
    gate.resolve()
    const chunks = await pending
    expect(log.decisions).toEqual(['deny'])
    expect(approvals).toBe(0)
    expect(streamText(chunks)).toBe('decision:deny')
  })

  it.each(['agent', 'debug'] as const)('keeps the configured permission policy under %s answer mode', async mode => {
    for (const [fallback, expected, approvalsExpected] of [
      ['allow', 'allow', 0],
      ['ask', 'allow', 1],
      ['reject', 'deny', 0],
    ] as const) {
      const { ctx, log } = await harness({ permission: { presets: {}, fallback } })
      provideAnswerMode(ctx, () => mode)
      let approvals = 0
      ctx.provide('approval' as never, {
        async request() {
          approvals += 1
          return 'allowed-once' as const
        },
      } as never)
      log.probePermission = { toolName: 'write', title: 'write file' }
      const agent = await agentOn(ctx, `permission-${mode}-${fallback}`, 'harness-fake', 'fake', 'm1')
      const chunks = await streamTurn(ctx, agent, 'permission')
      expect(log.decisions).toEqual([expected])
      expect(approvals).toBe(approvalsExpected)
      expect(streamText(chunks)).toBe(`decision:${expected}`)
    }
  })

  it.each(['chat', 'plan'] as const)('rejects the next turn after switching to %s and drops the old conversation', async mode => {
    const { ctx, log } = await harness()
    let current: 'agent' | 'chat' | 'plan' = 'agent'
    provideAnswerMode(ctx, () => current)
    const agent = await agentOn(ctx, `switch-${mode}`, 'harness-fake', 'fake', 'm1')
    expect(streamText(await streamTurn(ctx, agent, 'first'))).toBe('engine:m1:first')
    expect(log.opens).toHaveLength(1)
    expect(log.turns).toEqual([['first']])
    const old = log.conversations[0]!
    current = mode
    const blocked = await streamTurn(ctx, agent, 'second')
    expect(blocked.at(-1)).toMatchObject({
      type: 'finish', reason: { kind: 'error', failure: { code: 'HARNESS_ANSWER_MODE_RESTRICTED' } },
    })
    expect(log.opens).toHaveLength(1)
    expect(log.turns).toEqual([['first']])
    expect(log.decisions ?? []).toEqual([])
    expect(log.closes).toBe(1)
    await expect(old.closed).resolves.toBeUndefined()
    expect(ctx.harness.processStatus(agent.id)).toBeNull()

    current = 'agent'
    expect(streamText(await streamTurn(ctx, agent, 'third'))).toBe('engine:m1:third')
    expect(log.opens).toHaveLength(2)
    expect(log.opens[1]?.resume).toEqual({ externalSessionId: 'conversation-1' })
    expect(log.turns).toEqual([['first'], ['third']])
  })

  it('reports HARNESS_ANSWER_MODE_RESTRICTED for a restricted external model step without opening the engine', async () => {
    const { ctx, log } = await harness()
    provideAnswerMode(ctx, () => 'plan')
    const agent = await agentOn(ctx, 'restricted-step', 'harness-fake', 'fake', 'm1')
    await send(agent, 'hello')
    const ended = (await events(agent, 'turn/end')).at(-1)
    expect(ended?.data).toMatchObject({
      reason: { kind: 'error', error: { code: 'HARNESS_ANSWER_MODE_RESTRICTED' } },
    })
    expect(log.opens).toHaveLength(0)
    expect(log.turns).toHaveLength(0)
  })
})
