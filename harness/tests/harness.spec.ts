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
import type { ContentBlock, GenerateOptions, LlmModelInfo, LlmProviderInfo, Message, StreamChunk } from '@deepseek-ai/dsh-llm'
import type { SessionEvent, SessionId } from '@deepseek-ai/dsh-session'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import HarnessService from '../src/index.ts'
import type { Config } from '../src/index.ts'
import type { HarnessEngine, HarnessEngineConversation, HarnessEngineImage, HarnessEngineOpenRequest } from '../src/types.ts'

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
  readonly images: HarnessEngineImage[][]
  readonly aborted: boolean[]
  readonly conversations: HarnessEngineConversation[]
}

/** An engine whose conversations echo each turn's input and report one tool call. */
function fakeEngine(log: EngineLog, options: { hang?: boolean } = {}): HarnessEngine {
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
          { id: 'm3', name: 'M3', inputModalities: ['text', 'image'] },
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
          log.images.push([...turn.images])
          turn.delivered()
          turn.emit({ kind: 'tool', callId: 'call-1', title: 'Read file', toolKind: 'read', status: 'pending' })
          turn.emit({ kind: 'tool', callId: 'call-1', title: '', toolKind: 'read', status: 'completed' })
          turn.emit({ kind: 'text', text: `engine:${request.model}:${turn.text.join('|')}` })
          if (options.hang === true) {
            // A turn that only ends when the caller cancels it.
            return new Promise((resolve) => {
              turn.signal.addEventListener('abort', () => {
                log.aborted.push(true)
                resolve({ kind: 'cancelled' })
              }, { once: true })
            })
          }
          return Promise.resolve({ kind: 'completed' })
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
}

const contexts: Context[] = []
const directories: string[] = []

afterEach(async () => {
  for (const ctx of contexts.splice(0)) await ctx.fiber.dispose()
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true })
})

async function harness(options: { config?: Config; presets?: readonly string[]; attachments?: boolean; hang?: boolean } = {}): Promise<Harness> {
  const ctx = new Context()
  contexts.push(ctx)
  ctx.baseUrl = new URL('./', import.meta.url).href
  await ctx.plugin(Loader)
  ctx.loader.builtins.group = Group
  await mountAgentLoopTestDependencies(ctx)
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
  ctx.llm.registerAdapter(['alpha', 'beta'], new EchoAdapter())
  const log: EngineLog = { opens: [], turns: [], images: [], aborted: [], conversations: [] }
  const engine = ctx.plugin({
    inject: ['harness'],
    apply: (child: Context) => { child.harness.registerEngine(fakeEngine(log, { hang: options.hang })) },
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

async function sendContent(agent: Agent, content: readonly ContentBlock[]): Promise<void> {
  agent.followup(createUserMessage({ content: [...content], source: { kind: 'user' } }))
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
    expect(ctx.harness.processStatus(agent.id)).toEqual({
      engine: 'Fake Engine', busy: false, children: 2,
      subagents: [{ id: 'first', name: 'review', status: 'running' }],
    })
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
    expect(await callTool(url, 'memory_search', { query: 'roadmap' })).toBe('found:roadmap')
    expect(log.opens[0]?.instructions).toContain('mounted as the MCP server `dsh`')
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
})

