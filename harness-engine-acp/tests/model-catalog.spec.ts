import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { acpModelsFromSession, agyModelsFromConfig, invalidateAgyCatalog, readAgyCatalogFile, resolveAgyCatalogFile } from '../src/model-catalog.ts'

const directories: string[] = []

afterEach(() => {
  invalidateAgyCatalog()
  for (const dir of directories.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  directories.push(dir)
  return dir
}

function agyConfig(): unknown {
  return {
    gateway: { apiKey: 'do-not-retain-secret', url: 'https://example.invalid', customHeaders: { 'x-goog-api-key': 'do-not-retain-secret' } },
    models: {
      defaultModelId: 'gemini-4-hydrogen-medium',
      list: [
        { modelId: 'gemini-4-hydrogen-low', maxTokens: 1048576, maxOutputTokens: 65536, supportsImages: true },
        { modelId: 'gemini-4-hydrogen-medium', maxTokens: 1048576, maxOutputTokens: 65536, supportsImages: true },
        { modelId: 'gemini-4-hydrogen-high', maxTokens: 1048576, maxOutputTokens: 65536, supportsImages: true },
        { modelId: 'gemini-4-hydrogen-xhigh', maxTokens: 1048576, maxOutputTokens: 65536, supportsImages: true },
        { modelId: 'gemini-4-neon-low', maxTokens: 1048576, maxOutputTokens: 65536, supportsImages: true },
        { modelId: 'gemini-4-neon-medium', maxTokens: 1048576, maxOutputTokens: 65536, supportsImages: true },
        { modelId: 'gemini-4-neon-high', maxTokens: 1048576, maxOutputTokens: 65536, supportsImages: true },
        { modelId: 'gemini-4-neon-xhigh', maxTokens: 1048576, maxOutputTokens: 65536, supportsImages: true },
        { modelId: 'gemini-4-carbon-low', maxTokens: 1048576, maxOutputTokens: 32768, supportsImages: true },
        { modelId: 'gemini-4-carbon-medium', maxTokens: 1048576, maxOutputTokens: 32768, supportsImages: true },
        { modelId: 'gemini-4-carbon-high', maxTokens: 1048576, maxOutputTokens: 32768, supportsImages: true },
        { modelId: 'gemini-4-argon-low', maxTokens: 1048576, maxOutputTokens: 32768, supportsImages: true },
        { modelId: 'gemini-4-argon-medium', maxTokens: 1048576, maxOutputTokens: 32768, supportsImages: true },
        { modelId: 'gemini-4-argon-high', maxTokens: 1048576, maxOutputTokens: 32768, supportsImages: true },
        { modelId: 'gemini-pro-orchestrator', maxTokens: 1048576, maxOutputTokens: 65536, supportsImages: true },
      ],
    },
  }
}

describe('agy model catalog reader', () => {
  it('derives four families, efforts, defaults, windows, and modalities without retaining gateway fields', () => {
    const rows = agyModelsFromConfig(agyConfig())!
    expect(rows.map(row => row.id)).toEqual(['gemini-4-hydrogen', 'gemini-4-neon', 'gemini-4-carbon', 'gemini-4-argon'])
    expect(rows.map(row => row.name)).toEqual(['Gemini 4 Hydrogen', 'Gemini 4 Neon', 'Gemini 4 Carbon', 'Gemini 4 Argon'])
    expect(rows.map(row => row.efforts)).toEqual([
      ['low', 'medium', 'high', 'xhigh'],
      ['low', 'medium', 'high', 'xhigh'],
      ['low', 'medium', 'high'],
      ['low', 'medium', 'high'],
    ])
    expect(rows[0]).toEqual({
      id: 'gemini-4-hydrogen', name: 'Gemini 4 Hydrogen', default: true, contextWindow: 1048576,
      efforts: ['low', 'medium', 'high', 'xhigh'], defaultEffort: 'medium', inputModalities: ['text', 'image'],
    })
    expect(rows.slice(1).every(row => row.default === false && row.defaultEffort === 'medium')).toBe(true)
    expect(rows.every(row => row.contextWindow === 1048576 && row.inputModalities.join(',') === 'text,image')).toBe(true)
    const serialized = JSON.stringify(rows)
    expect(serialized).not.toContain('do-not-retain-secret')
    expect(serialized).not.toContain('gateway')
    expect(serialized).not.toContain('gemini-pro-orchestrator')
  })

  it('keeps unknown model suffixes and falls back to the first family when no default resolves', () => {
    const rows = agyModelsFromConfig({
      models: {
        list: [
          { modelId: 'gpt-6.2-sol', maxTokens: 1000, supportsImages: false },
          { modelId: 'gemini-4-neon-high', maxTokens: 2000, supportsImages: true },
          { modelId: 'gemini-4-neon-low', maxTokens: 2000 },
          { modelId: '' },
          { modelId: 42 },
        ],
      },
    })!
    expect(rows.map(row => row.id)).toEqual(['gpt-6.2-sol', 'gemini-4-neon'])
    expect(rows[0]).toMatchObject({ name: 'Gpt 6.2 Sol', default: true, efforts: [], contextWindow: 1000, inputModalities: ['text'] })
    expect(rows[1]).toMatchObject({ default: false, efforts: ['high', 'low'], contextWindow: 2000, inputModalities: ['text', 'image'] })
  })

  it('returns undefined for malformed or model-less documents', () => {
    expect(agyModelsFromConfig(undefined)).toBeUndefined()
    expect(agyModelsFromConfig(null)).toBeUndefined()
    expect(agyModelsFromConfig({})).toBeUndefined()
    expect(agyModelsFromConfig({ models: {} })).toBeUndefined()
    expect(agyModelsFromConfig({ models: { list: 'nope' } })).toBeUndefined()
    expect(agyModelsFromConfig({ models: { list: [{ modelId: ' ' }, null] } })).toBeUndefined()
  })

  it('reads the file, caches only derived rows by file state, and invalidates explicitly', () => {
    const dir = tempDir('dsh-agy-catalog-')
    const file = join(dir, 'config.json')
    writeFileSync(file, JSON.stringify(agyConfig()))
    const first = readAgyCatalogFile(file)!
    expect(first).toHaveLength(4)
    expect(readAgyCatalogFile(file)).toBe(first)
    writeFileSync(file, JSON.stringify({
      gateway: { apiKey: 'new-secret' },
      models: { defaultModelId: 'gemini-4-neon-high', list: [
        { modelId: 'gemini-4-neon-low' },
        { modelId: 'gemini-4-neon-high' },
        { modelId: 'gemini-pro-orchestrator' },
      ] },
    }))
    invalidateAgyCatalog(file)
    const next = readAgyCatalogFile(file)!
    expect(next).not.toBe(first)
    expect(next).toEqual([{
      id: 'gemini-4-neon', name: 'Gemini 4 Neon', default: true,
      efforts: ['low', 'high'], defaultEffort: 'high', inputModalities: ['text'],
    }])
    writeFileSync(file, '{')
    invalidateAgyCatalog(file)
    expect(readAgyCatalogFile(file)).toBeUndefined()
    expect(readAgyCatalogFile(join(dir, 'missing.json'))).toBeUndefined()
  })

  it('resolves explicit modelCatalogFile first, normalizes CC Switch roots, and never falls back past an override', () => {
    const home = tempDir('dsh-agy-home-')
    expect(resolveAgyCatalogFile(undefined, { home })).toBeUndefined()
    const defaultConfig = join(home, '.gemini', 'config', 'config.json')
    mkdirSync(join(home, '.gemini', 'config'), { recursive: true })
    writeFileSync(defaultConfig, '{}')
    expect(resolveAgyCatalogFile(undefined, { home })).toBe(defaultConfig)
    mkdirSync(join(home, '.cc-switch'), { recursive: true })
    writeFileSync(join(home, '.cc-switch', 'settings.json'), JSON.stringify({ agyConfigDir: '~/.agy-custom' }))
    expect(resolveAgyCatalogFile(undefined, { home })).toBeUndefined()
    const customConfig = join(home, '.agy-custom', 'config', 'config.json')
    mkdirSync(join(home, '.agy-custom', 'config'), { recursive: true })
    writeFileSync(customConfig, '{}')
    expect(resolveAgyCatalogFile(undefined, { home })).toBe(customConfig)
    for (const suffix of ['config', 'antigravity-cli', 'antigravity', 'config/']) {
      writeFileSync(join(home, '.cc-switch', 'settings.json'), JSON.stringify({ agyConfigDir: `  ~/.agy-custom/${suffix}  ` }))
      expect(resolveAgyCatalogFile(undefined, { home })).toBe(customConfig)
    }
    writeFileSync(join(home, '.cc-switch', 'settings.json'), JSON.stringify({ agyConfigDir: 'relative-agy' }))
    mkdirSync(join(home, 'relative-agy', 'config'), { recursive: true })
    writeFileSync(join(home, 'relative-agy', 'config', 'config.json'), '{}')
    expect(resolveAgyCatalogFile(undefined, { home })).toBeUndefined()
    const explicit = join(home, 'explicit.json')
    expect(resolveAgyCatalogFile(explicit, { home })).toBe(explicit)
    expect(resolveAgyCatalogFile(join(home, 'missing.json'), { home })).toBe(join(home, 'missing.json'))
  })
})

describe('ACP session model catalog', () => {
  const policy = [{ id: 'old', name: 'Old', default: true, efforts: ['default', 'low', 'high'], defaultEffort: 'default', inputModalities: ['text', 'image'] as ('text' | 'image')[] }]

  it('keeps only CC Switch custom_provider rows and resolves a missing current default by model name', () => {
    const rows = acpModelsFromSession({
      currentModelId: 'minimax/MiniMax-M3.1-Flash',
      availableModels: [
        { modelId: 'minimax/MiniMax-M4', name: 'M4', _meta: { 'minimax-code/model': { providerId: 'minimax', contextLimit: 400000, thinking: { effortOptions: ['low', 'high', 'default'], defaultEffort: 'default' } } } },
        { modelId: 'custom_provider:demo/MiniMax-M5', name: 'MiniMax-M5', _meta: { 'minimax-code/model': { providerId: 'custom_provider:demo', contextLimit: 1000000, thinking: { effortOptions: ['low', 'high', 'default'], defaultEffort: 'default' } } } },
        { modelId: 'custom_provider:demo/MiniMax-M3.1-Flash', name: 'MiniMax-M3.1-Flash', _meta: { 'minimax-code/model': { providerId: 'custom_provider:demo', contextLimit: 1000000, thinking: { mode: 'switchable' } } } },
        { modelId: 'custom_provider:demo/MiniMax-M5', name: 'duplicate' },
      ],
    }, policy)
    expect(rows?.map(model => model.id)).toEqual(['custom_provider:demo/MiniMax-M5', 'custom_provider:demo/MiniMax-M3.1-Flash'])
    expect(rows?.[0]).toMatchObject({ name: 'MiniMax-M5', default: false, contextWindow: 1000000, efforts: ['low', 'high', 'default'], defaultEffort: 'default', inputModalities: ['text', 'image'] })
    expect(rows?.[1]).toMatchObject({ name: 'MiniMax-M3.1-Flash', default: true, contextWindow: 1000000, efforts: [], inputModalities: ['text', 'image'] })
    expect(rows?.[1]?.defaultEffort).toBeUndefined()
  })

  it('keeps MiniMax built-ins when no custom provider is advertised', () => {
    const rows = acpModelsFromSession({
      currentModelId: 'minimax/MiniMax-M4',
      availableModels: [
        { modelId: 'minimax/MiniMax-M4', name: 'M4', _meta: { 'minimax-code/model': { providerId: 'minimax', contextLimit: 400000 } } },
        { modelId: 'minimax/MiniMax-M3', name: 'M3', _meta: { 'minimax-code/model': { providerId: 'minimax', contextLimit: 512000 } } },
      ],
    }, policy)
    expect(rows?.map(model => model.id)).toEqual(['minimax/MiniMax-M4', 'minimax/MiniMax-M3'])
    expect(rows?.find(model => model.default)?.id).toBe('minimax/MiniMax-M4')
    expect(acpModelsFromSession({ availableModels: [{ modelId: 'plain-a' }, { modelId: 'plain-b' }] }, policy)?.map(model => model.id))
      .toEqual(['plain-a', 'plain-b'])
  })

  it('falls back to the previous default id, then the first row, then undefined', () => {
    expect(acpModelsFromSession({ availableModels: [{ modelId: 'new' }, { modelId: 'old' }] }, policy)?.find(model => model.default)?.id).toBe('old')
    expect(acpModelsFromSession({ currentModelId: 'missing', availableModels: [{ modelId: 'new' }, { modelId: 'old' }] }, policy)?.find(model => model.default)?.id).toBe('old')
    expect(acpModelsFromSession({ availableModels: [{ modelId: 'new' }] }, policy)?.find(model => model.default)?.id).toBe('new')
    expect(acpModelsFromSession({ availableModels: [] }, policy)).toBeUndefined()
    expect(acpModelsFromSession({ availableModels: [{ name: 'no id' }] }, policy)).toBeUndefined()
    expect(acpModelsFromSession({ availableModels: 'no' }, policy)).toBeUndefined()
    expect(acpModelsFromSession(null, policy)).toBeUndefined()
  })
})
