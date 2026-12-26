/**
 * Opt-in live catalog smoke against an installed ZCode ACP adapter. Never runs in the normal suite.
 * Set DSH_LIVE_ZCODE to the adapter's dist/cli.js path. It opens short-lived probe sessions only (no prompt, no model call)
 * and reads the current user's ZCode provider configuration read-only.
 */
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { Context } from '@deepseek-ai/cordis'
import { afterEach, expect, it } from 'vitest'
import LocalSubprocessRuntime from '@deepseek-ai/dsh-subprocess-local'
import * as acp from '../src/index.ts'
import { acpCatalogSelectionFromProviderConfig } from '../src/model-catalog.ts'
import { openAcpConversation, type AcpConversationSpec } from '../src/conversation.ts'

const executable = process.env.DSH_LIVE_ZCODE
const contexts: Context[] = []
const directories: string[] = []

interface CapturedModel { readonly id: string; readonly name: string; readonly contextWindow?: number; readonly efforts?: readonly string[]; readonly defaultEffort?: string }
interface CapturedEngine { readonly routes: Record<string, { readonly models: readonly CapturedModel[] }> }

afterEach(async () => {
  for (const ctx of contexts.splice(0)) await ctx.fiber.dispose()
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true })
})

it.runIf(executable !== undefined && executable !== '')('mirrors the real cc-switch ZCode model list, context windows, and thinking levels for every model', { timeout: 90_000 }, async () => {
  const state = mkdtempSync(join(tmpdir(), 'dsh-live-zcode-'))
  directories.push(state)
  const selectionFile = join(homedir(), '.zcode', 'v2', 'provider_config.json')
  const selection = acpCatalogSelectionFromProviderConfig(JSON.parse(readFileSync(selectionFile, 'utf8')))
  expect(selection).toBeDefined()
  const expected = (selection?.providers ?? []).flatMap(provider => provider.models.map(modelId => ({ id: provider.providerId + '\\' + modelId, name: modelId })))
  expect(expected.length).toBeGreaterThan(0)
  const ctx = new Context()
  contexts.push(ctx)
  let captured: CapturedEngine | undefined
  ctx.provide('harness' as never, { registerEngine(definition: CapturedEngine) { captured = definition } } as never)
  await ctx.plugin(LocalSubprocessRuntime)
  await ctx.plugin(acp, {
    engine: 'zcode', displayName: 'ZCode', preset: 'harness-zcode',
    command: process.execPath, args: [executable!],
    configOptions: { model: 'model', effort: 'thought' }, resume: ['load'],
    modelsFromAcpConfigOptions: true,
    modelCatalogSelectionFile: selectionFile,
    modelCatalogWatchFile: selectionFile,
    routes: { zcode: { displayName: 'ZCode', env: {
      ZCODE_BIN: 'D:/01_DevTools/dsh-engine-clis/zcode-cli/glm/zcode.cjs',
      ZCODE_NODE: 'D:/01_DevTools/nodeJS/node.exe',
      ZCODE_BUILTIN_PROVIDER_CONFIG_FILE: 'D:/01_DevTools/dsh-engine-clis/zcode-cli/config/provider/zcode-builtin.json',
    }, models: [{
      id: 'zcode-bigmodel\\glm-5.3-flash', name: 'glm-5.3-flash', default: true, contextWindow: 1_000_000,
      efforts: ['low', 'high', 'max'], defaultEffort: 'max', inputModalities: ['text', 'image'],
    }] } },
  })
  let models: readonly CapturedModel[] = []
  // Every configured model is probed once to learn its own reasoning choices; wait until each advertised row has them.
  // The three GLM-5.3 variants expose low/high/max (default max), while GLM-5.4 exposes disabled/enabled (default enabled).
  for (let attempt = 0; attempt < 200; attempt++) {
    models = captured?.routes.zcode?.models ?? []
    if (models.length === expected.length && models.every(model => (model.efforts ?? []).length > 0 && model.defaultEffort !== undefined)) break
    await sleep(250)
  }
  console.log('LIVE_ZCODE', JSON.stringify({ count: models.length, expectedCount: expected.length, models: models.map(model => ({ id: model.id, name: model.name, contextWindow: model.contextWindow ?? null, efforts: model.efforts ?? [], defaultEffort: model.defaultEffort ?? null })) }))
  expect(models.map(model => model.id)).toEqual(expected.map(model => model.id))
  expect(models.map(model => model.name)).toEqual(expected.map(model => model.name))
  expect(models.some(model => model.id.startsWith('account:'))).toBe(false)
  // Only the default route row carries contextWindow; the three other live rows must inherit that 1M policy.
  expect(models.map(model => model.contextWindow)).toEqual(expected.map(() => 1_000_000))
  const known: Record<string, { readonly efforts: readonly string[]; readonly defaultEffort: string }> = {
    'zcode-bigmodel\\glm-5.3-flash': { efforts: ['low', 'high', 'max'], defaultEffort: 'max' },
    'zcode-bigmodel\\glm-5.3-flashx': { efforts: ['low', 'high', 'max'], defaultEffort: 'max' },
    'zcode-bigmodel\\glm-5.3-flashx-legal': { efforts: ['low', 'high', 'max'], defaultEffort: 'max' },
    'zcode-bigmodel\\glm-5.4': { efforts: ['disabled', 'enabled'], defaultEffort: 'enabled' },
  }
  for (const model of models) {
    expect(model.efforts?.length ?? 0).toBeGreaterThan(0)
    expect(model.efforts).toContain(model.defaultEffort)
    const exact = known[model.id]
    if (exact !== undefined) {
      expect(model.efforts).toEqual(exact.efforts)
      expect(model.defaultEffort).toBe(exact.defaultEffort)
    }
  }
})

