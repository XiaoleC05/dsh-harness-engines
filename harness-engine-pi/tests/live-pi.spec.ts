/**
 * Opt-in live smoke against an installed Pi Coding Agent. Never runs in the normal suite.
 * Set DSH_LIVE_PI to the executable or npm shim; the installed agent directory comes from PI_CODING_AGENT_DIR.
 * For a CC Switch-backed custom provider also set DSH_LIVE_PI_CCSWITCH to its Codex provider name and point
 * DSH_LIVE_PI_AGENT_DIR at a Pi profile whose models.json references $DSH_PI_API_KEY.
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
import * as pi from '../src/index.ts'

const executable = process.env.DSH_LIVE_PI
const ccProvider = process.env.DSH_LIVE_PI_CCSWITCH || undefined
const agentDir = process.env.DSH_LIVE_PI_AGENT_DIR || undefined
const routeId = ccProvider === undefined ? 'pi-deepseek' : 'pi-aicodewith'
const contexts: Context[] = []
const directories: string[] = []

afterEach(async () => {
  for (const ctx of contexts.splice(0)) await ctx.fiber.dispose()
  for (const dir of directories.splice(0)) rmSync(dir, { recursive: true, force: true })
})

it.runIf(executable !== undefined && executable !== '')('real Pi streams an answer with prompt-only occupancy and reported window', { timeout: 120_000 }, async () => {
  const state = mkdtempSync(join(tmpdir(), 'dsh-live-pi-'))
  directories.push(state)
  const ctx = new Context()
  contexts.push(ctx)
  ctx.baseUrl = new URL('./', import.meta.url).href
  await ctx.plugin(Loader)
  ctx.loader.builtins.group = Group
  await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false } })
  await ctx.plugin(JsonlSessionPersistence, { root: join(state, 'sessions'), compression: 'none' })
  await ctx.plugin(AgentLoop, {})
  await ctx.plugin(AgentPresets, { default: 'harness-pi' })
  await ctx.plugin({
    inject: ['agentPresets'],
    async* apply(child: Context) { yield await child.agentPresets.register({ id: 'harness-pi', plugins: [] }) },
  })
  await ctx.plugin(LocalSubprocessRuntime)
  await ctx.plugin(HarnessService, {})
  await ctx.plugin(pi, {
    engine: 'pi', displayName: 'Pi', preset: 'harness-pi', command: executable!,
    ...agentDir === undefined ? {} : { agentDir },
    ...ccProvider === undefined ? {} : { ccswitchCredential: { name: ccProvider } },
    routes: ccProvider === undefined
      ? { 'pi-deepseek': { provider: 'deepseek', displayName: 'DeepSeek', models: [{
        id: 'deepseek-v4-pro', name: 'DeepSeek V4 Pro', default: true, contextWindow: 1_000_000,
        efforts: ['off', 'minimal', 'low', 'medium', 'high', 'xhigh'], defaultEffort: 'high',
      }] } }
      : { 'pi-aicodewith': { provider: 'aicodewith', displayName: 'AICodeWith', models: [{
        id: 'gpt-6.2-sol', name: 'GPT 6.2 Sol', default: true, contextWindow: 272_000,
        inputModalities: ['text', 'image'], efforts: ['low', 'medium', 'high', 'xhigh', 'max'], defaultEffort: 'high',
      }] } },
  })
  const models = await ctx.llm.listModels(routeId)
  console.log('LIVE_PI_MODELS', JSON.stringify(models.map(model => ({ id: model.id, default: model.default, efforts: model.efforts, defaultEffort: model.defaultEffort }))))
  expect(models.length).toBeGreaterThan(0)
  const chosen = models.find(model => model.default === true) ?? models[0]!
  const { agent } = await ctx.agents.create({
    sessionId: brandString<SessionId>('live-pi-smoke'),
    agentOptions: {
      provider: routeId, model: chosen.id,
      ...chosen.defaultEffort === undefined ? {} : { reasoningEffort: brandString<ReasoningEffortId>(chosen.defaultEffort) },
    },
    meta: { cwd: state, agentPreset: 'harness-pi' },
    setup: async (agentCtx: Context) => { await ctx.agentPresets.mount(agentCtx, 'harness-pi') },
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
  console.log('LIVE_PI', JSON.stringify({
    text, thoughtChars: thought.length, reasoningBlocks: messages.flatMap(m => m.content.filter(b => b.type === 'reasoning')).length,
    usage, contextUsed: status?.contextUsed, contextWindow: status?.contextWindow,
    end: end?.type === 'turn/end' ? end.data : undefined,
  }))
  expect(text).toContain('pong')
  expect(end?.type === 'turn/end' ? end.data : undefined).toMatchObject({ reason: { kind: 'completed' } })
  expect(usage?.outputTokens).toBeGreaterThan(0)
  const promptTokens = (usage?.inputTokens ?? 0) + (usage?.cacheReadTokens ?? 0) + (usage?.cacheWriteTokens ?? 0)
  expect(promptTokens).toBeGreaterThan(0)
  expect(status?.contextUsed).toBe(promptTokens)
  expect(status?.contextWindow).toBeGreaterThan(0)
})
