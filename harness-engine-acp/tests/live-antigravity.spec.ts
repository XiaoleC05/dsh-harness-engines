/**
 * Opt-in live smoke against an installed Antigravity ACP binary. Never runs in the normal suite.
 * Set DSH_LIVE_AGY to the executable shim (on Windows the PATH `cli\agy.exe`, which follows CC Switch's profile).
 * The prompt asks for a fixed public reply and uses no tools.
 */
import { mkdtempSync, rmSync } from 'node:fs'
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
import * as acp from '../src/index.ts'

const executable = process.env.DSH_LIVE_AGY
const contexts: Context[] = []
const directories: string[] = []

afterEach(async () => {
  for (const ctx of contexts.splice(0)) await ctx.fiber.dispose()
  for (const dir of directories.splice(0)) rmSync(dir, { recursive: true, force: true })
})

it.runIf(executable !== undefined && executable !== '')('real Antigravity streams an answer with native occupancy and window', { timeout: 120_000 }, async () => {
  const state = mkdtempSync(join(tmpdir(), 'dsh-live-agy-'))
  directories.push(state)
  const ctx = new Context()
  contexts.push(ctx)
  ctx.baseUrl = new URL('./', import.meta.url).href
  await ctx.plugin(Loader)
  ctx.loader.builtins.group = Group
  await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false } })
  await ctx.plugin(JsonlSessionPersistence, { root: join(state, 'sessions'), compression: 'none' })
  await ctx.plugin(AgentLoop, {})
  await ctx.plugin(AgentPresets, { default: 'harness-antigravity' })
  await ctx.plugin({
    inject: ['agentPresets'],
    async* apply(child: Context) { yield await child.agentPresets.register({ id: 'harness-antigravity', plugins: [] }) },
  })
  await ctx.plugin(LocalSubprocessRuntime)
  await ctx.plugin(HarnessService, {})
  await ctx.plugin(acp, {
    engine: 'antigravity', displayName: 'Antigravity', preset: 'harness-antigravity',
    command: executable!, args: ['acp'], configOptions: { model: 'model', effort: 'thought_level' }, resume: ['resume', 'load'],
    routes: { antigravity: { displayName: 'Antigravity', models: [{
      id: 'gemini-4-hydrogen', name: 'Gemini 4 Hydrogen', default: true, contextWindow: 1_000_000,
      inputModalities: ['text', 'image'], efforts: ['low', 'medium', 'high', 'xhigh'], defaultEffort: 'high',
    }] } },
  })
  const { agent } = await ctx.agents.create({
    sessionId: brandString<SessionId>('live-antigravity-smoke'),
    agentOptions: { provider: 'antigravity', model: 'gemini-4-hydrogen', reasoningEffort: brandString<ReasoningEffortId>('high') },
    meta: { cwd: state, agentPreset: 'harness-antigravity' },
    setup: async (agentCtx: Context) => { await ctx.agentPresets.mount(agentCtx, 'harness-antigravity') },
  })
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
  console.log('LIVE_ANTIGRAVITY', JSON.stringify({
    text, thoughtChars: thought.length, reasoningBlocks: messages.flatMap(m => m.content.filter(b => b.type === 'reasoning')).length,
    usage, contextUsed: status?.contextUsed, contextWindow: status?.contextWindow,
    end: end?.type === 'turn/end' ? end.data : undefined,
  }))
  expect(text).toContain('pong')
  // A ping is not guaranteed to expose a reasoning summary; visible and counted reasoning are diagnostics only.
  expect(end?.type === 'turn/end' ? end.data : undefined).toMatchObject({ reason: { kind: 'completed' } })
  expect(usage?.inputTokens).toBeGreaterThan(0)
  expect(usage?.outputTokens).toBeGreaterThan(0)
  expect(status?.contextUsed).toBeGreaterThan(0)
  expect(status?.contextWindow).toBeGreaterThanOrEqual(1_000_000)
})
