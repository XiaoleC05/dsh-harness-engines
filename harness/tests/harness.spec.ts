import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setImmediate as tick } from 'node:timers/promises'
import { Context } from '@deepseek-ai/cordis'
import Group from '@deepseek-ai/cordis-plugin-group'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import { afterEach, describe, expect, it } from 'vitest'
import type { Agent } from '@deepseek-ai/dsh-agent'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import AgentPresets from '@deepseek-ai/dsh-agent-preset-registry'
import { brandString } from '@deepseek-ai/dsh-brand'
import { createUserMessage, LlmAdapter } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions, LlmModelInfo, LlmProviderInfo, Message, StreamChunk } from '@deepseek-ai/dsh-llm'
import type { SessionEvent, SessionId } from '@deepseek-ai/dsh-session'
import HarnessService from '../src/index.ts'
import type { Config } from '../src/index.ts'
import type { HarnessEngine, HarnessEngineConversation, HarnessEngineOpenRequest } from '../src/types.ts'

declare module '@deepseek-ai/dsh-llm/types' {
  interface LlmRequestPurposeMap {
    'harness-test': true
  }
}

/** Native routes `alpha` and `beta`, answering with their route and the latest user text. */
class EchoAdapter extends LlmAdapter {
  override providerInfo(provider: string): LlmProviderInfo {
    return { id: provider, name: provider }
  }

  override listModels(provider: string): Promise<readonly LlmModelInfo[]> {
    return Promise.resolve([{ provider, id: 'a', name: 'A' }, { provider, id: 'b', name: 'B' }])
  }

  // oxlint-disable-next-line typescript/require-await -- the adapter contract is an AsyncIterable; the echo needs no await
  override async * stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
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
  readonly opens: HarnessEngineOpenRequest[]
  readonly turns: string[][]
  readonly conversations: HarnessEngineConversation[]
}

/** An engine whose conversations echo each turn's input and report one tool call. */
function fakeEngine(log: EngineLog): HarnessEngine {
  return {
    id: 'fake',
    displayName: 'Fake Engine',
    preset: 'harness-fake',
    routes: {
      fake: {
        displayName: 'Fake',
        models: [
          { id: 'm1', name: 'M1' },
          { id: 'm2', name: 'M2', contextWindow: 256_000 },
        ],
        env: {},
        credentialEnv: {},
      },
    },
    defaultModel: { provider: 'fake', model: 'm1' },
    auxiliaryRoute: { provider: 'alpha', model: 'a' },
    permission: { presets: {}, fallback: 'reject' },
    idleTimeoutMs: 60_000,
    open: (request) => {
      log.opens.push(request)
      const ended = Promise.withResolvers<void>()
      const conversation: HarnessEngineConversation = {
        externalSessionId: request.resume?.externalSessionId ?? `conversation-${log.opens.length}`,
        closed: ended.promise,
        close: () => {
          ended.resolve()
          return Promise.resolve()
        },
        turn: (turn) => {
          log.turns.push([...turn.text])
          turn.delivered()
          turn.emit({ kind: 'tool', callId: 'call-1', title: 'Read file', toolKind: 'read', status: 'pending' })
          turn.emit({ kind: 'tool', callId: 'call-1', title: '', toolKind: 'read', status: 'completed' })
          turn.emit({ kind: 'text', text: `engine:${request.model}:${turn.text.join('|')}` })
          return Promise.resolve({ kind: 'completed' })
        },
      }
      log.conversations.push(conversation)
      return Promise.resolve(conversation)
    },
  }
}

interface Harness {
  readonly ctx: Context
  readonly log: EngineLog
  readonly engine: { dispose(): Promise<void> }
}

const contexts: Context[] = []
const directories: string[] = []

afterEach(async () => {
  for (const ctx of contexts.splice(0)) await ctx.fiber.dispose()
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true })
})

