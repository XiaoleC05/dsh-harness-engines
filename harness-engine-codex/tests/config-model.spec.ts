import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { codexCatalogModel, codexModelFromConfig, readCodexCatalogModel, readCodexConfigFile } from '../src/config-model.ts'

const directories: string[] = []

afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true })
})

const sample = `
model = "gpt-6.1-sol"
model_reasoning_effort = "high"
model_context_window = 1000000
experimental_bearer_token = "super-secret"

[model_providers.custom]
name = "Other"
experimental_bearer_token = "other-secret"
model = "hidden-model"
`

describe('codexModelFromConfig', () => {
  it('reads the top-level model and ignores table fields', () => {
    const model = codexModelFromConfig(sample)
    expect(model).toEqual({ id: 'gpt-6.1-sol', contextWindow: 1_000_000, effort: 'high' })
    expect(JSON.stringify(model)).not.toContain('secret')
    expect(JSON.stringify(model)).not.toContain('hidden-model')
  })

  it('returns undefined when the top-level model is absent', () => {
    expect(codexModelFromConfig('[model_providers]\nmodel = "inside"\n')).toBeUndefined()
    expect(codexModelFromConfig('model = ""\n')).toBeUndefined()
    expect(codexModelFromConfig('')).toBeUndefined()
  })

  it('reads a literal catalog path and the efforts that model advertises', () => {
    const text = "model = \"gpt-6.1-sol\"\nmodel_catalog_json = 'D:\\01_DevTools\\codex-data\\cc-switch-model-catalog.json'\n"
    expect(codexModelFromConfig(text)?.catalogFile).toBe('D:\\01_DevTools\\codex-data\\cc-switch-model-catalog.json')
    const catalog = {
      models: [
        { id: 'other', supported_reasoning_levels: [{ effort: 'low' }] },
        {
          slug: 'gpt-6.1-sol',
          default_reasoning_level: 'ultra',
          context_window: 872000,
          max_context_window: 1000000,
          supported_reasoning_levels: [
            { effort: 'medium' },
            { effort: 'high' },
            { effort: ' ' },
            'skip',
            { effort: 'high' },
            { effort: 'ultra' },
          ],
        },
      ],
    }
    expect(codexCatalogModel(catalog, 'gpt-6.1-sol')).toEqual({
      efforts: ['medium', 'high', 'ultra'],
      defaultEffort: 'ultra',
      contextWindow: 1_000_000,
    })
    expect(codexCatalogModel({
      models: [{ slug: 'gpt-6.1-sol', default_reasoning_level: 'low', context_window: '872000', supported_reasoning_levels: [{ effort: 'high' }] }],
    }, 'gpt-6.1-sol')).toEqual({ efforts: ['high'], contextWindow: 872_000 })
    expect(codexCatalogModel(catalog, 'missing')).toBeUndefined()
    expect(codexCatalogModel({ models: [{ slug: 'gpt-6.1-sol' }] }, 'gpt-6.1-sol')).toBeUndefined()
    expect(codexCatalogModel(null, 'gpt-6.1-sol')).toBeUndefined()
    expect(codexCatalogModel({ models: 'nope' }, 'gpt-6.1-sol')).toBeUndefined()
  })

  it('omits an invalid context window', () => {
    expect(codexModelFromConfig('model = "m"\nmodel_context_window = 1_000_000\n')?.contextWindow).toBe(1_000_000)
    expect(codexModelFromConfig('model = switch-model\nmodel_context_window = 0\n')).toEqual({ id: 'switch-model' })
  })
})

describe('readCodexConfigFile', () => {
  it('reads a fixture file and falls back when the file is missing', () => {
    const directory = mkdtempSync(join(tmpdir(), 'dsh-codex-config-'))
    directories.push(directory)
    const file = join(directory, 'config.toml')
    writeFileSync(file, sample)
    expect(readCodexConfigFile(file)).toEqual({ id: 'gpt-6.1-sol', contextWindow: 1_000_000, effort: 'high' })
    const catalog = join(directory, 'catalog.json')
    writeFileSync(catalog, JSON.stringify({
      models: [{ slug: 'gpt-6.1-sol', supported_reasoning_levels: [{ effort: 'high' }, { effort: 'max' }] }],
    }))
    writeFileSync(file, `model = "gpt-6.1-sol"\nmodel_catalog_json = 'catalog.json'\n`)
    expect(readCodexConfigFile(file)?.catalogFile).toBe(catalog)
    expect(readCodexCatalogModel(catalog, 'gpt-6.1-sol')?.efforts).toEqual(['high', 'max'])
    expect(readCodexCatalogModel(join(directory, 'missing.json'), 'gpt-6.1-sol')).toBeUndefined()
    expect(readCodexConfigFile(join(directory, 'missing.toml'))).toBeUndefined()
  })
})
