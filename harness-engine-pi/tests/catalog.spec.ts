import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import Group from '@deepseek-ai/cordis-plugin-group'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import * as JsonlSessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import LocalSubprocessRuntime from '@deepseek-ai/dsh-subprocess-local'
import HarnessService from '../../harness/src/index.ts'
import { readPiCatalog } from '../src/catalog.ts'
import * as pi from '../src/index.ts'

const directories: string[] = []
function directory() {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-pi-catalog-'))
  directories.push(dir)
  return dir
}
afterEach(() => {
  for (const dir of directories.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const routes: Record<string, pi.RouteConfig> = {
  'pi-deepseek': {
    provider: 'deepseek', displayName: 'Pi · DeepSeek',
    models: [
      { id: 'v4-pro', default: true, contextWindow: 1000000, efforts: ['off', 'high', 'max'], defaultEffort: 'high' },
      { id: 'v4-flash', contextWindow: 1000000, efforts: ['off', 'high', 'max'] },
    ],
  },
}

it('uses the Pi provider and model default without conflating DSH provider aliases', () => {
  const dir = directory()
  writeFileSync(join(dir, 'settings.json'), JSON.stringify({
    defaultProvider: 'deepseek', defaultModel: 'v4-flash', defaultThinkingLevel: 'max',
  }))
  writeFileSync(join(dir, 'models.json'), `{
    // This URL and header are configuration for Pi alone.
    "providers": {
      "deepseek": { "modelOverrides": { "v4-flash": { "contextWindow": 131072, "name": "Flash" } } },
      "local": {
        "api": "openai-completions", "baseUrl": "https://example.invalid/v1", "apiKey": "private",
        "headers": { "x-test": "private" },
        "models": [
          { "id": "v4-flash", "input": ["text","image"], "reasoning": true,
            "thinkingLevelMap": { "minimal": null, "low": null, "medium": null, "max": "max" } }
        ]
      }
    }
  }`)
  const catalog = readPiCatalog(dir, routes)
  expect(catalog.selection).toEqual({ provider: 'pi-deepseek', model: 'v4-flash' })
  expect(catalog.routes['pi-deepseek']?.models[1]).toMatchObject({
    name: 'Flash', contextWindow: 131072, efforts: ['off', 'high', 'max'], defaultEffort: 'max',
  })
  expect(catalog.routes['pi-local']).toEqual({
    provider: 'local', models: [{ id: 'v4-flash', name: 'v4-flash', contextWindow: 128000,
      inputModalities: ['text', 'image'], efforts: ['off', 'high', 'max'], defaultEffort: 'max' }],
  })
  expect(JSON.stringify(catalog)).not.toMatch(/private|example\.invalid/u)
})

it('supports a settings-only provider, de-duplicates configured models and ignores incomplete writes', () => {
  const dir = directory()
  writeFileSync(join(dir, 'settings.json'), JSON.stringify({ defaultProvider: 'other', defaultModel: 'chosen' }))
  expect(readPiCatalog(dir, {}).selection).toEqual({ provider: 'pi-other', model: 'chosen' })
  writeFileSync(join(dir, 'settings.json'), '{')
  writeFileSync(join(dir, 'models.json'), JSON.stringify({
    providers: { deepseek: { models: [{ id: 'v4-pro', name: 'Custom' }, { id: 'v4-pro', name: 'New' }] } },
  }))
  const catalog = readPiCatalog(dir, routes)
  expect(catalog.selection).toEqual({ provider: 'pi-deepseek', model: 'v4-pro' })
  expect(catalog.routes['pi-deepseek']?.models.map(model => model.name)).toEqual(['New', 'v4-flash'])
})

it('registers the Pi adapter and updates its live catalog without starting the CLI', async () => {
  const dir = directory()
  const ctx = new Context()
  try {
    ctx.baseUrl = new URL('./', import.meta.url).href
    await ctx.plugin(Loader)
    ctx.loader.builtins.group = Group
    await mountAgentLoopTestDependencies(ctx)
    await ctx.plugin(JsonlSessionPersistence, { root: directory(), compression: 'none' })
    await ctx.plugin(AgentLoop, {})
    await ctx.plugin(LocalSubprocessRuntime)
    await ctx.plugin(HarnessService, {})
    await ctx.plugin(pi, {
      engine: 'pi', displayName: 'Pi', preset: 'harness-pi', command: 'unused', agentDir: dir, routes,
    })
    const list = async () => (await ctx.llm.listModels('pi-deepseek')).map(row => row.id)
    expect(await list()).toEqual(['v4-pro', 'v4-flash'])
    expect(await ctx.llm.resolveModelInfo('pi-deepseek', 'v4-pro')).toMatchObject({
      reasoning: { defaultEffort: 'high' }, context: { contextWindow: 1000000 },
    })
    writeFileSync(join(dir, 'settings.json'), JSON.stringify({ defaultProvider: 'deepseek', defaultModel: 'new' }))
    await vi.waitFor(async () => expect(await list()).toContain('new'), { timeout: 3000 })
  } finally {
    await ctx.fiber.dispose()
  }
})
