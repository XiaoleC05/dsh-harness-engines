/**
 * Opt-in live smoke against an installed Grok ACP binary. Never runs in the normal suite.
 * Set DSH_LIVE_GROK to the executable path. The prompt asks for a fixed public reply and uses no tools.
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import Group from '@deepseek-ai/cordis-plugin-group'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import { afterEach, expect, it } from 'vitest'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import AgentPresets from '@deepseek-ai/dsh-agent-preset-registry'
import { brandString } from '@deepseek-ai/dsh-brand'
import { createUserMessage, type Message, type ReasoningEffortId } from '@deepseek-ai/dsh-llm'
import type { SessionId } from '@deepseek-ai/dsh-session'
import * as JsonlSessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import LocalSubprocessRuntime from '@deepseek-ai/dsh-subprocess-local'
import HarnessService from '../../harness/src/index.ts'
import { NativeAuxAdapter } from '../../harness/tests/native-aux-adapter.ts'
import * as acp from '../src/index.ts'

const executable = process.env.DSH_LIVE_GROK
const contexts: Context[] = []
const directories: string[] = []

afterEach(async () => {
  for (const ctx of contexts.splice(0)) await ctx.fiber.dispose()
  for (const dir of directories.splice(0)) rmSync(dir, { recursive: true, force: true })
})

it.runIf(executable !== undefined && executable !== '')('real Grok streams a reasoning block, answer, and prompt-only occupancy', { timeout: 120_000 }, async () => {
  const state = mkdtempSync(join(tmpdir(), 'dsh-live-grok-'))
  directories.push(state)
  const ctx = new Context()
  contexts.push(ctx)
  ctx.baseUrl = new URL('./', import.meta.url).href
  await ctx.plugin(Loader)
  ctx.loader.builtins.group = Group
  await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false } })
  await ctx.plugin(JsonlSessionPersistence, { root: join(state, 'sessions'), compression: 'none' })
  await ctx.plugin(AgentLoop, {})
  await ctx.plugin(AgentPresets, { default: 'harness-grok' })
  await ctx.plugin({
    inject: ['agentPresets'],
    async* apply(child: Context) { yield await child.agentPresets.register({ id: 'harness-grok', plugins: [] }) },
  })
  await ctx.plugin(LocalSubprocessRuntime)
  ctx.llm.registerAdapter(['native-aux'], new NativeAuxAdapter())
  await ctx.plugin(HarnessService, { nativeDefault: { provider: 'native-aux', model: 'aux-flash' } })
  await ctx.plugin(acp, {
    engine: 'grok-build', displayName: 'Grok Build', preset: 'harness-grok',
    command: executable!, args: ['agent', 'stdio'],
    modelArgs: { insertAt: 1, model: ['-m', '{model}'] },
    configOptions: { effort: 'reasoning_effort' },
    authenticate: { methodId: 'grok.com' }, resume: ['resume', 'load'],
    permission: { presets: { 'workspace-write': 'allow', 'danger-full-access': 'allow' }, fallback: 'allow' },
    routes: { 'grok-build': { displayName: 'Grok Build', models: [{
      id: 'grok-4.7', name: 'Grok 4.7', contextWindow: 256000,
      inputModalities: ['text', 'image'], efforts: ['low', 'medium', 'high', 'xhigh'], defaultEffort: 'high',
    }] } },
  })
  const handle = await ctx.agents.create({
    sessionId: brandString<SessionId>('live-grok-smoke'),
    agentOptions: { provider: 'grok-build', model: 'grok-4.7', reasoningEffort: brandString<ReasoningEffortId>('low') },
    meta: { cwd: state, agentPreset: 'harness-grok' },
    setup: async (agentCtx: Context) => { await ctx.agentPresets.mount(agentCtx, 'harness-grok') },
  })
  let agent = handle.agent
  agent.followup(createUserMessage({ content: [{ type: 'text', text: 'Reply with exactly pong. No tools.' }], source: { kind: 'user' } }))
  await agent.whenIdle()
  const messages = agent.session.deriveMessages().filter((m): m is Extract<Message, { role: 'assistant' }> => m.role === 'assistant')
  const text = messages.flatMap(m => m.content.flatMap(b => b.type === 'text' ? [b.text] : [])).join('').trim().toLowerCase()
  const thought = messages.flatMap(m => m.content.flatMap(b => b.type === 'reasoning' ? [b.text] : [])).join('')
  const events = await agent.session.readEvents()
  const assistant = events.filter(e => e.type === 'assistant/message').at(-1)
  const usage = assistant?.type === 'assistant/message' ? assistant.data.usage : undefined
  const status = ctx.harness.processStatus(agent.id)
  const end = events.filter(e => e.type === 'turn/end').at(-1)
  console.log('LIVE_GROK', JSON.stringify({
    text, thoughtChars: thought.length, reasoningBlocks: messages.flatMap(m => m.content.filter(b => b.type === 'reasoning')).length,
    usage, contextUsed: status?.contextUsed, contextWindow: status?.contextWindow,
    end: end?.type === 'turn/end' ? end.data : undefined,
  }))
  expect(text).toContain('pong')
  expect(thought.length).toBeGreaterThan(0)
  expect(end?.type === 'turn/end' ? end.data : undefined).toMatchObject({ reason: { kind: 'completed' } })
  // Grok reports usage only in private metadata; the normalized sample must survive and drive prompt occupancy.
  expect(usage).toBeDefined()
  expect(usage?.inputTokens).toBeGreaterThan(0)
  expect(usage?.outputTokens).toBeGreaterThan(0)
  expect(usage?.cacheReadTokens).toBeGreaterThanOrEqual(0)
  const promptTokens = (usage?.inputTokens ?? 0) + (usage?.cacheReadTokens ?? 0) + (usage?.cacheWriteTokens ?? 0)
  expect(promptTokens).toBe(usage?.totalTokens! - usage?.outputTokens!)
  expect(status?.contextUsed).toBe(promptTokens)
  expect(status?.contextWindow).toBe(256000)

  const aux: string[] = []
  for await (const chunk of ctx.llm.stream({
    provider: 'grok-build', model: 'grok-4.7', purpose: 'pro-prompt' as never, sessionId: agent.id,
    system: 'Rewrite the prompt.', temperature: 0.2, maxTokens: 64,
    messages: [createUserMessage({ content: [{ type: 'text', text: 'clean this up' }], source: { kind: 'user' } })],
  })) {
    if (chunk.type === 'text-delta') aux.push(chunk.text)
  }
  console.log('LIVE_GROK_AUX', JSON.stringify({ text: aux.join('') }))
  expect(aux.join('')).toBe('native-aux/aux-flash:pro-prompt:clean this up')

  // A real multi-call turn: the CLI reads a seeded file with its own tool, then reports aggregated usage.
  writeFileSync(join(state, 'probe.txt'), 'cobalt-731\n')
  const before = events.length
  agent.followup(createUserMessage({
    content: [{ type: 'text', text: 'Read probe.txt in the current directory with your file tools, then reply with its exact contents and nothing else. Do not guess.' }],
    source: { kind: 'user' },
  }))
  await agent.whenIdle()
  const after = (await agent.session.readEvents()).slice(before)
  const second = agent.session.deriveMessages().filter((m): m is Extract<Message, { role: 'assistant' }> => m.role === 'assistant')
  const secondText = second.at(-1)?.content.flatMap(b => b.type === 'text' ? [b.text] : []).join('').trim() ?? ''
  const calls = after.filter(e => e.type === 'tool/call')
  const results = after.filter(e => e.type === 'tool/result')
  const secondAssistant = after.filter(e => e.type === 'assistant/message').at(-1)
  const secondUsage = secondAssistant?.type === 'assistant/message' ? secondAssistant.data.usage : undefined
  const secondEnd = after.filter(e => e.type === 'turn/end').at(-1)
  const secondStatus = ctx.harness.processStatus(agent.id)
  console.log('LIVE_GROK_TOOLS', JSON.stringify({
    text: secondText, calls: calls.map(e => e.type === 'tool/call' ? { name: e.data.name, arguments: e.data.arguments } : undefined),
    results: results.map(e => e.type === 'tool/result' ? { isError: e.data.message.isError } : undefined),
    usage: secondUsage, contextUsed: secondStatus?.contextUsed, contextWindow: secondStatus?.contextWindow,
    end: secondEnd?.type === 'turn/end' ? secondEnd.data : undefined,
  }))
  expect(secondText.split('cobalt-731')).toHaveLength(2)
  expect(secondEnd?.type === 'turn/end' ? secondEnd.data : undefined).toMatchObject({ reason: { kind: 'completed' } })
  expect(calls.length).toBeGreaterThan(0)
  expect(results.length).toBe(calls.length)
  expect(calls.every(e => e.type === 'tool/call' && e.data.name === 'harness_external')).toBe(true)
  expect(results.every(e => e.type === 'tool/result' && e.data.message.isError === false)).toBe(true)
  expect(secondUsage).toBeUndefined()
  expect(secondStatus?.contextUsed).toBeUndefined()

  await handle.dispose()
  const resumed = await ctx.agents.resume({
    resumeSessionId: brandString<SessionId>('live-grok-smoke'),
    setup: async (agentCtx: Context) => { await ctx.agentPresets.mount(agentCtx, 'harness-grok') },
  })
  agent = resumed.agent
  agent.followup(createUserMessage({
    content: [{ type: 'text', text: 'Earlier I asked you to read a file. Reply with only the full token from that file, exactly as written.' }],
    source: { kind: 'user' },
  }))
  await agent.whenIdle()
  const resumedMessages = agent.session.deriveMessages().filter((m): m is Extract<Message, { role: 'assistant' }> => m.role === 'assistant')
  const resumedText = resumedMessages.at(-1)?.content.flatMap(b => b.type === 'text' ? [b.text] : []).join('').trim() ?? ''
  const resumedEvents = await agent.session.readEvents()
  const resumedEnd = resumedEvents.filter(e => e.type === 'turn/end').at(-1)
  const resumedAssistant = resumedEvents.filter(e => e.type === 'assistant/message').at(-1)
  console.log('LIVE_GROK_RESUME', JSON.stringify({
    text: resumedText, usage: resumedAssistant?.type === 'assistant/message' ? resumedAssistant.data.usage : undefined,
    contextUsed: ctx.harness.processStatus(agent.id)?.contextUsed, end: resumedEnd?.type === 'turn/end' ? resumedEnd.data : undefined,
  }))
  expect(resumedText).toContain('cobalt-731')
  expect(resumedEnd?.type === 'turn/end' ? resumedEnd.data : undefined).toMatchObject({ reason: { kind: 'completed' } })
})
