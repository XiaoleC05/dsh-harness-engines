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
import type { HarnessEngine, HarnessEngineConversation, HarnessEngineEvent, HarnessEngineImage, HarnessEngineOpenRequest, HarnessEngineTurnOutcome, HarnessPermissionPolicy } from '../src/types.ts'
import type { HarnessSubagent } from '../src/preferences.ts'
import type { HarnessSubagentSessionEvent } from '../src/types.ts'
import { SUBAGENT_TRANSCRIPT_TEXT_LIMIT, SUBAGENT_TRANSCRIPT_TOOL_LIMIT, subagentChildId } from '../src/subagent-sessions.ts'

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
  /** Optional per-turn custom script; returning undefined falls back to the default fake behavior. */
  turnScript?: (turn: { readonly text: readonly string[]; emit(event: HarnessEngineEvent): void; readonly signal: AbortSignal }, index: number) => Promise<HarnessEngineTurnOutcome | undefined> | undefined
  /** Subagent snapshot reported by the fake conversation. */
  subagents?: readonly HarnessSubagent[]
  /** Listeners registered by the route on the read-only child transcript channel. */
  subagentListeners?: Array<(event: HarnessSubagentSessionEvent) => void>
  /** Await this gate after the steps are emitted and before the turn settles. */
  holdSteps?: Promise<void>
  /** Invoked synchronously inside fake conversation close(), before closed resolves. */
  onClose?: () => void
  /** Short enable-idle test override for the fake engine's idle release timeout. */
  idleTimeoutMs?: number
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
    idleTimeoutMs: log.idleTimeoutMs ?? 60_000,
    open: (request) => {
      log.opens.push(request)
      if (log.loseSession && request.resume) throw Object.assign(new Error('lost'), { code: 'HARNESS_ENGINE_SESSION_LOST' })
      const ended = Promise.withResolvers<void>()
      const conversation: HarnessEngineConversation = {
        externalSessionId: request.resume?.externalSessionId ?? `conversation-${log.opens.length}`,
        closed: ended.promise,
        get subagents() { return log.subagents },
        set subagents(value) { log.subagents = value },
        observeSubagentSessions(listener) {
          (log.subagentListeners ??= []).push(listener)
          return () => {
            const index = log.subagentListeners?.indexOf(listener) ?? -1
            if (index >= 0) log.subagentListeners?.splice(index, 1)
          }
        },
        close: () => {
          log.closes = (log.closes ?? 0) + 1
          log.onClose?.()
          ended.resolve()
          return Promise.resolve()
        },
        turn: async (turn) => {
          log.turns.push([...turn.text])
          log.images.push([...turn.images])
          turn.delivered()
          if (log.turnScript !== undefined) {
            const scripted = await log.turnScript({ text: turn.text, emit: event => turn.emit(event), signal: turn.signal }, log.turns.length - 1)
            if (scripted !== undefined) return scripted
          }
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
  readonly root: string | undefined
}

const contexts: Context[] = []
const directories: string[] = []

afterEach(async () => {
  for (const ctx of contexts.splice(0)) await ctx.fiber.dispose()
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true })
})

