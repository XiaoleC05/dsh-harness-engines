/**
 * Opt-in live smoke against an installed Claude Code binary. Never runs in the normal suite.
 * Set DSH_LIVE_CLAUDE to the executable path and optionally DSH_LIVE_CLAUDE_SETTINGS to settings.json.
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
import * as claude from '../src/index.ts'

const executable = process.env.DSH_LIVE_CLAUDE
const settingsFile = process.env.DSH_LIVE_CLAUDE_SETTINGS
const contexts: Context[] = []
const directories: string[] = []

afterEach(async () => {
  for (const ctx of contexts.splice(0)) await ctx.fiber.dispose()
  for (const dir of directories.splice(0)) rmSync(dir, { recursive: true, force: true })
})

it.runIf(executable !== undefined && executable !== '')('real Claude Code streams an answer and prompt-only occupancy', { timeout: 120_000 }, async () => {
  const state = mkdtempSync(join(tmpdir(), 'dsh-live-claude-'))
  directories.push(state)
  const ctx = new Context()
  contexts.push(ctx)
  ctx.baseUrl = new URL('./', import.meta.url).href
  await ctx.plugin(Loader)
  ctx.loader.builtins.group = Group
  await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false } })
  await ctx.plugin(JsonlSessionPersistence, { root: join(state, 'sessions'), compression: 'none' })
  await ctx.plugin(AgentLoop, {})
  await ctx.plugin(AgentPresets, { default: 'harness-claude' })
  await ctx.plugin({
    inject: ['agentPresets'],
    async* apply(child: Context) { yield await child.agentPresets.register({ id: 'harness-claude', plugins: [] }) },
  })
  await ctx.plugin(LocalSubprocessRuntime)
  ctx.llm.registerAdapter(['native-aux'], new NativeAuxAdapter())
  await ctx.plugin(HarnessService, { nativeDefault: { provider: 'native-aux', model: 'aux-flash' } })
  await ctx.plugin(claude, {
    engine: 'claude-code', displayName: 'Claude Code', preset: 'harness-claude', command: executable!,
    ...settingsFile === undefined || settingsFile === '' ? {} : { settingsFile },
    permission: { presets: { 'workspace-write': 'allow', 'danger-full-access': 'allow' }, fallback: 'allow' },
    routes: { 'claude-code': { displayName: 'Claude Code', models: [{
      id: 'claude-fable-5-2', name: 'Fable 5.2', default: true, contextWindow: 1_000_000,
      inputModalities: ['text', 'image'], efforts: ['low', 'medium', 'high', 'xhigh', 'max'], defaultEffort: 'high',
    }, {
      id: 'claude-haiku-5-5', name: 'Haiku 5.5', contextWindow: 1_000_000, inputModalities: ['text', 'image'],
    }] } },
  })
  const models = await ctx.llm.listModels('claude-code')
  console.log('LIVE_CLAUDE_MODELS', JSON.stringify(models.map(model => ({ id: model.id, default: model.default, efforts: model.efforts, defaultEffort: model.defaultEffort }))))
  const chosen = models.find(model => model.default === true) ?? models[0]!
  const handle = await ctx.agents.create({
    sessionId: brandString<SessionId>('live-claude-smoke'),
    agentOptions: {
      provider: 'claude-code', model: chosen.id,
      ...chosen.defaultEffort === undefined ? {} : { reasoningEffort: brandString<ReasoningEffortId>(chosen.defaultEffort) },
    },
    meta: { cwd: state, agentPreset: 'harness-claude' },
    setup: async (agentCtx: Context) => { await ctx.agentPresets.mount(agentCtx, 'harness-claude') },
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
  console.log('LIVE_CLAUDE', JSON.stringify({
    text, thoughtChars: thought.length, reasoningBlocks: messages.flatMap(m => m.content.filter(b => b.type === 'reasoning')).length,
    usage, contextUsed: status?.contextUsed, contextWindow: status?.contextWindow,
    end: end?.type === 'turn/end' ? end.data : undefined,
  }))
  expect(text).toBe('pong')
  expect(end?.type === 'turn/end' ? end.data : undefined).toMatchObject({ reason: { kind: 'completed' } })
  expect(usage?.inputTokens).toBeGreaterThanOrEqual(0)
  expect(usage?.outputTokens).toBeGreaterThan(0)
  const promptTokens = (usage?.inputTokens ?? 0) + (usage?.cacheReadTokens ?? 0) + (usage?.cacheWriteTokens ?? 0)
  expect(promptTokens).toBeGreaterThan(0)
  expect(status?.contextUsed).toBe(promptTokens)
  expect(status?.contextWindow).toBe(1_000_000)

  const aux: string[] = []
  for await (const chunk of ctx.llm.stream({
    provider: 'claude-code', model: chosen.id, purpose: 'pro-prompt' as never, sessionId: agent.id,
    system: 'Rewrite the prompt.', temperature: 0.2, maxTokens: 64,
    messages: [createUserMessage({ content: [{ type: 'text', text: 'clean this up' }], source: { kind: 'user' } })],
  })) {
    if (chunk.type === 'text-delta') aux.push(chunk.text)
  }
  console.log('LIVE_CLAUDE_AUX', JSON.stringify({ text: aux.join('') }))
  expect(aux.join('')).toBe('native-aux/aux-flash:pro-prompt:clean this up')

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
  console.log('LIVE_CLAUDE_TOOLS', JSON.stringify({
    text: secondText, calls: calls.map(e => e.type === 'tool/call' ? e.data.name : undefined),
    results: results.map(e => e.type === 'tool/result' ? e.data.message.isError : undefined),
    usage: secondUsage, contextUsed: secondStatus?.contextUsed, contextWindow: secondStatus?.contextWindow,
    end: secondEnd?.type === 'turn/end' ? secondEnd.data : undefined,
  }))
  expect(secondText.split('cobalt-731')).toHaveLength(2)
  expect(secondEnd?.type === 'turn/end' ? secondEnd.data : undefined).toMatchObject({ reason: { kind: 'completed' } })
  expect(calls.length).toBeGreaterThan(0)
  expect(results.length).toBeGreaterThan(0)
  expect(results.every(e => e.type === 'tool/result' && e.data.message.isError === false)).toBe(true)

  await handle.dispose()
  const resumed = await ctx.agents.resume({
    resumeSessionId: brandString<SessionId>('live-claude-smoke'),
    setup: async (agentCtx: Context) => { await ctx.agentPresets.mount(agentCtx, 'harness-claude') },
  })
  agent = resumed.agent
  agent.followup(createUserMessage({
    content: [{ type: 'text', text: 'Earlier I asked you to read a file. Reply with only the full token from that file, exactly as written.' }],
    source: { kind: 'user' },
  }))
  await agent.whenIdle()
  const resumedMessages = agent.session.deriveMessages().filter((m): m is Extract<Message, { role: 'assistant' }> => m.role === 'assistant')
  const resumedText = resumedMessages.at(-1)?.content.flatMap(b => b.type === 'text' ? [b.text] : []).join('').trim() ?? ''
  const resumedEnd = (await agent.session.readEvents()).filter(e => e.type === 'turn/end').at(-1)
  console.log('LIVE_CLAUDE_RESUME', JSON.stringify({ text: resumedText, end: resumedEnd?.type === 'turn/end' ? resumedEnd.data : undefined }))
  expect(resumedText).toContain('cobalt-731')
  expect(resumedEnd?.type === 'turn/end' ? resumedEnd.data : undefined).toMatchObject({ reason: { kind: 'completed' } })
})
