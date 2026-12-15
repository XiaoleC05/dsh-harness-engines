import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { expect, it, vi } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import { configuredEngine, modelRows, mountEngineSettings, validPreferences } from '../src/engine-settings.ts'
import type { HarnessEngine } from '../src/types.ts'
import type { EnginePreferences } from '../src/preferences.ts'
import { readSwitch, switchEnvironment } from '../src/switch.ts'

it('keeps the live catalog and secret environment separate from profile edits', () => {
  const source = {
    id: 'codex', displayName: 'Codex', defaultModel: { provider: 'local', model: 'source' },
    routes: {
      local: {
        displayName: 'Local', env: { PRIVATE: 'not-for-the-browser' }, credentialEnv: {},
        models: [{ id: 'source', name: 'From file' }],
      },
    },
    idleTimeoutMs: 30000, preset: 'test', permission: { presets: {}, fallback: 'reject' },
    open: async () => { throw new Error('Must not start an engine') },
  } satisfies HarnessEngine
  const row = { provider: 'local', id: 'custom', name: 'Custom', contextWindow: 32768 }
  let preferences: EnginePreferences | undefined = {
    id: 'codex', preferred: { provider: 'local', model: 'custom' }, models: [row], idleTimeoutMs: 60000,
  }
  expect(validPreferences(preferences, source)).toBe(true)
  expect(validPreferences({ ...preferences, models: [row, row] }, source)).toBe(false)
  expect(validPreferences({ ...preferences, models: [{ ...row, defaultEffort: 'invalid' }] }, source)).toBe(false)
  expect(validPreferences({ ...preferences, models: [{ ...row, provider: 'other' }] }, source)).toBe(false)
  const engine = configuredEngine(source, () => preferences)
  expect(JSON.stringify(modelRows(engine))).not.toContain('not-for-the-browser')
  expect(engine.defaultModel.model).toBe('custom')
  expect(engine.idleTimeoutMs).toBe(60000)
  source.routes.local.models.push({ id: 'new', name: 'New discovery' })
  expect(modelRows(engine).map(m => m.id)).toEqual(['source', 'new', 'custom'])
  preferences = undefined
  expect(engine.defaultModel.model).toBe('source')
  expect(engine.idleTimeoutMs).toBe(30000)
  expect(modelRows(engine).map(m => m.id)).toEqual(['source', 'new'])
})

it('waits for both connection and webServer before mounting the settings RPC', () => {
  const requested: string[][] = []
  const handle = vi.fn(async () => {})
  const ctx = {
    fiber: { entry: { options: { id: 'harness' } } },
    inject: (names: string[], callback: (scope: unknown) => void) => {
      requested.push([...names])
      if (names.includes('connection')) callback({ connection: { rpc: { handle } } })
    },
  } as unknown as Context
  mountEngineSettings(ctx, {} as never)
  const registration = requested.find(names => names.includes('connection'))
  expect(registration).toEqual(['connection', 'webServer'])
  expect(handle).toHaveBeenCalledOnce()
  expect(handle.mock.calls[0]?.[0]).toBe('/harness-settings')
})

it('reads only CC Switch names and local selection, with safe fallbacks for unavailable data', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'harness-switch-'))
  try {
    expect(await readSwitch(directory)).toEqual([])
    const db = new DatabaseSync(join(directory, 'cc-switch.db'))
    try {
      db.exec(`CREATE TABLE providers(app_type, id, name, is_current, settings_config);
        INSERT INTO providers VALUES ('codex','a','Alpha',1,'private'),('codex','b','Beta',0,'secret'),
        ('other','c','Unsupported',1,'other');`)
    } finally { db.close() }
    writeFileSync(join(directory, 'settings.json'), JSON.stringify({ currentProviderCodex: 'b' }))
    expect(await readSwitch(directory)).toEqual([
      { engine: 'codex', name: 'Alpha', current: false },
      { engine: 'codex', name: 'Beta', current: true },
    ])
    writeFileSync(join(directory, 'settings.json'), '{')
    expect((await readSwitch(directory)).filter(row => row.current).map(row => row.name)).toEqual(['Alpha'])
  } finally { rmSync(directory, { recursive: true, force: true }) }
})

it('selects only unambiguous, secure provider profiles and keeps credentials off the UI', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'harness-switch-env-'))
  try {
    const db = new DatabaseSync(join(directory, 'cc-switch.db'))
    try {
      db.exec('CREATE TABLE providers(app_type, id, name, is_current, settings_config)')
      const insert = db.prepare('INSERT INTO providers VALUES (?, ?, ?, 0, ?)')
      const config = (base: string) => JSON.stringify({ auth: { OPENAI_API_KEY: 'local-test' },
        config: 'model_provider = "active"\n[model_providers.other]\nbase_url="https://wrong.test"\n[model_providers.active]\nbase_url="' + base + '"' })
      insert.run('codex', 'a', 'Alpha', config('https://example.test/api'))
      insert.run('codex', 'b', 'Beta', config('http://example.test'))
      insert.run('claude', 'c', 'Claude', JSON.stringify({ env: { ANTHROPIC_API_KEY: 'local-test', DEBUG: '1' } }))
      for (const id of ['1', '2']) insert.run('codex', id, 'Duplicate', config('https://example.test'))
    } finally { db.close() }
    expect(JSON.stringify(await readSwitch(directory))).not.toContain('local-test')
    await expect(switchEnvironment('codex', 'Alpha', directory)).resolves.toEqual({
      OPENAI_API_KEY: 'local-test', DSH_CODEX_BASE_URL: 'https://example.test/api',
    })
    await expect(switchEnvironment('claude-code', 'Claude', directory)).resolves.toEqual({
      ANTHROPIC_API_KEY: 'local-test', ANTHROPIC_BASE_URL: 'https://api.anthropic.com', ANTHROPIC_AUTH_TOKEN: '',
    })
    for (const name of ['Beta', 'Duplicate', 'Unknown']) {
      await expect(switchEnvironment('codex', name, directory)).rejects.toThrow('unsupported-provider')
    }
  } finally { rmSync(directory, { recursive: true, force: true }) }
})