it.runIf(executable !== undefined && executable !== '')('applies GLM-5.4 enabled/disabled in real no-prompt sessions and rejects another model\'s thought vocabulary', { timeout: 150_000 }, async () => {
  const state = mkdtempSync(join(tmpdir(), 'dsh-live-zcode-start-'))
  directories.push(state)
  const ctx = new Context()
  contexts.push(ctx)
  await ctx.plugin(LocalSubprocessRuntime)
  const runtime = (ctx as unknown as { subprocess: { spawn: AcpConversationSpec['spawn'] } }).subprocess
  const glm54 = 'zcode-bigmodel\\glm-5.4'
  const flash = 'zcode-bigmodel\\glm-5.3-flash'
  const env = {
    ZCODE_BIN: 'D:/01_DevTools/dsh-engine-clis/zcode-cli/glm/zcode.cjs',
    ZCODE_NODE: 'D:/01_DevTools/nodeJS/node.exe',
    ZCODE_BUILTIN_PROVIDER_CONFIG_FILE: 'D:/01_DevTools/dsh-engine-clis/zcode-cli/config/provider/zcode-builtin.json',
  }
  const spec: AcpConversationSpec = {
    displayName: 'ZCode', command: process.execPath, args: [executable!],
    configOptions: { model: 'model', effort: 'thought' }, resume: ['load'],
    modelsFromAcpConfigOptions: true,
    isCatalogModel: value => value === glm54 || value === flash,
    startTimeoutMs: 60_000, cancelGraceMs: 10_000, disposeEofGraceMs: 6000, disposeGraceMs: 3000,
    spawn: request => runtime.spawn(request),
    warn: () => {},
  }
  const open = async (model: string, effort: string) => {
    const conversation = await openAcpConversation(spec, {
      provider: 'zcode', model, reasoningEffort: effort, cwd: state, env, signal: new AbortController().signal,
    } as never)
    try { return conversation.modelReceipt } finally { await conversation.close() }
  }
  // GLM-5.4 is switched first and then accepts its own disabled/enabled choices; no prompt or model call is sent.
  for (const effort of ['enabled', 'disabled']) {
    const receipt = await open(glm54, effort)
    expect(receipt?.completed).toMatchObject({
      transport: 'config', modelOptionId: 'model', modelValue: glm54, effortOptionId: 'thought', effortValue: effort,
    })
  }
  // enabled belongs to GLM-5.4, not to the GLM-5.3 flash vocabulary (low/high/max): rejecting it before sending a prompt
  // or an effort selection RPC proves validation uses the target model's echoed thought list.
  let rejected: unknown
  try { await open(flash, 'enabled') } catch (error: unknown) { rejected = error }
  expect(String(rejected)).toContain('effort: option "thought" does not offer "enabled"')
})