async function harness(options: { config?: Config; presets?: readonly string[]; attachments?: boolean; hang?: boolean; children?: boolean; auxiliary?: boolean; native?: boolean; permission?: HarnessPermissionPolicy; root?: string; idleTimeoutMs?: number } = {}): Promise<Harness> {
  const ctx = new Context()
  contexts.push(ctx)
  ctx.baseUrl = new URL('./', import.meta.url).href
  await ctx.plugin(Loader)
  ctx.loader.builtins.group = Group
  await mountAgentLoopTestDependencies(ctx, { workingDirectory: !!options.children })
  let persistedRoot: string | undefined
  if (options.children) {
    const root = options.root ?? mkdtempSync(join(tmpdir(), 'dsh-harness-children-'))
    persistedRoot = root
    if (options.root === undefined) directories.push(root)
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
  const log: EngineLog = { opens: [], turns: [], images: [], aborted: [], conversations: [], decisions: [], closes: 0, ...options.idleTimeoutMs === undefined ? {} : { idleTimeoutMs: options.idleTimeoutMs } }
  const engine = ctx.plugin({
    inject: ['harness'],
    apply: (child: Context) => {
      child.harness.registerEngine(fakeEngine(log, { hang: options.hang, auxiliary: options.auxiliary, permission: options.permission }))
    },
  })
  await engine
  return { ctx, log, engine, nativeRequests: nativeAdapter.requests, root: persistedRoot }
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

async function waitUntil(predicate: () => Promise<boolean>): Promise<void> {
  for (let attempt = 0; attempt < 300; attempt += 1) {
    if (await predicate()) return
    await new Promise(resolve => setTimeout(resolve, 5))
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

  it('publishes the plugin-owned modelSelectionLock projection on DSH 0.4', async () => {
    const { ctx } = await harness()
    const agent = await agentOn(ctx, 'projection-lock', 'standard', 'alpha', 'a')
    // DSH 0.4 no longer declares this key in its host projection map; the plugin registers and publishes it.
    expect(ctx.sessionProjections.getProjections(agent.session).values.modelSelectionLock).toBeNull()
    await send(agent, 'hello')
    expect(ctx.sessionProjections.getProjections(agent.session).values.modelSelectionLock).toEqual({
      selection: { provider: 'alpha', model: 'a' },
    })
  })

  it('enforces the model lock through agent.model.select when the host does not emit api-session/model-selecting', async () => {
    const { ctx } = await harness()
    const agent = await agentOn(ctx, 'guard-only-lock', 'standard', 'alpha', 'a')
    expect(() => agent.model.select({ provider: 'beta', model: 'b' })).not.toThrow()
    expect(agent.model.current()).toMatchObject({ provider: 'beta', model: 'b' })
    await send(agent, 'hello')
    expect(ctx.harness.bindingOf(agent.session)).toEqual({ engine: 'deepseek-harness', preset: 'standard', provider: 'beta', model: 'b' })
    // The 0.4 Host calls agent.model.select directly; no api-session/model-selecting event is dispatched.
    expect(() => agent.model.select({ provider: 'alpha', model: 'a' })).toThrow('已锁定')
    expect(agent.model.current()).toMatchObject({ provider: 'beta', model: 'b' })
    // Older Hosts still dispatch the removed event, which keeps its refusal.
    expect(ctx.bail('api-session/model-selecting', agent, { provider: 'alpha', model: 'a' }))
      .toEqual({ reason: expect.stringContaining('已锁定为 DeepSeek Harness · beta/b') })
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

  it('omits impossible process occupancy and trusts a wider configured window', async () => {
    const { ctx, log } = await harness()
    const agent = await agentOn(ctx, 'engine-context-bounds', 'harness-fake', 'fake', 'm2')
    await send(agent, 'hello')
    Object.assign(log.conversations[0]!, { contextWindow: 128_000, contextUsed: 200_000 })
    expect(ctx.harness.processStatus(agent.id)).toMatchObject({ contextWindow: 256_000, contextUsed: 200_000 })
    Object.assign(log.conversations[0]!, { contextUsed: 600_000 })
    const status = ctx.harness.processStatus(agent.id)
    expect(status?.contextWindow).toBe(256_000)
    expect(status?.contextUsed).toBeUndefined()
  })

  it('keeps the last single-request usage when a billing-only usage event settles the round', async () => {
    const { ctx, log } = await harness()
    log.turnScript = async ({ emit }) => {
      emit({ kind: 'step', startedAt: 100, firstTokenAt: 120, completedAt: 150, usage: {
        inputTokens: 600, outputTokens: 50, cacheReadTokens: 300, cacheWriteTokens: 10, totalTokens: 960,
      } })
      emit({ kind: 'usage', turnUsage: {
        inputTokens: 600, outputTokens: 50, cacheReadTokens: 300, cacheWriteTokens: 10, totalTokens: 960,
      } })
      emit({ kind: 'text', text: 'done' })
      return { kind: 'completed' }
    }
    const agent = await agentOn(ctx, 'engine-billing-only-usage', 'harness-fake', 'fake', 'm1')
    await send(agent, 'usage')
    const messages = await events(agent, 'assistant/message')
    expect(messages.at(-1)?.data.usage).toMatchObject({
      inputTokens: 600, outputTokens: 50, cacheReadTokens: 300, cacheWriteTokens: 10, totalTokens: 960,
    })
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
    // The durable call record carries tool facts only — no engine identity.
    expect(calls[0]?.data).toMatchObject({ name: 'harness_external', arguments: JSON.stringify({ action: 'Read file', kind: 'read' }) })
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
    expect(calls[0]?.data).toMatchObject({ name: 'harness_external', arguments: JSON.stringify({ action: 'Long command', kind: 'execute' }) })
    expect(results).toHaveLength(1)
    expect(results[0]?.data.message).toMatchObject({ isError: true, content: [{ type: 'text', text: '执行失败' }] })
    expect((await events(agent, 'plugin:harness/turn')).at(-1)?.data).toMatchObject({
      status: 'cancelled', tools: [{ id: 'open-1', status: 'failed' }],
    })
  })

  it('distinguishes a missing final notification from a failed command when a turn succeeds', async () => {
    const { ctx, log } = await harness()
    log.turnScript = async ({ emit }) => {
      emit({ kind: 'tool', callId: 'unknown', title: 'Read', status: 'in_progress' })
      emit({ kind: 'tool', callId: 'error', title: 'Build', status: 'in_progress', detail: { exitCode: 2 } })
      emit({ kind: 'text', text: 'finished' })
      return { kind: 'completed' }
    }
    const agent = await agentOn(ctx, 'incomplete-results', 'harness-fake', 'fake', 'm1')
    await send(agent, 'run')
    const results = (await events(agent, 'tool/result')).map(event => event.data.message)
    expect(results.map(result => result.isError)).toEqual([false, true])
    expect(textOf(results[0]!.content)).toContain('未报告')
    expect(textOf(results[1]!.content)).toContain('2')
    expect(ctx.harness.processStatus(agent.id)?.tools?.map(tool => tool.status)).toEqual(['completed', 'failed'])
  })

  it('keeps the first terminal result across step boundaries and ignores contradictory late events', async () => {
    const { ctx, log } = await harness()
    log.turnScript = async ({ emit }) => {
      emit({ kind: 'tool', callId: 'ok', title: 'Read', status: 'completed' })
      emit({ kind: 'tool', callId: 'bad', title: 'Build', status: 'failed', detail: { error: 'build failed' } })
      emit({ kind: 'text', text: 'next step' })
      emit({ kind: 'tool', callId: 'ok', title: 'Read', status: 'failed' })
      emit({ kind: 'tool', callId: 'bad', title: 'Build', status: 'completed' })
      emit({ kind: 'text', text: 'done' })
      return { kind: 'completed' }
    }
    const agent = await agentOn(ctx, 'terminal-race', 'harness-fake', 'fake', 'm1')
    await send(agent, 'run')
    expect(ctx.harness.processStatus(agent.id)?.tools?.map(tool => tool.status)).toEqual(['completed', 'failed'])
    expect((await events(agent, 'tool/result')).map(event => event.data.message.isError)).toEqual([false, true])
    expect((await events(agent, 'plugin:harness/turn')).at(-1)?.data).toMatchObject({
      tools: [{ id: 'ok', status: 'completed' }, { id: 'bad', status: 'failed' }],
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
      action: 'Run tests', kind: 'execute', tool: 'bash', description: 'Run tests',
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
  it('assembles the tool SDK for only the entries exposed by the current MCP endpoint', async () => {
    const { ctx, log } = await harness({ config: { mcp: { tools: ['memory_search'] } } })
    const search = memorySearchTool()
    ctx.tools.register(search)
    ctx.tools.register({ ...search, name: 'private_tool' })
    ctx.systemPrompt.section({
      name: 'tools:sdk', order: 800, interpolate: false,
      text: ({ toolStep }) => toolStep?.declares(search)
        ? 'SDK bindings ' + toolStep.declarations.map(definition => definition.name).join(' ') : '',
    })
    ctx.systemPrompt.section({
      name: 'tools:ptc-only', order: 799,
      text: ({ toolStep }) => toolStep ? 'Host native transport is the only direct tool' : '',
    })
    const agent = await agentOn(ctx, 'sdk-declarations', 'harness-fake', 'fake', 'm1')
    await send(agent, 'use tools')
    const prompt = log.opens[0]?.instructions
    expect(prompt).toContain('SDK bindings memory_search')
    expect(prompt).not.toContain('private_tool')
    expect(prompt).not.toContain('only direct tool')
  })

  it('executes each queued program once through the live registry and preserves the native result pairs', async () => {
    const { ctx, log } = await harness()
    let active = false
    const runs: string[] = []
    ctx.tools.register({
      ...memorySearchTool(), name: 'cua_run_code',
      execute: async args => {
        if (active) throw new Error('overlapping programs')
        active = true
        const { query } = args as { query: string }
        runs.push(query)
        await new Promise(resolve => setTimeout(resolve, 30))
        active = false
        return query
      },
    })
    const agent = await agentOn(ctx, 'program-queue', 'harness-fake', 'fake', 'm1')
    const replies: string[] = []
    log.invoke = async url => {
      replies.push(...await Promise.all(['one', 'two', 'three'].map(query => callTool(url, 'cua_run_code', { query }))))
    }
    await send(agent, 'parallel')
    expect(replies).toEqual(['one', 'two', 'three'])
    expect(runs.sort()).toEqual(['one', 'three', 'two'])
    const calls = await events(agent, 'tool/call')
    expect(calls).toHaveLength(3)
    expect((await events(agent, 'tool/result')).map(row => row.data.message.toolCallId)).toEqual(calls.map(row => row.data.callId))
  })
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
    expect(log.opens[0]?.instructions).toContain('exact MCP tool names')
    expect(log.opens[0]?.instructions).not.toContain('Use tools/list')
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

interface AssistantData { readonly turn?: number; readonly step?: number; readonly message?: { readonly role?: string; readonly content?: readonly { readonly type: string; readonly text?: string; readonly thinking?: string; readonly name?: string; readonly id?: string }[] }; readonly stream?: readonly unknown[]; readonly interrupted?: boolean; readonly usage?: unknown }
interface ToolCallData { readonly turn?: number; readonly step?: number; readonly callId?: string; readonly name?: string; readonly arguments?: string }
interface ToolResultData { readonly message?: { readonly toolCallId?: string; readonly isError?: boolean } }

async function assistantEvents(agent: Agent): Promise<readonly AssistantData[]> {
  return (await events(agent, 'assistant/message')).map(event => event.data as AssistantData)
}

function replyMessages(messages: readonly AssistantData[]): AssistantData[] {
  return messages.filter(data => !(data.message?.content ?? []).some(block => block.type === 'tool-call'))
}

describe('engine step grammar and subagent child sessions', () => {
  it('maps reasoning, commentary, tool rounds and the final answer into native steps with paired tool cards', async () => {
    const first = await harness({ children: true })
    const { ctx, log } = first
    const agent = await agentOn(ctx, 'zcode-grammar', 'harness-fake', 'fake', 'm1')
    log.turnScript = async ({ emit }) => {
      emit({ kind: 'reasoning', text: 'Think one' })
      emit({ kind: 'text', text: 'Reading the file', phase: 'commentary' })
      emit({ kind: 'tool', callId: 'call-1', title: 'Read a', toolKind: 'read', status: 'in_progress' })
      emit({ kind: 'tool', callId: 'call-1', title: 'Read a', toolKind: 'read', status: 'completed' })
      emit({ kind: 'step', closed: true, usage: { inputTokens: 7, outputTokens: 3, totalTokens: 10 } })
      emit({ kind: 'reasoning', text: 'Think two' })
      emit({ kind: 'text', text: 'Applying the edit', phase: 'commentary' })
      emit({ kind: 'tool', callId: 'call-2', title: 'Edit b', toolKind: 'edit', status: 'in_progress' })
      emit({ kind: 'tool', callId: 'call-2', title: 'Edit b', toolKind: 'edit', status: 'completed' })
      emit({ kind: 'step', closed: true })
      emit({ kind: 'reasoning', text: 'Think three' })
      emit({ kind: 'text', text: 'All done.', phase: 'answer' })
      return { kind: 'completed' }
    }
    await send(agent, 'do the work')

    const starts = (await events(agent, 'step/start')).map(event => event.data as { turn?: number; step?: number })
    expect(starts.map(({ turn, step }) => ({ turn, step }))).toEqual([{ turn: 1, step: 1 }, { turn: 1, step: 2 }, { turn: 1, step: 3 }])
    const ends = (await events(agent, 'step/end')).map(event => event.data as { turn?: number; step?: number })
    expect(ends.map(({ turn, step }) => ({ turn, step }))).toEqual([{ turn: 1, step: 1 }, { turn: 1, step: 2 }, { turn: 1, step: 3 }])

    const allMessages = await assistantEvents(agent)
    const replies = replyMessages(allMessages)
    expect(replies.map(({ turn, step }) => ({ turn, step }))).toEqual([{ turn: 1, step: 1 }, { turn: 1, step: 2 }, { turn: 1, step: 3 }])
    expect(replies[0]?.message?.content).toEqual([
      { type: 'reasoning', text: 'Think one' },
      { type: 'text', text: 'Reading the file' },
    ])
    expect(replies[1]?.message?.content).toEqual([
      { type: 'reasoning', text: 'Think two' },
      { type: 'text', text: 'Applying the edit' },
    ])
    expect(replies[2]?.message?.content).toEqual([
      { type: 'reasoning', text: 'Think three' },
      { type: 'text', text: 'All done.' },
    ])
    // The last step is the native latestAnswer shape: reply content and no tool-call block.
    expect(replies[2]?.message?.content?.some(block => block.type === 'tool-call')).toBe(false)
    expect(textOf(replies[2]?.message?.content ?? [])).toBe('All done.')
    // Usage reported at the first closed round survives on its assistant message.
    expect(replies[0]?.usage).toMatchObject({ inputTokens: 7, outputTokens: 3 })
    // Derived model history has exactly three assistant replies, never a tool-call block on them.
    const derived = agent.session.deriveMessages().filter((message): message is Extract<Message, { role: 'assistant' }> => message.role === 'assistant')
    const plainDerived = derived.filter(message => message.content.every(block => block.type !== 'tool-call'))
    expect(plainDerived.map(message => textOf(message.content))).toEqual(['Reading the file', 'Applying the edit', 'All done.'])

    const raw = await agent.session.readEvents()
    const calls = raw.filter(event => event.type === 'tool/call')
    const results = raw.filter(event => event.type === 'tool/result')
    expect(calls).toHaveLength(2)
    expect(results).toHaveLength(2)
    expect(calls.map(event => event.data as ToolCallData)).toMatchObject([
      { turn: 1, step: 1, name: 'harness_external' },
      { turn: 1, step: 2, name: 'harness_external' },
    ])
    for (const callEvent of calls) {
      const call = callEvent.data as ToolCallData
      const index = raw.indexOf(callEvent)
      const broadcast = raw[index - 1]
      expect(broadcast?.type).toBe('assistant/message')
      const blocks = (broadcast?.data as AssistantData).message?.content ?? []
      expect(blocks.some(block => block.type === 'tool-call' && block.id === call.callId)).toBe(true)
      const result = raw[index + 1]
      expect(result?.type).toBe('tool/result')
      expect((result?.data as ToolResultData).message?.toolCallId).toBe(call.callId)
      expect((result?.data as ToolResultData).message?.isError).not.toBe(true)
      expect(result?.seq).toBeGreaterThan(callEvent.seq)
    }
    // Synthetic broadcasts carry no reply text, so they never become final-answer candidates.
    for (const data of allMessages) {
      if ((data.message?.content ?? []).some(block => block.type === 'tool-call')) expect(data.message?.content?.every(block => block.type === 'tool-call')).toBe(true)
    }
    const ended = (await events(agent, 'turn/end')).at(-1)?.data as { reason?: { kind?: string } } | undefined
    expect(ended?.reason?.kind).toBe('completed')

    // Durable replay without live chunks: a fresh runtime reads the same persisted parent and child logs.
    const root = first.root!
    const rawBefore = raw.map(event => ({ type: event.type, turn: (event.data as { turn?: number }).turn, step: (event.data as { step?: number }).step }))
    await ctx.fiber.dispose()
    contexts.splice(contexts.indexOf(ctx), 1)
    const second = await harness({ children: true, root })
    const dataService = (second.ctx as unknown as { get(key: string): unknown }).get('sessionData') as { open(id: string, options: { mode: 'read' }): Promise<{ readEvents(): Promise<readonly { type: string; data: unknown }[]>; close(): Promise<void> }> }
    const replay = await dataService.open(agent.id, { mode: 'read' })
    const replayed = await replay.readEvents()
    await replay.close()
    expect(replayed.map(event => ({ type: event.type, turn: (event.data as { turn?: number }).turn, step: (event.data as { step?: number }).step }))).toEqual(rawBefore)
    const replayReplies = replayed.filter(event => event.type === 'assistant/message').map(event => event.data as AssistantData).filter(data => !(data.message?.content ?? []).some(block => block.type === 'tool-call'))
    expect(replayReplies.map(data => textOf(data.message?.content ?? []))).toEqual(['Reading the file', 'Applying the edit', 'All done.'])
  })

  it('keeps a single request with reasoning and one answer in one step and records no tool cards', async () => {
    const { ctx, log } = await harness()
    const agent = await agentOn(ctx, 'single-step', 'harness-fake', 'fake', 'm1')
    log.turnScript = async ({ emit }) => {
      emit({ kind: 'reasoning', text: 'Only thought' })
      emit({ kind: 'text', text: 'Only answer', phase: 'answer' })
      return { kind: 'completed' }
    }
    await send(agent, 'simple')
    expect((await events(agent, 'step/start')).map(event => event.data)).toMatchObject([{ turn: 1, step: 1 }])
    expect((await events(agent, 'step/end')).map(event => event.data)).toMatchObject([{ turn: 1, step: 1 }])
    const replies = replyMessages(await assistantEvents(agent))
    expect(replies).toHaveLength(1)
    expect(replies[0]).toMatchObject({ turn: 1, step: 1, message: { content: [{ type: 'reasoning', text: 'Only thought' }, { type: 'text', text: 'Only answer' }] } })
    expect(await events(agent, 'tool/call')).toHaveLength(0)
    expect(await events(agent, 'tool/result')).toHaveLength(0)
    expect(await events(agent, 'assistant/message')).toHaveLength(1)
  })

  it('keeps an empty-content tool-only request as one step with no invented answer text', async () => {
    const { ctx, log } = await harness()
    const agent = await agentOn(ctx, 'tool-only', 'harness-fake', 'fake', 'm1')
    log.turnScript = async ({ emit }) => {
      emit({ kind: 'tool', callId: 'solo', title: 'Run', toolKind: 'execute', status: 'in_progress' })
      emit({ kind: 'tool', callId: 'solo', title: 'Run', toolKind: 'execute', status: 'completed' })
      emit({ kind: 'step', closed: true })
      emit({ kind: 'text', text: 'Result after tool', phase: 'answer' })
      return { kind: 'completed' }
    }
    await send(agent, 'run it')
    expect((await events(agent, 'step/start')).map(event => event.data)).toMatchObject([{ turn: 1, step: 1 }, { turn: 1, step: 2 }])
    const replies = replyMessages(await assistantEvents(agent))
    expect(replies.map(data => textOf(data.message?.content ?? []))).toEqual(['', 'Result after tool'])
    expect(replies[0]?.message?.content ?? []).toEqual([])
    const calls = await events(agent, 'tool/call')
    expect(calls).toHaveLength(1)
    expect(calls[0]?.data).toMatchObject({ turn: 1, step: 1, name: 'harness_external' })
  })

  it('keeps the received prefix on engine failure and ends the turn as an error exactly once', async () => {
    const { ctx, log } = await harness()
    const agent = await agentOn(ctx, 'failed-prefix', 'harness-fake', 'fake', 'm1')
    log.turnScript = async ({ emit }) => {
      emit({ kind: 'reasoning', text: 'Considered' })
      emit({ kind: 'text', text: 'Partial before failure', phase: 'answer' })
      return { kind: 'failed', code: 'HARNESS_ENGINE_TURN_FAILED', message: 'engine failed' }
    }
    await send(agent, 'fail please')
    const replies = replyMessages(await assistantEvents(agent))
    expect(replies).toHaveLength(1)
    expect(replies[0]?.interrupted).toBeUndefined()
    expect(replies[0]?.message?.content).toEqual([
      { type: 'reasoning', text: 'Considered' },
      { type: 'text', text: 'Partial before failure' },
    ])
    expect((await events(agent, 'step/start')).map(event => event.data)).toMatchObject([{ turn: 1, step: 1 }])
    expect((await events(agent, 'step/end')).map(event => event.data)).toMatchObject([{ turn: 1, step: 1 }])
    expect((await events(agent, 'turn/end')).map(event => event.data)).toMatchObject([
      { reason: { kind: 'error' } },
    ])
  })

  it('settles a mid-stream host cancellation as one interrupted message and closes the open tool as failed', async () => {
    const { ctx, log } = await harness()
    const agent = await agentOn(ctx, 'cancel-prefix', 'harness-fake', 'fake', 'm1')
    const entered = Promise.withResolvers<void>()
    log.turnScript = async ({ emit, signal }, index) => {
      if (index > 0) {
        emit({ kind: 'text', text: 'Recovered' })
        return { kind: 'completed' }
      }
      emit({ kind: 'reasoning', text: 'Thinking live' })
      emit({ kind: 'text', text: 'Visible prefix', phase: 'commentary' })
      emit({ kind: 'tool', callId: 'open-1', title: 'Long command', toolKind: 'execute', status: 'in_progress' })
      entered.resolve()
      return await new Promise(resolve => { signal.addEventListener('abort', () => resolve({ kind: 'cancelled' }), { once: true }) })
    }
    const running = send(agent, 'cancel me')
    await entered.promise
    await tick()
    agent.cancel({ kind: 'user' })
    await running
    const replies = replyMessages(await assistantEvents(agent))
    expect(replies).toHaveLength(1)
    expect(replies[0]?.interrupted).toBe(true)
    expect(textOf(replies[0]?.message?.content ?? [])).toBe('Visible prefix')
    expect(replies[0]?.message?.content?.some(block => block.type === 'reasoning')).toBe(true)
    const calls = await events(agent, 'tool/call')
    const results = await events(agent, 'tool/result')
    expect(calls).toHaveLength(1)
    expect(results).toHaveLength(1)
    expect((results[0]?.data as ToolResultData).message).toMatchObject({ toolCallId: (calls[0]?.data as ToolCallData).callId, isError: true })
    expect((await events(agent, 'turn/end')).at(-1)?.data).toMatchObject({ reason: { kind: 'aborted', reason: { kind: 'user' } } })
    expect((await events(agent, 'step/end'))).toHaveLength(1)
    // The next turn is unaffected by the cancelled run's state.
    await send(agent, 'try again')
    expect(replyMessages(await assistantEvents(agent)).at(-1)?.message?.content).toEqual([{ type: 'text', text: 'Recovered' }])
  })

  it('bridges engine subagents into durable read-only child sessions with native transcripts and idempotent catalog metadata', async () => {
    const { ctx, log } = await harness({ children: true })
    const parent = await agentOn(ctx, 'parent-bridge', 'harness-fake', 'fake', 'm1')
    log.subagents = [
      { id: 'child-a', name: 'Explorer', role: 'explore', status: 'running', model: 'm1', startedAt: 1000, prompt: 'SNAPSHOT_ONLY_CHILD_PROMPT', reply: 'SNAPSHOT_ONLY_CHILD_REPLY' } as HarnessSubagent,
      { id: 'child-b', status: 'completed', finishedAt: 2000, transcript: 'SNAPSHOT_ONLY_TRANSCRIPT' } as HarnessSubagent,
    ]
    log.turnScript = async ({ emit }) => {
      const push = (event: HarnessSubagentSessionEvent): void => {
        expect(log.subagentListeners?.length).toBe(1)
        log.subagentListeners![0]!(event)
      }
      push({ kind: 'start', subagentId: 'child-a', name: 'Explorer', role: 'explore', model: 'm1', startedAt: 1000 })
      push({ kind: 'prompt', subagentId: 'child-a', text: 'SECRET_CHILD_PROMPT' })
      push({ kind: 'reasoning', subagentId: 'child-a', text: 'SECRET_CHILD_THOUGHT' })
      push({ kind: 'text', subagentId: 'child-a', text: 'Checking files ', phase: 'commentary' })
      push({ kind: 'text', subagentId: 'child-a', text: 'now', phase: 'commentary' })
      push({ kind: 'tool', subagentId: 'child-a', callId: 'tool-a', title: 'Read file', toolKind: 'read', status: 'in_progress', detail: { name: 'read', input: { file_path: 'SECRET_PATH.txt' } } })
      push({ kind: 'tool', subagentId: 'child-a', callId: 'tool-a', title: 'Read file', toolKind: 'read', status: 'completed', detail: { name: 'read', input: { file_path: 'SECRET_PATH.txt' }, output: 'SECRET_TOOL_OUTPUT', exitCode: 0 } })
      push({ kind: 'text', subagentId: 'child-a', text: 'SECRET_CHILD_REPLY', phase: 'answer' })
      push({ kind: 'end', subagentId: 'child-a', status: 'completed', finishedAt: 2000, durationMs: 1000, tokens: 42 })
      push({ kind: 'start', subagentId: 'child-b' })
      push({ kind: 'prompt', subagentId: 'child-b', text: 'SECRET_B_PROMPT' })
      push({ kind: 'text', subagentId: 'child-b', text: 'SECRET_B_REPLY', phase: 'answer' })
      push({ kind: 'end', subagentId: 'child-b', status: 'completed', finishedAt: 2000 })
      emit({ kind: 'text', text: 'Parent turn done', phase: 'answer' })
      return { kind: 'completed' }
    }
    await send(parent, 'delegate')
    const firstStatus = ctx.harness.processStatus(parent.id)!
    const parentId = parent.session.header.id
    const childA = firstStatus.subagents?.[0]?.sessionId
    const childB = firstStatus.subagents?.[1]?.sessionId
    expect(childA).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
    expect(childB).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
    expect(childA).not.toBe(childB)
    const sessionA = () => ctx.sessions.get(brandString<SessionId>(childA!))
    const sessionB = () => ctx.sessions.get(brandString<SessionId>(childB!))
    // Repeated snapshots keep the same ids and append no duplicate catalog rows or child events.
    for (let attempt = 0; attempt < 200; attempt++) {
      ctx.harness.processStatus(parent.id)
      const a = await sessionA()?.readEvents()
      const b = await sessionB()?.readEvents()
      if (a?.some(event => event.type === 'turn/end') === true && b?.some(event => event.type === 'turn/end') === true) break
      await new Promise(resolve => setTimeout(resolve, 5))
    }
    const ownA = await sessionA()!.readEvents()
    const ownB = await sessionB()!.readEvents()
    for (let attempt = 0; attempt < 10; attempt++) { ctx.harness.processStatus(parent.id); await tick() }
    expect(ctx.harness.processStatus(parent.id)?.subagents?.map(agent => agent.sessionId)).toEqual([childA, childB])
    expect(ctx.harness.processStatus(parent.id)?.subagents?.map(agent => agent.id)).toEqual(['child-a', 'child-b'])
    expect((await sessionA()!.readEvents()).map(event => event.seq)).toEqual(ownA.map(event => event.seq))
    expect((await sessionB()!.readEvents()).map(event => event.seq)).toEqual(ownB.map(event => event.seq))
    const catalog = (await events(parent, 'subagent/catalog')).map(event => event.data as Record<string, unknown>)
    expect(catalog).toHaveLength(2)
    expect(catalog.map(entry => Object.keys(entry).sort())).toEqual([
      ['childCreatedAt', 'childId', 'label', 'mode', 'version'],
      ['childCreatedAt', 'childId', 'mode', 'version'],
    ])
    expect(catalog[0]).toMatchObject({ version: 1, childId: childA, mode: 'one-shot', label: 'Explorer' })
    expect(catalog[1]).toMatchObject({ version: 1, childId: childB, mode: 'one-shot' })
    expect(catalog[1]?.label).toBeUndefined()
    expect(catalog[0]?.name).toBeUndefined()
    // Both children are real live Sessions with lineage headers; each owns a native transcript log.
    for (const [childId, entry, session] of [[childA!, catalog[0]!, sessionA()!], [childB!, catalog[1]!, sessionB()!]] as const) {
      expect(session).toBeDefined()
      expect(session.header).toMatchObject({ id: childId, parentSession: parentId, origin: 'subagent', delegationDepth: 1, createdAt: entry.childCreatedAt })
      expect(session.header.cwd).toBe(parent.session.header.cwd)
      expect(session.header.agentPreset).toBeUndefined()
    }
    expect(ownA.map(event => event.type)).toEqual([
      'subagent/descriptor',
      'turn/start', 'user/message',
      'step/start', 'assistant/message', 'assistant/message', 'tool/call', 'tool/result', 'step/end',
      'step/start', 'assistant/message', 'step/end',
      'turn/end',
    ])
    expect(ownA[0]?.data).toMatchObject({ version: 3, mode: 'one-shot', provider: 'harness-engine:fake', label: 'Explorer' })
    expect(ownA.filter(event => event.type === 'step/start').map(event => event.data)).toMatchObject([{ turn: 1, step: 1 }, { turn: 1, step: 2 }])
    const ownAMessages = ownA.filter(event => event.type === 'assistant/message').map(event => event.data as AssistantData)
    const ownAReplies = replyMessages(ownAMessages)
    expect(ownAReplies.map(data => ({ step: data.step, content: data.message?.content }))).toEqual([
      { step: 1, content: [{ type: 'reasoning', text: 'SECRET_CHILD_THOUGHT' }, { type: 'text', text: 'Checking files now' }] },
      { step: 2, content: [{ type: 'text', text: 'SECRET_CHILD_REPLY' }] },
    ])
    const advertised = ownAMessages.find(data => (data.message?.content ?? []).some(block => block.type === 'tool-call'))
    expect(advertised).toMatchObject({ turn: 1, step: 1, message: { content: [{ type: 'tool-call', name: 'harness_external' }] } })
    const ownACalls = ownA.filter(event => event.type === 'tool/call')
    const ownAResults = ownA.filter(event => event.type === 'tool/result')
    expect(ownACalls).toHaveLength(1)
    expect(ownAResults).toHaveLength(1)
    const ownACall = ownACalls[0]?.data as ToolCallData
    expect(ownACall).toMatchObject({ turn: 1, step: 1, name: 'harness_external' })
    expect(ownACall.arguments).toContain('Read file')
    // Child transcript call records carry tool facts only — no engine identity.
    expect(ownACall.arguments).not.toContain('engine')
    expect(JSON.stringify(ownACall.arguments)).not.toContain('SECRET_CHILD_REPLY')
    expect((ownAResults[0]?.data as ToolResultData).message).toMatchObject({ toolCallId: ownACall.callId, isError: false })
    expect((ownAResults[0]?.data as { meta?: { harnessExternal?: { detail?: { output?: string } } } }).meta?.harnessExternal?.detail?.output).toBe('SECRET_TOOL_OUTPUT')
    expect(ownA.filter(event => event.type === 'turn/end').map(event => event.data)).toMatchObject([{ turn: 1, reason: { kind: 'completed' } }])
    // Native message derivation sees a real child conversation, not an empty shell.
    const derivedA = sessionA()!.deriveMessages()
    expect(derivedA[0]).toMatchObject({ role: 'user', content: [{ type: 'text', text: 'SECRET_CHILD_PROMPT' }] })
    const derivedAssistant = derivedA.filter((message): message is Extract<Message, { role: 'assistant' }> => message.role === 'assistant' && message.content.every(block => block.type !== 'tool-call'))
    expect(derivedAssistant.map(message => textOf(message.content))).toEqual(['Checking files now', 'SECRET_CHILD_REPLY'])
    const derivedTool = derivedA.find(message => message.role === 'tool')
    expect(derivedTool).toMatchObject({ role: 'tool', toolCallId: ownACall.callId })
    expect(JSON.stringify(derivedTool)).toContain('SECRET_TOOL_OUTPUT')
    // child-b's own turn is isolated and complete; A's content never enters B's log or vice versa.
    expect(ownB.map(event => event.type)).toEqual(['subagent/descriptor', 'turn/start', 'user/message', 'step/start', 'assistant/message', 'step/end', 'turn/end'])
    expect(sessionB()!.deriveMessages().map(message => textOf(message.content))).toEqual(['SECRET_B_PROMPT', 'SECRET_B_REPLY'])
    const jsonA = JSON.stringify(ownA.map(event => event.data))
    const jsonB = JSON.stringify(ownB.map(event => event.data))
    expect(jsonA).toContain('SECRET_CHILD_PROMPT')
    expect(jsonA).toContain('SECRET_CHILD_REPLY')
    expect(jsonA).not.toContain('SECRET_B_')
    expect(jsonB).toContain('SECRET_B_PROMPT')
    expect(jsonB).toContain('SECRET_B_REPLY')
    expect(jsonB).not.toContain('SECRET_CHILD_')
    // The parent log, catalog, and public status never carry child prompt/reasoning/reply/tool output.
    const parentJson = JSON.stringify((await parent.session.readEvents()).map(event => event.data))
    expect(parentJson).not.toContain('SECRET_')
    expect(parentJson).not.toContain('SNAPSHOT_ONLY_')
    expect(JSON.stringify(ctx.harness.processStatus(parent.id))).not.toContain('SECRET_')
    expect(JSON.stringify(ctx.harness.processStatus(parent.id))).not.toContain('SNAPSHOT_ONLY_')
    expect(JSON.stringify(catalog)).not.toContain('SECRET_')
  })

  it('bounds child transcripts and replays persisted child logs unchanged after a host restart', async () => {
    const first = await harness({ children: true })
    const { ctx, log } = first
    const parent = await agentOn(ctx, 'parent-replay', 'harness-fake', 'fake', 'm1')
    log.subagents = [
      { id: 'long-child', name: 'Long child', role: 'explore', status: 'running' },
      { id: 'tools-child', name: 'Tools child', status: 'running' },
    ]
    log.turnScript = async ({ emit }) => {
      const push = (event: HarnessSubagentSessionEvent): void => { log.subagentListeners![0]!(event) }
      push({ kind: 'start', subagentId: 'long-child', name: 'Long child', role: 'explore' })
      push({ kind: 'prompt', subagentId: 'long-child', text: 'P'.repeat(1000) })
      for (let index = 0; index < 300; index++) push({ kind: 'text', subagentId: 'long-child', text: String.fromCharCode(65 + (index % 26)).repeat(2048), phase: 'commentary' })
      push({ kind: 'end', subagentId: 'long-child', status: 'completed', finishedAt: 1100 })
      push({ kind: 'start', subagentId: 'tools-child', name: 'Tools child' })
      push({ kind: 'prompt', subagentId: 'tools-child', text: 'Use tools' })
      for (let index = 0; index < SUBAGENT_TRANSCRIPT_TOOL_LIMIT + 12; index++) {
        push({ kind: 'tool', subagentId: 'tools-child', callId: `call-${index}`, title: `Tool ${index}`, toolKind: 'read', status: 'in_progress', detail: { name: 'read', input: { file: `f-${index}.txt` } } })
        push({ kind: 'tool', subagentId: 'tools-child', callId: `call-${index}`, title: `Tool ${index}`, toolKind: 'read', status: 'completed', detail: { name: 'read', output: `ok-${index}`, exitCode: 0 } })
      }
      push({ kind: 'end', subagentId: 'tools-child', status: 'completed', finishedAt: 1200 })
      emit({ kind: 'text', text: 'parent finished', phase: 'answer' })
      return { kind: 'completed' }
    }
    await send(parent, 'delegate')
    const status = ctx.harness.processStatus(parent.id)!
    const longId = status.subagents?.[0]?.sessionId
    const toolsId = status.subagents?.[1]?.sessionId
    expect(longId).toMatch(/^[0-9a-f-]{36}$/)
    expect(toolsId).toMatch(/^[0-9a-f-]{36}$/)
    let readSession = ctx.sessions.get(brandString<SessionId>(longId!))
    let toolsSession = ctx.sessions.get(brandString<SessionId>(toolsId!))
    let longEvents: readonly { readonly type: string; readonly data: unknown; readonly seq: number }[] = []
    let toolEvents: readonly { readonly type: string; readonly data: unknown; readonly seq: number }[] = []
    for (let attempt = 0; attempt < 400; attempt++) {
      readSession ??= ctx.sessions.get(brandString<SessionId>(longId!))
      toolsSession ??= ctx.sessions.get(brandString<SessionId>(toolsId!))
      longEvents = await readSession?.readEvents() ?? []
      toolEvents = await toolsSession?.readEvents() ?? []
      if (longEvents.some(event => event.type === 'turn/end') && toolEvents.some(event => event.type === 'turn/end')) break
      await new Promise(resolve => setTimeout(resolve, 5))
    }
    // The long child keeps a bounded transcript: prompt plus accepted reply text exactly fills the budget.
    const longPromptEvent = longEvents.find(event => event.type === 'user/message')
    expect(longPromptEvent).toBeDefined()
    const longPrompt = longPromptEvent?.data as { readonly content?: readonly { readonly text?: string }[]; readonly message?: { readonly content?: readonly { readonly text?: string }[] } } | undefined
    const promptChars = (longPrompt?.content ?? longPrompt?.message?.content ?? []).reduce((sum, block) => sum + (block.text?.length ?? 0), 0)
    expect(promptChars).toBe(1000)
    const longReplies = longEvents.filter(event => event.type === 'assistant/message').map(event => event.data as AssistantData).filter(data => !(data.message?.content ?? []).some(block => block.type === 'tool-call'))
    const replyChars = longReplies.reduce((sum, data) => sum + textOf(data.message?.content ?? []).length, 0)
    expect(replyChars).toBe(SUBAGENT_TRANSCRIPT_TEXT_LIMIT - 1000)
    expect(longEvents.filter(event => event.type === 'turn/end')).toHaveLength(1)
    // Tool cards are capped per child; excess observations create neither cards nor throws.
    const toolCalls = toolEvents.filter(event => event.type === 'tool/call')
    const toolResults = toolEvents.filter(event => event.type === 'tool/result')
    expect(toolCalls).toHaveLength(SUBAGENT_TRANSCRIPT_TOOL_LIMIT)
    expect(toolResults).toHaveLength(SUBAGENT_TRANSCRIPT_TOOL_LIMIT)
    expect(JSON.stringify(toolCalls.map(event => event.data))).not.toContain('Tool 128')
    expect(toolEvents.length).toBeLessThanOrEqual(4096 + 1)
    const rawBefore = longEvents.map(event => ({ seq: event.seq, type: event.type, data: event.data }))
    const toolBefore = toolEvents.map(event => ({ seq: event.seq, type: event.type, data: event.data }))
    // Durable replay after the host process state is discarded: persisted native logs read back identically.
    const root = first.root!
    await ctx.fiber.dispose()
    contexts.splice(contexts.indexOf(ctx), 1)
    const second = await harness({ children: true, root })
    const dataService = (second.ctx as unknown as { get(key: string): unknown }).get('sessionData') as { open(id: string, options: { mode: 'read' }): Promise<{ readEvents(): Promise<readonly { type: string; data: unknown; seq: number }[]>; close(): Promise<void> }> }
    for (const [childId, before] of [[longId!, rawBefore], [toolsId!, toolBefore]] as const) {
      const replay = await dataService.open(childId, { mode: 'read' })
      const events = await replay.readEvents()
      await replay.close()
      expect(events.map(event => ({ seq: event.seq, type: event.type, data: event.data }))).toEqual(before)
    }
  })

  it('recovers held narration and reasoning after host cancellation already consumed the assistant prefix', async () => {
    const { ctx, log } = await harness()
    const agent = await agentOn(ctx, 'cancel-held-tail', 'harness-fake', 'fake', 'm1')
    const entered = Promise.withResolvers<void>()
    log.turnScript = async ({ emit, signal }, index) => {
      if (index > 0) {
        emit({ kind: 'text', text: 'Recovered after cancel', phase: 'answer' })
        return { kind: 'completed' }
      }
      emit({ kind: 'reasoning', text: 'Thinking before cancel' })
      emit({ kind: 'text', text: 'Narration before cancel', phase: 'commentary' })
      emit({ kind: 'tool', callId: 'held-tool', title: 'Long command', toolKind: 'execute', status: 'in_progress' })
      entered.resolve()
      return await new Promise(resolve => {
        signal.addEventListener('abort', () => {
          // Held callbacks are released only after the host has already aborted and consumed the prefix above.
          emit({ kind: 'text', text: 'Narration after tool', phase: 'commentary' })
          emit({ kind: 'reasoning', text: 'Thinking after tool' })
          resolve({ kind: 'cancelled' })
        }, { once: true })
      })
    }
    const running = send(agent, 'cancel while tool runs')
    await entered.promise
    // Let the host agent loop consume the already-emitted reasoning/text prefix.
    await tick()
    agent.cancel({ kind: 'user' })
    await running

    const raw = await agent.session.readEvents()
    const allMessages = raw.filter(event => event.type === 'assistant/message').map(event => event.data as AssistantData & { readonly interrupted?: boolean })
    // The synthetic tool card is advertised by its own assistant tool-call message; the interrupted
    // plain assistant replies are the prefix and the recovered suffix.
    const messages = allMessages.filter(message => !(message.message?.content ?? []).some(block => block.type === 'tool-call'))
    expect(messages).toHaveLength(2)
    expect(messages.map(message => ({ step: message.step, interrupted: message.interrupted, content: message.message?.content }))).toEqual([
      {
        step: 1, interrupted: true,
        content: [{ type: 'reasoning', text: 'Thinking before cancel' }, { type: 'text', text: 'Narration before cancel' }],
      },
      {
        step: 1, interrupted: true,
        content: [{ type: 'text', text: 'Narration after tool' }, { type: 'reasoning', text: 'Thinking after tool' }],
      },
    ])
    // The supplemental suffix lands after the host prefix and before turn/end.
    const replyIndexes = raw.flatMap((event, index) => event.type === 'assistant/message'
      && !(((event.data as AssistantData).message?.content ?? []).some(block => block.type === 'tool-call')) ? [index] : [])
    const stepEndIndex = raw.findIndex(event => event.type === 'step/end')
    const turnEndIndex = raw.findIndex(event => event.type === 'turn/end')
    expect(replyIndexes).toHaveLength(2)
    expect(replyIndexes[0]!).toBeLessThan(replyIndexes[1]!)
    expect(replyIndexes[1]!).toBeLessThan(stepEndIndex)
    expect(stepEndIndex).toBeLessThan(turnEndIndex)
    expect(raw.filter(event => event.type === 'step/start').map(event => event.data)).toMatchObject([{ turn: 1, step: 1 }])
    // Replayed native history carries each held fragment exactly once, in emission order.
    const assistantReplay = agent.session.deriveMessages()
      .filter((message): message is Extract<Message, { role: 'assistant' }> => message.role === 'assistant'
        && message.content.every(block => block.type !== 'tool-call'))
    expect(assistantReplay.flatMap(message => message.content)).toEqual([
      { type: 'reasoning', text: 'Thinking before cancel' },
      { type: 'text', text: 'Narration before cancel' },
      { type: 'text', text: 'Narration after tool' },
      { type: 'reasoning', text: 'Thinking after tool' },
    ])
    const calls = raw.filter(event => event.type === 'tool/call')
    const results = raw.filter(event => event.type === 'tool/result')
    expect(calls).toHaveLength(1)
    expect(results).toHaveLength(1)
    expect((results[0]?.data as ToolResultData).message).toMatchObject({ toolCallId: (calls[0]?.data as ToolCallData).callId, isError: true })
    expect(raw.filter(event => event.type === 'turn/end').map(event => event.data)).toMatchObject([{ reason: { kind: 'aborted', reason: { kind: 'user' } } }])
    // The cancelled run left no stale state for the next real turn.
    await send(agent, 'continue')
    expect(replyMessages(await assistantEvents(agent)).at(-1)?.message?.content).toEqual([{ type: 'text', text: 'Recovered after cancel' }])
  })

  it('persists the entire held assistant content when cancellation arrives before the host consumed any chunk', async () => {
    const { ctx, log } = await harness()
    const agent = await agentOn(ctx, 'cancel-before-ack', 'harness-fake', 'fake', 'm1')
    const entered = Promise.withResolvers<void>()
    log.turnScript = async ({ emit, signal }) => {
      entered.resolve()
      return await new Promise(resolve => {
        signal.addEventListener('abort', () => {
          emit({ kind: 'reasoning', text: 'Held thought before any ack' })
          emit({ kind: 'text', text: 'Held answer before any ack', phase: 'answer' })
          resolve({ kind: 'cancelled' })
        }, { once: true })
      })
    }
    const running = send(agent, 'cancel at once')
    await entered.promise
    await tick()
    agent.cancel({ kind: 'user' })
    await running
    const raw = await agent.session.readEvents()
    const replies = replyMessages(raw.filter(event => event.type === 'assistant/message').map(event => event.data as AssistantData))
    expect(replies).toHaveLength(1)
    expect(replies[0]?.interrupted).toBe(true)
    expect(replies[0]?.message?.content).toEqual([
      { type: 'reasoning', text: 'Held thought before any ack' },
      { type: 'text', text: 'Held answer before any ack' },
    ])
    expect(raw.some(event => event.type === 'assistant/attempt')).toBe(true)
    const assistantReplay = agent.session.deriveMessages()
      .filter((message): message is Extract<Message, { role: 'assistant' }> => message.role === 'assistant')
    expect(assistantReplay.flatMap(message => message.content)).toEqual([
      { type: 'reasoning', text: 'Held thought before any ack' },
      { type: 'text', text: 'Held answer before any ack' },
    ])
    expect(raw.filter(event => event.type === 'turn/end').map(event => event.data)).toMatchObject([{ reason: { kind: 'aborted', reason: { kind: 'user' } } }])
  })

  it('recovers narration released at cancellation after a tool already completed in the same step', async () => {
    const { ctx, log } = await harness()
    const agent = await agentOn(ctx, 'cancel-narration-after-completed-tool', 'harness-fake', 'fake', 'm1')
    const entered = Promise.withResolvers<void>()
    log.turnScript = async ({ emit, signal }) => {
      emit({ kind: 'tool', callId: 'finished-1', title: 'Finished tool', toolKind: 'execute', status: 'in_progress' })
      emit({ kind: 'tool', callId: 'finished-1', title: 'Finished tool', toolKind: 'execute', status: 'completed' })
      entered.resolve()
      return await new Promise(resolve => {
        signal.addEventListener('abort', () => {
          // The adapter releases its buffered narration only once cancellation settles, after the tool
          // has already completed in the attached round.
          emit({ kind: 'text', text: 'Held narration after the tool finished', phase: 'answer' })
          resolve({ kind: 'cancelled' })
        }, { once: true })
      })
    }
    const running = send(agent, 'cancel after the tool finished')
    await entered.promise
    await waitUntil(async () => (await agent.session.readEvents()).some(event => event.type === 'tool/result'))
    agent.cancel({ kind: 'user' })
    await running
    const raw = await agent.session.readEvents()
    const replies = replyMessages(raw.filter(event => event.type === 'assistant/message').map(event => event.data as AssistantData))
    expect(replies.length).toBeGreaterThan(0)
    expect(replies.every(reply => reply.interrupted === true)).toBe(true)
    expect(replies.flatMap(reply => reply.message?.content ?? []).filter(block => block.type === 'text').map(block => block.text).join(''))
      .toBe('Held narration after the tool finished')
    expect(replies.flatMap(reply => reply.message?.content ?? []).filter(block => block.type !== 'text' && block.type !== 'reasoning')).toEqual([])
    const turnEnd = raw.findIndex(event => event.type === 'turn/end')
    expect(turnEnd).toBeGreaterThan(-1)
    expect(raw.filter(event => event.type === 'turn/end').map(event => event.data)).toMatchObject([{ reason: { kind: 'aborted', reason: { kind: 'user' } } }])
    const replyIndexes = raw.flatMap((event, index) => event.type === 'assistant/message'
      && !(((event.data as AssistantData).message?.content ?? []).some(block => block.type === 'tool-call')) ? [index] : [])
    expect(replyIndexes.length).toBe(replies.length)
    for (const index of replyIndexes) expect(index).toBeLessThan(turnEnd)
    expect(raw.filter(event => event.type === 'step/start').map(event => event.data)).toMatchObject([{ turn: 1, step: 1 }])
    // The completed tool card stays completed and nothing is appended after the aborted turn.
    const results = raw.filter(event => event.type === 'tool/result').map(event => event.data as ToolResultData)
    expect(results).toHaveLength(1)
    expect(results[0]?.message?.isError).toBeFalsy()
    await new Promise(resolve => setTimeout(resolve, 60))
    expect((await agent.session.readEvents()).length).toBe(raw.length)
  })

  it('rescues narration routed to an unattached next round when cancellation wins before the host takes it', async () => {
    const { ctx, log } = await harness()
    let agent!: Agent
    const entered = Promise.withResolvers<void>()
    const proceed = Promise.withResolvers<void>()
    log.turnScript = async ({ emit }) => {
      emit({ kind: 'tool', callId: 'race-tool', title: 'Finished tool', toolKind: 'execute', status: 'in_progress' })
      emit({ kind: 'tool', callId: 'race-tool', title: 'Finished tool', toolKind: 'execute', status: 'completed' })
      entered.resolve()
      await proceed.promise
      // The completed tool makes this text a round boundary: round 0 is delivered as an intermediate
      // step and the prose lands in round 1, which has not been attached to a native step yet.
      emit({ kind: 'text', text: 'Narration stranded in the unopened step', phase: 'answer' })
      // Abort in the same microtask, before the host loop can consume round 0's finish or take round 1.
      agent.cancel({ kind: 'user' })
      return { kind: 'cancelled' as const }
    }
    agent = await agentOn(ctx, 'cancel-stranded-next-round', 'harness-fake', 'fake', 'm1')
    const running = send(agent, 'race cancellation against the next round')
    await entered.promise
    await waitUntil(async () => (await agent.session.readEvents()).some(event => event.type === 'tool/result'))
    proceed.resolve()
    await running
    const raw = await agent.session.readEvents()
    const replies = replyMessages(raw.filter(event => event.type === 'assistant/message').map(event => event.data as AssistantData))
    expect(replies.length).toBeGreaterThan(0)
    expect(replies.every(reply => reply.interrupted === true)).toBe(true)
    expect(replies.flatMap(reply => reply.message?.content ?? []).filter(block => block.type === 'text').map(block => block.text).join(''))
      .toBe('Narration stranded in the unopened step')
    const turnEnd = raw.findIndex(event => event.type === 'turn/end')
    expect(turnEnd).toBeGreaterThan(-1)
    expect(raw.filter(event => event.type === 'turn/end').map(event => event.data)).toMatchObject([{ reason: { kind: 'aborted', reason: { kind: 'user' } } }])
    const replyIndexes = raw.flatMap((event, index) => event.type === 'assistant/message'
      && !(((event.data as AssistantData).message?.content ?? []).some(block => block.type === 'tool-call')) ? [index] : [])
    expect(replyIndexes.length).toBe(replies.length)
    for (const index of replyIndexes) expect(index).toBeLessThan(turnEnd)
    // A stranded round never gets a normal completed message or an extra step after the abort.
    expect(replies.some(reply => reply.interrupted !== true)).toBe(false)
    expect(raw.filter(event => event.type === 'step/start').map(event => event.data)).toMatchObject([{ turn: 1, step: 1 }])
    await new Promise(resolve => setTimeout(resolve, 60))
    expect((await agent.session.readEvents()).length).toBe(raw.length)
  })

  it('keeps commentary and reasoning emitted beside an in-flight tool inside the same native step', async () => {
    const { ctx, log } = await harness()
    const agent = await agentOn(ctx, 'commentary-active-tool', 'harness-fake', 'fake', 'm1')
    log.turnScript = async ({ emit }) => {
      emit({ kind: 'tool', callId: 'active-1', title: 'Long command', toolKind: 'execute', status: 'in_progress' })
      emit({ kind: 'text', text: 'Narration while the tool runs', phase: 'commentary' })
      emit({ kind: 'reasoning', text: 'Reasoning while the tool runs' })
      emit({ kind: 'tool', callId: 'active-1', title: 'Long command', toolKind: 'execute', status: 'completed' })
      emit({ kind: 'text', text: 'Final answer after the tool', phase: 'answer' })
      return { kind: 'completed' }
    }
    await send(agent, 'run with progress')
    const starts = (await events(agent, 'step/start')).map(event => event.data)
    expect(starts).toMatchObject([{ turn: 1, step: 1 }, { turn: 1, step: 2 }])
    const replies = replyMessages(await assistantEvents(agent))
    expect(replies.map(reply => ({ step: reply.step, content: reply.message?.content }))).toEqual([
      { step: 1, content: [{ type: 'text', text: 'Narration while the tool runs' }, { type: 'reasoning', text: 'Reasoning while the tool runs' }] },
      { step: 2, content: [{ type: 'text', text: 'Final answer after the tool' }] },
    ])
    const calls = await events(agent, 'tool/call')
    const results = await events(agent, 'tool/result')
    expect(calls).toHaveLength(1)
    expect(results).toHaveLength(1)
    expect(calls[0]?.data).toMatchObject({ turn: 1, step: 1 })
    expect(results[0]?.data).toMatchObject({ turn: 1, step: 1 })
  })

  it('finishes a final round marked closed as the normal completed answer without an empty extra step', async () => {
    const { ctx, log } = await harness()
    const agent = await agentOn(ctx, 'closed-final', 'harness-fake', 'fake', 'm1')
    log.turnScript = async ({ emit }, index) => {
      if (index === 0) {
        emit({ kind: 'reasoning', text: 'Final thought' })
        emit({ kind: 'text', text: 'Final answer', phase: 'answer' })
        emit({ kind: 'step', closed: true })
        return { kind: 'completed' }
      }
      emit({ kind: 'text', text: 'Second turn answer', phase: 'answer' })
      emit({ kind: 'step', closed: true })
      return { kind: 'completed' }
    }
    await send(agent, 'finish with closed marker')
    let replies = replyMessages(await assistantEvents(agent))
    expect(replies).toHaveLength(1)
    expect(replies[0]?.message?.content).toEqual([
      { type: 'reasoning', text: 'Final thought' },
      { type: 'text', text: 'Final answer' },
    ])
    expect((await events(agent, 'step/start')).map(event => event.data)).toMatchObject([{ turn: 1, step: 1 }])
    expect((await events(agent, 'step/end')).map(event => event.data)).toMatchObject([{ turn: 1, step: 1 }])
    expect((await events(agent, 'turn/end')).map(event => event.data)).toMatchObject([{ reason: { kind: 'completed' } }])
    expect(await events(agent, 'assistant/attempt')).toHaveLength(0)
    expect(agent.session.deriveMessages().filter(message => message.role === 'assistant')).toHaveLength(1)

    await send(agent, 'next turn')
    replies = replyMessages(await assistantEvents(agent))
    expect(replies).toHaveLength(2)
    expect(replies[1]?.message?.content).toEqual([{ type: 'text', text: 'Second turn answer' }])
    expect((await events(agent, 'step/start')).map(event => event.data)).toMatchObject([
      { turn: 1, step: 1 },
      { turn: 2, step: 1 },
    ])
    expect((await events(agent, 'turn/end')).map(event => event.data)).toMatchObject([
      { reason: { kind: 'completed' } },
      { reason: { kind: 'completed' } },
    ])
  })

  it('splits a proven closed boundary for a new tool call while keeping same-call late updates and final text separate', async () => {
    const { ctx, log } = await harness()
    const agent = await agentOn(ctx, 'closed-new-tool', 'harness-fake', 'fake', 'm1')
    log.turnScript = async ({ emit }) => {
      emit({ kind: 'text', text: 'Planning the first call', phase: 'commentary' })
      emit({ kind: 'tool', callId: 'first-call', title: 'First tool', toolKind: 'read', status: 'in_progress' })
      emit({ kind: 'tool', callId: 'first-call', title: 'First tool', toolKind: 'read', status: 'completed' })
      emit({ kind: 'step', closed: true })
      // A new call id after closed:true begins the next round even though the prior round had tools.
      emit({ kind: 'tool', callId: 'second-call', title: 'Second tool', toolKind: 'edit', status: 'in_progress' })
      emit({ kind: 'tool', callId: 'second-call', title: 'Second tool', toolKind: 'edit', status: 'completed' })
      emit({ kind: 'step', closed: true })
      // Late metadata for the same call does not start a third tool round.
      emit({ kind: 'tool', callId: 'second-call', title: 'Second tool', toolKind: 'edit', status: 'completed', detail: { output: 'late detail on same call' } })
      emit({ kind: 'text', text: 'All tool work finished', phase: 'answer' })
      return { kind: 'completed' }
    }
    await send(agent, 'two tool rounds then answer')
    const starts = (await events(agent, 'step/start')).map(event => event.data)
    expect(starts).toMatchObject([{ turn: 1, step: 1 }, { turn: 1, step: 2 }, { turn: 1, step: 3 }])
    const calls = await events(agent, 'tool/call')
    const results = await events(agent, 'tool/result')
    expect(calls.map(event => event.data)).toMatchObject([
      { turn: 1, step: 1, arguments: expect.stringContaining('First tool') },
      { turn: 1, step: 2, arguments: expect.stringContaining('Second tool') },
    ])
    expect(results).toHaveLength(2)
    expect(calls.some(event => (event.data as ToolCallData).turn === 1 && (event.data as ToolCallData).step === 3)).toBe(false)
    const replies = replyMessages(await assistantEvents(agent))
    expect(replies.map(reply => ({ step: reply.step, content: reply.message?.content }))).toEqual([
      { step: 1, content: [{ type: 'text', text: 'Planning the first call' }] },
      { step: 2, content: [] },
      { step: 3, content: [{ type: 'text', text: 'All tool work finished' }] },
    ])
    expect((await events(agent, 'turn/end')).map(event => event.data)).toMatchObject([{ reason: { kind: 'completed' } }])
  })

  it('keeps the child transcript listener through idle release so close-emitted terminal events mark the child completed', async () => {
    const { ctx, log } = await harness({ children: true, idleTimeoutMs: 60 })
    const parent = await agentOn(ctx, 'parent-idle-close', 'harness-fake', 'fake', 'm1')
    let listenerSeenDuringClose = false
    log.subagents = [{ id: 'idle-child', name: 'Idle child', status: 'running' }]
    log.turnScript = async ({ emit }) => {
      const push = (event: HarnessSubagentSessionEvent): void => { log.subagentListeners![0]!(event) }
      push({ kind: 'start', subagentId: 'idle-child', name: 'Idle child', status: 'running' } as HarnessSubagentSessionEvent)
      push({ kind: 'prompt', subagentId: 'idle-child', text: 'Child idle work' })
      push({ kind: 'text', subagentId: 'idle-child', text: 'Child partial while live' })
      emit({ kind: 'text', text: 'Parent returns while child live', phase: 'answer' })
      return { kind: 'completed' }
    }
    log.onClose = () => {
      const listener = log.subagentListeners?.[0]
      if (listener !== undefined) {
        listenerSeenDuringClose = true
        listener({ kind: 'end', subagentId: 'idle-child', status: 'completed', finishedAt: 5000 })
      }
    }
    await send(parent, 'delegate then go idle')
    const childId = subagentChildId(parent.session.header.id, 'fake', 'idle-child')
    for (let attempt = 0; attempt < 200 && (log.closes ?? 0) === 0; attempt += 1) await new Promise(resolve => setTimeout(resolve, 5))
    expect(log.closes).toBe(1)
    expect(listenerSeenDuringClose).toBe(true)
    const child = () => ctx.sessions.get(childId)
    let own: readonly SessionEvent[] = []
    for (let attempt = 0; attempt < 200; attempt += 1) {
      own = await child()?.readEvents() ?? []
      if (own.some(event => event.type === 'turn/end')) break
      await new Promise(resolve => setTimeout(resolve, 5))
    }
    expect(own.map(event => event.type)).toEqual([
      'subagent/descriptor',
      'turn/start', 'user/message', 'step/start', 'assistant/message', 'step/end', 'turn/end',
    ])
    expect(own.filter(event => event.type === 'turn/end').map(event => event.data)).toMatchObject([{ turn: 1, reason: { kind: 'completed' } }])
    expect(own.filter(event => event.type === 'step/end').map(event => event.data)).toMatchObject([{ turn: 1, step: 1 }])
    expect((own.filter(event => event.type === 'assistant/message').map(event => event.data as AssistantData).at(-1)?.message?.content)).toEqual([
      { type: 'text', text: 'Child partial while live' },
    ])
    expect(child()?.deriveMessages().at(-1)).toMatchObject({ role: 'assistant', content: [{ type: 'text', text: 'Child partial while live' }] })
    // The listener was detached after close and no events arrive later.
    expect(log.subagentListeners ?? []).toHaveLength(0)
    await new Promise(resolve => setTimeout(resolve, 30))
    expect((await child()!.readEvents()).map(event => event.seq)).toEqual(own.map(event => event.seq))
  })

  it('finalizes still-open child flights stopped when the route closes without an adapter end event', async () => {
    const { ctx, log, engine } = await harness({ children: true })
    const parent = await agentOn(ctx, 'parent-route-close', 'harness-fake', 'fake', 'm1')
    log.subagents = [{ id: 'open-child', name: 'Open child', status: 'running' }]
    log.turnScript = async ({ emit }) => {
      const push = (event: HarnessSubagentSessionEvent): void => { log.subagentListeners![0]!(event) }
      push({ kind: 'start', subagentId: 'open-child', name: 'Open child', status: 'running' } as HarnessSubagentSessionEvent)
      push({ kind: 'prompt', subagentId: 'open-child', text: 'Still working at teardown' })
      push({ kind: 'reasoning', subagentId: 'open-child', text: 'Unfinished reasoning' })
      emit({ kind: 'text', text: 'Parent done', phase: 'answer' })
      return { kind: 'completed' }
    }
    await send(parent, 'leave child open')
    const childId = subagentChildId(parent.session.header.id, 'fake', 'open-child')
    await engine.dispose()
    expect(log.closes).toBe(1)
    expect(log.subagentListeners ?? []).toHaveLength(0)
    const own = await ctx.sessions.get(childId)!.readEvents()
    expect(own.map(event => event.type)).toEqual([
      'subagent/descriptor',
      'turn/start', 'user/message', 'step/start', 'assistant/message', 'step/end', 'turn/end',
    ])
    expect(own.filter(event => event.type === 'turn/end').map(event => event.data)).toMatchObject([
      { turn: 1, reason: { kind: 'aborted', reason: { kind: 'user' } } },
    ])
    expect(own.filter(event => event.type === 'assistant/message').map(event => (event.data as AssistantData).message?.content)).toEqual([
      [{ type: 'reasoning', text: 'Unfinished reasoning' }],
    ])
    await new Promise(resolve => setTimeout(resolve, 20))
    expect((await ctx.sessions.get(childId)!.readEvents()).map(event => event.seq)).toEqual(own.map(event => event.seq))
  })

  it('reopens the same deterministic child session for a second flight in the same parent turn without duplicating identity', async () => {
    const { ctx, log } = await harness({ children: true })
    const parent = await agentOn(ctx, 'parent-reopen-child', 'harness-fake', 'fake', 'm1')
    log.subagents = [{ id: 'reused-child', name: 'Reused child', status: 'running' }]
    log.turnScript = async ({ emit }) => {
      const push = (event: HarnessSubagentSessionEvent): void => { log.subagentListeners![0]!(event) }
      push({ kind: 'start', subagentId: 'reused-child', name: 'Reused child', role: 'explore', status: 'running' } as HarnessSubagentSessionEvent)
      push({ kind: 'prompt', subagentId: 'reused-child', text: 'FIRST_FLIGHT_PROMPT' })
      push({ kind: 'reasoning', subagentId: 'reused-child', text: 'FIRST_FLIGHT_THOUGHT' })
      push({ kind: 'text', subagentId: 'reused-child', text: 'FIRST_FLIGHT_REPLY' })
      push({ kind: 'tool', subagentId: 'reused-child', callId: 'same-call', title: 'First read', toolKind: 'read', status: 'in_progress' })
      push({ kind: 'tool', subagentId: 'reused-child', callId: 'same-call', title: 'First read', toolKind: 'read', status: 'completed', detail: { output: 'first output' } })
      push({ kind: 'end', subagentId: 'reused-child', status: 'completed', finishedAt: 1000 })
      // Duplicate/late events from the finished flight must not reopen or extend it.
      push({ kind: 'text', subagentId: 'reused-child', text: 'LATE_OLD_FLIGHT_TEXT' })
      push({ kind: 'tool', subagentId: 'reused-child', callId: 'same-call', title: 'Late old tool', status: 'in_progress' })
      push({ kind: 'end', subagentId: 'reused-child', status: 'failed', finishedAt: 1001 })
      // Explicit new start/prompt on the same child id starts a fresh native turn with reset step numbers.
      push({ kind: 'start', subagentId: 'reused-child', name: 'Reused child', role: 'explore' })
      push({ kind: 'prompt', subagentId: 'reused-child', text: 'SECOND_FLIGHT_PROMPT' })
      push({ kind: 'text', subagentId: 'reused-child', text: 'SECOND_FLIGHT_FIRST_REPLY' })
      push({ kind: 'tool', subagentId: 'reused-child', callId: 'same-call', title: 'Second read', toolKind: 'read', status: 'in_progress' })
      push({ kind: 'tool', subagentId: 'reused-child', callId: 'same-call', title: 'Second read', toolKind: 'read', status: 'completed', detail: { output: 'second output' } })
      push({ kind: 'text', subagentId: 'reused-child', text: 'SECOND_FLIGHT_AFTER_TOOL_REPLY' })
      push({ kind: 'end', subagentId: 'reused-child', status: 'completed', finishedAt: 2000 })
      push({ kind: 'end', subagentId: 'reused-child', status: 'failed', finishedAt: 2001 })
      emit({ kind: 'text', text: 'Parent saw both flights', phase: 'answer' })
      return { kind: 'completed' }
    }
    await send(parent, 'ask the same child twice')
    const childId = subagentChildId(parent.session.header.id, 'fake', 'reused-child')
    let child: ReturnType<typeof ctx.sessions.get> | undefined
    let own: readonly SessionEvent[] = []
    for (let attempt = 0; attempt < 300; attempt += 1) {
      child ??= ctx.sessions.get(childId)
      if (child !== undefined) {
        own = await child.readEvents()
        if (own.filter(event => event.type === 'turn/end').length >= 2) break
      }
      await new Promise(resolve => setTimeout(resolve, 5))
    }
    expect(child).toBeDefined()
    // Give any duplicate/late tasks a chance to run before asserting the final shape.
    await new Promise(resolve => setTimeout(resolve, 20))
    own = await child!.readEvents()
    const types = own.map(event => event.type)
    expect(types.filter(type => type === 'subagent/descriptor')).toHaveLength(1)
    expect(types.filter(type => type === 'turn/start')).toHaveLength(2)
    expect(types.filter(type => type === 'user/message')).toHaveLength(2)
    expect(types.filter(type => type === 'turn/end')).toHaveLength(2)
    expect(JSON.stringify(own)).not.toContain('LATE_OLD_FLIGHT_TEXT')
    expect(own.filter(event => event.type === 'turn/start').map(event => event.data)).toMatchObject([{ turn: 1 }, { turn: 2 }])
    expect(own.filter(event => event.type === 'step/start').map(event => event.data)).toMatchObject([
      { turn: 1, step: 1 }, { turn: 2, step: 1 }, { turn: 2, step: 2 },
    ])
    expect(own.filter(event => event.type === 'turn/end').map(event => event.data)).toMatchObject([
      { turn: 1, reason: { kind: 'completed' } },
      { turn: 2, reason: { kind: 'completed' } },
    ])
    expect(own.filter(event => event.type === 'step/end').map(event => event.data)).toMatchObject([
      { turn: 1, step: 1 }, { turn: 2, step: 1 }, { turn: 2, step: 2 },
    ])
    // Same call id was reused in the new flight: both calls/results were created as separate native cards.
    const calls = own.filter(event => event.type === 'tool/call').map(event => event.data as ToolCallData)
    const results = own.filter(event => event.type === 'tool/result')
    expect(calls).toHaveLength(2)
    expect(results).toHaveLength(2)
    expect(calls[0]?.callId).not.toBe(calls[1]?.callId)
    expect(calls.map(call => ({ turn: call.turn, step: call.step }))).toEqual([{ turn: 1, step: 1 }, { turn: 2, step: 1 }])
    const derived = child!.deriveMessages()
      .filter(message => !(message.role === 'assistant' && message.content.some(block => block.type === 'tool-call')))
    expect(derived.map(message => ({ role: message.role, text: textOf(message.content) }))).toEqual([
      { role: 'user', text: 'FIRST_FLIGHT_PROMPT' },
      { role: 'assistant', text: 'FIRST_FLIGHT_REPLY' },
      { role: 'tool', text: 'first output' },
      { role: 'user', text: 'SECOND_FLIGHT_PROMPT' },
      { role: 'assistant', text: 'SECOND_FLIGHT_FIRST_REPLY' },
      { role: 'tool', text: 'second output' },
      { role: 'assistant', text: 'SECOND_FLIGHT_AFTER_TOOL_REPLY' },
    ])
    const parentRaw = await parent.session.readEvents()
    expect(parentRaw.filter(event => event.type === 'subagent/catalog')).toHaveLength(1)
    expect(parentRaw.filter(event => event.type === 'subagent/catalog').map(event => event.data)).toMatchObject([
      { version: 1, childId, mode: 'one-shot', label: 'Reused child' },
    ])
    // First flight's private content stayed in the child log and was never duplicated into the parent.
    expect(JSON.stringify(parentRaw)).not.toContain('FIRST_FLIGHT')
    expect(JSON.stringify(parentRaw)).not.toContain('SECOND_FLIGHT')
  })
})