async function harness(options: { config?: Config; presets?: readonly string[] } = {}): Promise<Harness> {
  const ctx = new Context()
  contexts.push(ctx)
  ctx.baseUrl = new URL('./', import.meta.url).href
  await ctx.plugin(Loader)
  ctx.loader.builtins.group = Group
  await mountAgentLoopTestDependencies(ctx)
  await ctx.plugin(AgentLoop, { agents: [] })
  await ctx.plugin(AgentPresets, { default: 'standard' })
  for (const id of options.presets ?? ['standard', 'harness-fake']) {
    await ctx.plugin({
      inject: ['agentPresets'],
      async* apply(child: Context) { yield await child.agentPresets.register({ id, plugins: [] }) },
    })
  }
  await ctx.plugin(HarnessService, options.config ?? {})
  ctx.llm.registerAdapter(['alpha', 'beta'], new EchoAdapter())
  const log: EngineLog = { opens: [], turns: [], conversations: [] }
  const engine = ctx.plugin({
    inject: ['harness'],
    apply: (child: Context) => { child.harness.registerEngine(fakeEngine(log)) },
  })
  await engine
  return { ctx, log, engine }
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

function assistantTexts(agent: Agent): string[] {
  return agent.session.deriveMessages()
    .filter((message): message is Extract<Message, { role: 'assistant' }> => message.role === 'assistant')
    .map(message => textOf(message.content))
}

async function events(agent: Agent, type: string): Promise<SessionEvent[]> {
  return (await agent.session.readEvents()).filter(event => event.type === type)
}

async function lastTurnEnd(agent: Agent): Promise<unknown> {
  return (await events(agent, 'turn/end')).at(-1)?.data
}

describe('harness binding', () => {
  it('binds a native session at its first step and keeps the input of a step that names another model', async () => {
    const { ctx } = await harness()
    const agent = await agentOn(ctx, 'native-1', 'standard', 'alpha', 'a')

    await send(agent, 'hello')
    expect(assistantTexts(agent)).toEqual(['alpha/a: hello'])
    expect(ctx.harness.bindingOf(agent.session)).toEqual({ engine: 'deepseek-harness', preset: 'standard', provider: 'alpha', model: 'a' })
    expect(ctx.bail('api-session/model-selecting', agent, { provider: 'alpha', model: 'a' })).toBeUndefined()
    expect(ctx.bail('api-session/model-selecting', agent, { provider: 'beta', model: 'b' }))
      .toEqual({ reason: expect.stringContaining('locked to DeepSeek Harness · alpha/a') })

    agent.model.select({ provider: 'beta', model: 'b' })
    await send(agent, 'again')
    expect(await lastTurnEnd(agent)).toMatchObject({ reason: { kind: 'error', error: { code: 'HARNESS_MODEL_LOCKED' } } })
    expect(assistantTexts(agent)).toEqual(['alpha/a: hello'])
    expect(agent.inbox.nextTurn.map(message => textOf(message.content))).toEqual(['again'])
  })

  it('leaves selection open before the first step', async () => {
    const { ctx } = await harness()
    const agent = await agentOn(ctx, 'blank-1', 'standard', 'alpha', 'a')
    expect(ctx.harness.bindingOf(agent.session)).toBeNull()
    expect(ctx.bail('api-session/model-selecting', agent, { provider: 'beta', model: 'b' })).toBeUndefined()
  })
})

describe('harness engines', () => {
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

    const reasoning = agent.session.deriveMessages()
      .filter((message): message is Extract<Message, { role: 'assistant' }> => message.role === 'assistant')[0]
      ?.content.find(block => block.type === 'reasoning')
    expect(reasoning).toEqual({ type: 'reasoning', text: '▶ [read] Read file\n✓ [read] Read file\n' })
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

  it('answers auxiliary requests through the configured auxiliary route', async () => {
    const { ctx } = await harness()
    const texts: string[] = []
    for await (const chunk of ctx.llm.stream({
      provider: 'fake',
      model: 'm1',
      purpose: 'harness-test',
      messages: [createUserMessage({ content: [{ type: 'text', text: 'title please' }], source: { kind: 'user' } })],
    })) {
      if (chunk.type === 'text-delta') texts.push(chunk.text)
    }
    expect(texts).toEqual(['alpha/a: title please'])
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
