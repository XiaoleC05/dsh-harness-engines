import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { acpCatalogSelectionFromProviderConfig, acpModelsForSelection, acpModelsFromSession, acpModelsWithObservedReasoning, acpObservedReasoning, agyModelsFromConfig, invalidateAgyCatalog, readAgyCatalogFile, resolveAgyCatalogFile } from '../src/model-catalog.ts'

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

  it('derives a live catalog from ACP configOptions and attributes observed efforts to the selected model only', () => {
    const fallback = [
      { id: 'account:plan\\GLM-5.3', name: 'GLM-5.3', default: true, efforts: ['low', 'high', 'max'], defaultEffort: 'max', inputModalities: ['text', 'image'] as ('text' | 'image')[] },
      { id: 'vendor\\glm-5.3-flashx', name: 'FlashX', contextWindow: 128000, efforts: ['low', 'max'], defaultEffort: 'max', inputModalities: ['text'] as ('text' | 'image')[] },
    ]
    const configOptions = [
      { id: 'model', name: 'Model', category: 'model', type: 'select', currentValue: 'account:plan\\GLM-5.3', options: [
        { value: 'account:plan\\GLM-5.3', name: 'Coding Plan › GLM-5.3' },
        { group: 'Personal', name: 'Personal', options: [
          { value: 'vendor\\glm-5.3-flashx', name: 'BigModel API Key › glm-5.3-flashx' },
          { value: 'vendor\\glm-5.4', name: 'BigModel API Key › glm-5.4' },
        ] },
        { value: 'vendor\\glm-5.4', name: 'duplicate' },
      ] },
      { id: 'thought', name: 'Thought', category: 'thought_level', type: 'select', currentValue: 'max', options: [{ value: 'low' }, { value: 'high' }, { value: 'max' }] },
      { id: 'mode', name: 'Mode', type: 'select', currentValue: 'build', options: [{ value: 'build' }] },
    ]
    const rows = acpModelsFromSession({ configOptions }, fallback, { effortOptionId: 'thought' })
    expect(rows?.map(row => row.id)).toEqual(['account:plan\\GLM-5.3', 'vendor\\glm-5.3-flashx', 'vendor\\glm-5.4'])
    expect(rows?.map(row => row.name)).toEqual(['Coding Plan › GLM-5.3', 'BigModel API Key › glm-5.3-flashx', 'BigModel API Key › glm-5.4'])
    expect(rows?.[0]).toMatchObject({ default: true, efforts: ['low', 'high', 'max'], defaultEffort: 'max', inputModalities: ['text', 'image'] })
    // Static rows keep their configured policy; unknown rows advertise no effort so DSH cannot send an unaccepted level.
    expect(rows?.[1]).toMatchObject({ default: false, efforts: ['low', 'max'], defaultEffort: 'max', contextWindow: 128000, inputModalities: ['text'] })
    expect(rows?.[2]).toMatchObject({ default: false, efforts: [], inputModalities: ['text', 'image'] })
    expect(rows?.[2]?.defaultEffort).toBeUndefined()
    expect(rows?.[2]?.contextWindow).toBeUndefined()
  })

  it('inherits the default 1M context policy on every selected GLM row from a live configOptions catalog', () => {
    const modelIds = ['glm-5.3-flash', 'glm-5.3-flashx', 'glm-5.3-flashx-legal', 'glm-5.4']
    // The singleton route fallback is the default policy; ZCode advertises these four only in the live selector.
    const fallback = [{
      id: `zcode-bigmodel\\${modelIds[0]}`, name: modelIds[0], default: true, contextWindow: 1_000_000,
      inputModalities: ['text', 'image'] as ('text' | 'image')[],
    }]
    const configOptions = [{
      id: 'model', name: 'Model', category: 'model', type: 'select', currentValue: `zcode-bigmodel\\${modelIds[2]}`,
      options: modelIds.map(id => ({ value: `zcode-bigmodel\\${id}`, name: `BigModel › ${id}` })),
    }]
    const rows = acpModelsFromSession({ configOptions }, fallback, { effortOptionId: 'thought' })
    expect(rows?.map(row => row.id)).toEqual(modelIds.map(id => `zcode-bigmodel\\${id}`))
    for (const row of rows ?? []) expect(row).toMatchObject({ contextWindow: 1_000_000, inputModalities: ['text', 'image'] })
    const selected = acpModelsForSelection(rows ?? [], { providers: [{ providerId: 'zcode-bigmodel', models: modelIds }] })
    expect(selected?.map(row => row.id)).toEqual(modelIds.map(id => `zcode-bigmodel\\${id}`))
    expect(selected?.map(row => row.contextWindow)).toEqual([1_000_000, 1_000_000, 1_000_000, 1_000_000])
    expect(selected?.map(row => row.default)).toEqual([true, false, false, false])
    expect(selected?.every(row => (row.efforts ?? []).length === 0)).toBe(true)
  })

  it('uses the selected model effort options when they differ per model', () => {
    const fallback = [{ id: 'account:plan\\GLM-5.3', default: true, efforts: ['low', 'high', 'max'], defaultEffort: 'max' }]
    const snapshot = (currentValue: string, levels: string[], current: string) => ({ configOptions: [
      { id: 'model', category: 'model', type: 'select', currentValue, options: [
        { value: 'account:plan\\GLM-5.3', name: 'GLM-5.3' }, { value: 'vendor\\glm-5.4', name: 'glm-5.4' },
      ] },
      { id: 'thought', category: 'thought_level', type: 'select', currentValue: current, options: levels.map(value => ({ value, name: value })) },
    ] })
    const selected = acpModelsFromSession(snapshot('vendor\\glm-5.4', ['disabled', 'enabled'], 'enabled'), fallback, { effortOptionId: 'thought' })
    expect(selected?.find(row => row.default)?.id).toBe('vendor\\glm-5.4')
    expect(selected?.[1]).toMatchObject({ id: 'vendor\\glm-5.4', default: true, efforts: ['disabled', 'enabled'], defaultEffort: 'enabled' })
    expect(selected?.[0]).toMatchObject({ id: 'account:plan\\GLM-5.3', default: false, efforts: ['low', 'high', 'max'], defaultEffort: 'max' })
    expect(selected?.[1]?.inputModalities).toEqual(['text'])
  })

  it('derives the Kimi configOptions catalog from provider-prefixed model keys with the thinking selector', () => {
    const fallback = [
      { id: 'moonshot-cn/kimi-k3.2-flash', name: 'kimi-k3.2-flash', default: true, efforts: ['low', 'high', 'max'], contextWindow: 1_048_576, inputModalities: ['text', 'image'] as ('text' | 'image')[] },
      { id: 'kimi/kimi-k3.2-flash', name: 'kimi-k3.2-flash', efforts: ['low', 'high', 'max'], contextWindow: 1_048_576, inputModalities: ['text', 'image'] as ('text' | 'image')[] },
    ]
    const configOptions = [
      { type: 'select', id: 'model', name: 'Model', category: 'model', currentValue: 'moonshot-cn/kimi-k3.2-flash', options: [
        { value: 'kimi/kimi-k3.2-flash', name: 'kimi-k3.2-flash' },
        { value: 'moonshot-cn/kimi-k3.2-flash', name: 'kimi-k3.2-flash' },
      ] },
      { type: 'select', id: 'thinking', name: 'Thinking', category: 'thought_level', currentValue: 'high', options: [
        { value: 'low', name: 'Thinking Low' }, { value: 'high', name: 'Thinking High' }, { value: 'max', name: 'Thinking Max' },
      ] },
    ]
    const rows = acpModelsFromSession({ configOptions }, fallback, { effortOptionId: 'thinking' })
    expect(rows?.map(row => row.id)).toEqual(['kimi/kimi-k3.2-flash', 'moonshot-cn/kimi-k3.2-flash'])
    expect(rows?.[0]).toMatchObject({ default: false, efforts: ['low', 'high', 'max'], contextWindow: 1_048_576, inputModalities: ['text', 'image'] })
    expect(rows?.[0]?.defaultEffort).toBeUndefined()
    expect(rows?.[1]).toMatchObject({ default: true, efforts: ['low', 'high', 'max'], defaultEffort: 'high', contextWindow: 1_048_576, inputModalities: ['text', 'image'] })
  })

  it('drops the transient boolean "on" from Kimi concrete effort options after switching models', () => {
    const fallback = [
      { id: 'moonshot-cn/kimi-k3.2-flash', default: true, efforts: ['low', 'high', 'max'], defaultEffort: 'max' },
    ]
    const snapshot = (options: string[], currentValue: string) => ({ configOptions: [
      { type: 'select', id: 'model', category: 'model', currentValue: 'moonshot-cn/kimi-k3.2-flash', options: [
        { value: 'moonshot-cn/kimi-k3.2-flash', name: 'kimi-k3.2-flash' },
      ] },
      { type: 'select', id: 'thinking', category: 'thought_level', currentValue, options: options.map(value => ({ value, name: value })) },
    ] })
    const rows = acpModelsFromSession(snapshot(['low', 'high', 'max', 'on'], 'on'), fallback, { effortOptionId: 'thinking' })
    expect(rows?.[0]).toMatchObject({ efforts: ['low', 'high', 'max'], defaultEffort: 'max' })
    expect(acpObservedReasoning(snapshot(['low', 'high', 'max', 'on'], 'on'), { effortOptionId: 'thinking' }))
      .toEqual({ id: 'moonshot-cn/kimi-k3.2-flash', efforts: ['low', 'high', 'max'] })

    const noFallbackDefault = acpModelsFromSession(snapshot(['low', 'high', 'max', 'on'], 'on'), [{ id: 'moonshot-cn/kimi-k3.2-flash', default: true, efforts: ['low', 'high', 'max'] }], { effortOptionId: 'thinking' })
    expect(noFallbackDefault?.[0]?.efforts).toEqual(['low', 'high', 'max'])
    expect(noFallbackDefault?.[0]?.defaultEffort).toBeUndefined()

    const toggle = acpModelsFromSession(snapshot(['off', 'on'], 'on'), fallback, { effortOptionId: 'thinking' })
    expect(toggle?.[0]).toMatchObject({ efforts: ['off', 'on'], defaultEffort: 'on' })
  })

  it('ignores configOptions snapshots without a usable model selector', () => {
    expect(acpModelsFromSession({ configOptions: [{ id: 'mode', type: 'select', options: [{ value: 'build' }] }] }, policy)).toBeUndefined()
    expect(acpModelsFromSession({ configOptions: [{ id: 'model', category: 'model', type: 'select', options: [{ value: '  ' }] }] }, policy)).toBeUndefined()
    expect(acpModelsFromSession({ configOptions: 'no' }, policy)).toBeUndefined()
    expect(acpModelsFromSession({}, policy)).toBeUndefined()
  })

  it('reads ordered model membership from enabled ZCode provider rules only', () => {
    const selection = acpCatalogSelectionFromProviderConfig({
      config: {
        providerConfigRules: {
          providerRules: [
            { providerId: 'zcode-bigmodel', enabled: true, config: {
              personalModelIds: ['glm-5.4', 'glm-5.3-flash', 'glm-5.3-flashx', 'glm-5.4', '  '],
              modelOrder: ['glm-5.3-flash', 'glm-5.3-flashx-legal', 'glm-5.4'],
            } },
            { providerId: 'disabled-vendor', enabled: false, config: { modelOrder: ['hidden'] } },
            { providerId: 'zcode-bigmodel', enabled: true, config: { modelOrder: ['duplicate-provider'] } },
            { providerId: 'personal-only', config: { personalModelIds: ['  ', 'model-a', 'model-b', 'model-a'] } },
            { enabled: true, config: { modelOrder: ['missing-provider'] } },
          ],
        },
      },
    })
    expect(selection).toEqual({ providers: [
      { providerId: 'zcode-bigmodel', models: ['glm-5.3-flash', 'glm-5.3-flashx-legal', 'glm-5.4', 'glm-5.3-flashx'] },
      { providerId: 'personal-only', models: ['model-a', 'model-b'] },
    ] })
    expect(acpCatalogSelectionFromProviderConfig({ config: { providerConfigRules: { providerRules: [{ providerId: 'empty', enabled: true, config: { modelOrder: [], personalModelIds: [] } }] } } })).toEqual({ providers: [{ providerId: 'empty', models: [] }] })
    expect(acpCatalogSelectionFromProviderConfig({ config: { providerConfigRules: { providerRules: [{ providerId: 'off', enabled: false, config: { modelOrder: ['x'] } }] } } })).toBeUndefined()
    expect(acpCatalogSelectionFromProviderConfig({ config: {} })).toBeUndefined()
    expect(acpCatalogSelectionFromProviderConfig(null)).toBeUndefined()
  })

  it('filters and reorders the live catalog to configured provider models with model ids as names', () => {
    const fallback = [
      { id: 'account:plan\\GLM-5.3', name: 'GLM-5.3', default: true, efforts: ['low', 'high', 'max'], defaultEffort: 'max', inputModalities: ['text', 'image'] as ('text' | 'image')[] },
    ]
    const configOptions = [
      { id: 'model', name: 'Model', category: 'model', type: 'select', currentValue: 'vendor\\glm-5.4', options: [
        { value: 'account:plan\\GLM-5.3', name: 'Coding Plan › GLM-5.3' },
        { value: 'vendor\\GLM-5.3', name: 'BigModel API Key › GLM-5.3' },
        { group: 'BigModel API Key', name: 'BigModel API Key', options: [
          { value: 'vendor\\glm-5.3-flash', name: 'BigModel API Key › glm-5.3-flash' },
          { value: 'vendor\\glm-5.3-flashx', name: 'BigModel API Key › glm-5.3-flashx' },
          { value: 'vendor\\glm-5.4', name: 'BigModel API Key › glm-5.4' },
        ] },
      ] },
      { id: 'thought', name: 'Thought', category: 'thought_level', type: 'select', currentValue: 'max', options: [{ value: 'low' }, { value: 'high' }, { value: 'max' }] },
    ]
    const rows = acpModelsFromSession({ configOptions }, fallback, { effortOptionId: 'thought' })
    expect(rows?.map(row => row.id)).toEqual(['account:plan\\GLM-5.3', 'vendor\\GLM-5.3', 'vendor\\glm-5.3-flash', 'vendor\\glm-5.3-flashx', 'vendor\\glm-5.4'])
    const selected = acpModelsForSelection(rows ?? [], { providers: [{ providerId: 'vendor', models: ['glm-5.3-flash', 'missing-model', 'glm-5.4'] }] })
    expect(selected?.map(row => row.id)).toEqual(['vendor\\glm-5.3-flash', 'vendor\\glm-5.4'])
    expect(selected?.map(row => row.name)).toEqual(['glm-5.3-flash', 'glm-5.4'])
    expect(selected?.[0]).toMatchObject({ id: 'vendor\\glm-5.3-flash', default: true, efforts: [], inputModalities: ['text', 'image'] })
    expect(selected?.[0]?.defaultEffort).toBeUndefined()
    expect(selected?.[1]).toMatchObject({ id: 'vendor\\glm-5.4', default: false, efforts: ['low', 'high', 'max'], defaultEffort: 'max', inputModalities: ['text', 'image'] })
    expect(acpModelsForSelection(rows ?? [], { providers: [{ providerId: 'other', models: ['glm-5.4'] }] })).toBeUndefined()
    expect(acpModelsForSelection(rows ?? [], { providers: [{ providerId: 'vendor', models: [] }] })).toBeUndefined()
  })

  it('extracts observed reasoning only for the selected model and merges learned vocabularies row by row', () => {
    const options = { effortOptionId: 'thought' }
    const snapshot = (current: string, levels: readonly string[], currentEffort?: string) => ({ configOptions: [
      { id: 'model', category: 'model', type: 'select', currentValue: current, options: [{ value: current, name: current }] },
      ...levels.length === 0 ? [] : [{ id: 'thought', category: 'thought_level', type: 'select', ...currentEffort === undefined ? {} : { currentValue: currentEffort }, options: levels.map(value => ({ value, name: value })) }],
    ] })
    expect(acpObservedReasoning(snapshot('vendor\\glm-5.3-flash', ['low', 'high', 'max'], 'max'), options)).toEqual({ id: 'vendor\\glm-5.3-flash', efforts: ['low', 'high', 'max'], defaultEffort: 'max' })
    expect(acpObservedReasoning(snapshot('vendor\\glm-5.4', ['disabled', 'enabled'], 'enabled'), options)).toEqual({ id: 'vendor\\glm-5.4', efforts: ['disabled', 'enabled'], defaultEffort: 'enabled' })
    expect(acpObservedReasoning(snapshot('vendor\\no-thought', []), options)).toEqual({ id: 'vendor\\no-thought', efforts: [] })
    expect(acpObservedReasoning(snapshot('vendor\\bad-default', ['low', 'high'], 'max'), options)).toEqual({ id: 'vendor\\bad-default', efforts: ['low', 'high'] })
    expect(acpObservedReasoning({ availableModels: [] }, options)).toBeUndefined()
    expect(acpObservedReasoning({ configOptions: [{ id: 'thought', category: 'thought_level', type: 'select', options: [{ value: 'max' }] }] }, options)).toBeUndefined()
    const learned = new Map([
      ['vendor\\glm-5.3-flash', { id: 'vendor\\glm-5.3-flash', efforts: ['low', 'high', 'max'], defaultEffort: 'max' }],
      ['vendor\\glm-5.4', { id: 'vendor\\glm-5.4', efforts: ['disabled', 'enabled'], defaultEffort: 'enabled' }],
      ['vendor\\no-default', { id: 'vendor\\no-default', efforts: ['off'] }],
      ['vendor\\no-thought', { id: 'vendor\\no-thought', efforts: [] }],
    ])
    const rows = [
      { id: 'vendor\\glm-5.3-flash', name: 'glm-5.3-flash', default: true, efforts: ['low'], defaultEffort: 'low', inputModalities: ['text'] as ('text' | 'image')[] },
      { id: 'vendor\\glm-5.4', name: 'glm-5.4', default: false, efforts: [], inputModalities: ['text'] as ('text' | 'image')[] },
      { id: 'vendor\\no-default', name: 'no-default', default: false, efforts: ['low', 'high'], defaultEffort: 'low', inputModalities: ['text'] as ('text' | 'image')[] },
      { id: 'vendor\\no-thought', name: 'no-thought', default: false, efforts: ['low', 'high'], defaultEffort: 'high', inputModalities: ['text'] as ('text' | 'image')[] },
      { id: 'vendor\\unknown', name: 'unknown', default: false, efforts: ['low'], defaultEffort: 'low', inputModalities: ['text'] as ('text' | 'image')[] },
    ]
    const merged = acpModelsWithObservedReasoning(rows, learned)
    expect(merged[0]).toMatchObject({ id: 'vendor\\glm-5.3-flash', default: true, efforts: ['low', 'high', 'max'], defaultEffort: 'max' })
    expect(merged[1]).toMatchObject({ id: 'vendor\\glm-5.4', default: false, efforts: ['disabled', 'enabled'], defaultEffort: 'enabled' })
    expect(merged[2]).toMatchObject({ id: 'vendor\\no-default', efforts: ['off'] })
    expect('defaultEffort' in merged[2]!).toBe(false)
    expect(merged[3]).toMatchObject({ id: 'vendor\\no-thought', name: 'no-thought', default: false, efforts: [] })
    expect('defaultEffort' in merged[3]!).toBe(false)
    expect(merged[4]).toBe(rows[4])
    expect(rows[0]?.efforts).toEqual(['low'])
  })
})
