import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { expect, it, vi } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import { configuredEngine, modelRows, mountEngineSettings, validPreferences } from '../src/engine-settings.ts'
import { HarnessEngineError } from '../src/error.ts'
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

it('forwards explicit lock operations and keeps model-lock guard messages in the RPC failure', async () => {
  type Handler = (method: string, payload: unknown, signal: AbortSignal, peer: unknown) => Promise<unknown>
  let handler: Handler | undefined
  const ctx = {
    fiber: { entry: { options: { id: 'harness' } } },
    inject: (names: string[], callback: (scope: unknown) => void) => {
      if (names.includes('connection')) callback({
        connection: { rpc: { handle: (_channel: string, fn: Handler) => { handler = fn } } },
      })
    },
  } as unknown as Context
  const operate = vi.fn(async (): Promise<unknown> => {
    throw new HarnessEngineError('当前会话已锁定为 DeepSeek Harness · alpha/a。', 'HARNESS_MODEL_LOCKED')
  })
  const source = {
    processStatus: () => null,
    roster: () => ({ engines: [] }),
    read: () => ({ engines: [] }),
    validate: async () => true,
    validateSessionDefaults: async () => true,
    preferences: () => [],
    sessionDefaults: () => undefined,
    custom: () => [],
    canAdd: () => false,
    operate,
  }
  mountEngineSettings(ctx, source as never)
  const signal = new AbortController().signal
  const peer = { principal: { kind: 'owner' } }
  const request = { sessionId: 's', selection: { provider: 'alpha', model: 'a' } }
  const refused = await handler!('lock', request, signal, peer)
  expect(operate).toHaveBeenCalledWith('lock', request, signal)
  expect(refused).toEqual({
    ok: false,
    error: {
      code: 'HARNESS_MODEL_LOCKED',
      message: '当前会话已锁定为 DeepSeek Harness · alpha/a。',
      details: {},
    },
  })
  operate.mockResolvedValueOnce({ selection: { provider: 'alpha', model: 'a' } })
  const locked = await handler!('lock', { sessionId: 's' }, signal, peer)
  expect(locked).toEqual({ ok: true, value: { selection: { provider: 'alpha', model: 'a' } } })
})

interface SwitchFixture {
  appType: string
  id: string
  name: string
  current?: number
  secret?: string
  meta?: string
}

function createSwitchDb(directory: string, rows: readonly SwitchFixture[]): void {
  const db = new DatabaseSync(join(directory, 'cc-switch.db'))
  try {
    db.exec('CREATE TABLE providers(app_type TEXT, id TEXT, name TEXT, is_current INTEGER, settings_config TEXT, meta TEXT)')
    const insert = db.prepare('INSERT INTO providers (app_type,id,name,is_current,settings_config,meta) VALUES (?,?,?,?,?,?)')
    for (const row of rows) {
      insert.run(row.appType, row.id, row.name, row.current ?? 0,
        row.secret ?? 'private-settings', row.meta ?? '{"secret":"private-meta"}')
    }
  } finally { db.close() }
}

it('returns stable ids and app types for all four applications and prefers a valid settings selection', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'harness-switch-'))
  try {
    expect(await readSwitch(directory)).toEqual([])
    createSwitchDb(directory, [
      { appType: 'codex', id: 'codex-a', name: 'Alpha', current: 1 },
      { appType: 'codex', id: 'codex-b', name: 'Beta' },
      { appType: 'claude', id: 'claude-a', name: 'Claude A' },
      { appType: 'claude', id: 'claude-b', name: 'Claude B' },
      { appType: 'agy', id: 'agy-a', name: 'AICodeWith', current: 1 },
      { appType: 'agy', id: 'agy-b', name: 'Official', current: 1 },
      { appType: 'grokbuild', id: 'grok-a', name: 'Grok' },
      { appType: 'gemini', id: 'ignored', name: 'Ignored', current: 1 },
    ])
    writeFileSync(join(directory, 'settings.json'), JSON.stringify({
      currentProviderCodex: 'codex-b', currentProviderClaude: 'claude-b',
      currentProviderAgy: 'agy-b', currentProviderGrokbuild: 'grok-a',
    }))
    const rows = await readSwitch(directory)
    expect(rows).toEqual([
      { id: 'codex-a', appType: 'codex', engine: 'codex', name: 'Alpha', current: false },
      { id: 'codex-b', appType: 'codex', engine: 'codex', name: 'Beta', current: true },
      { id: 'claude-a', appType: 'claude', engine: 'claude-code', name: 'Claude A', current: false },
      { id: 'claude-b', appType: 'claude', engine: 'claude-code', name: 'Claude B', current: true },
      { id: 'agy-a', appType: 'agy', engine: 'antigravity', name: 'AICodeWith', current: false },
      { id: 'agy-b', appType: 'agy', engine: 'antigravity', name: 'Official', current: true },
      { id: 'grok-a', appType: 'grokbuild', engine: 'grok-build', name: 'Grok', current: true },
    ])
    const serialized = JSON.stringify(rows)
    expect(serialized).not.toContain('private-settings')
    expect(serialized).not.toContain('private-meta')
    expect(serialized).not.toContain('settings_config')
  } finally { rmSync(directory, { recursive: true, force: true }) }
})

it('falls back to a unique is_current row only without a usable settings pointer and marks ambiguity as no current', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'harness-switch-'))
  try {
    createSwitchDb(directory, [
      { appType: 'codex', id: 'codex-a', name: 'Alpha', current: 1 },
      { appType: 'codex', id: 'codex-b', name: 'Beta' },
      { appType: 'claude', id: 'claude-a', name: 'Claude A' },
      { appType: 'claude', id: 'claude-b', name: 'Claude B' },
      { appType: 'agy', id: 'agy-a', name: 'AICodeWith', current: 1 },
      { appType: 'agy', id: 'agy-b', name: 'Official' },
      { appType: 'grokbuild', id: 'grok-a', name: 'Grok One', current: 1 },
      { appType: 'grokbuild', id: 'grok-b', name: 'Grok Two', current: 1 },
    ])
    writeFileSync(join(directory, 'settings.json'), JSON.stringify({ currentProviderClaude: '', currentProviderAgy: 'missing-id' }))
    const state = (await readSwitch(directory)).map(row => `${row.appType}/${row.id}:${row.current}`)
    expect(state).toEqual([
      'codex/codex-a:true', 'codex/codex-b:false',
      'claude/claude-a:false', 'claude/claude-b:false',
      'agy/agy-a:false', 'agy/agy-b:false',
      'grokbuild/grok-a:false', 'grokbuild/grok-b:false',
    ])
    writeFileSync(join(directory, 'settings.json'), '{')
    const malformed = (await readSwitch(directory)).filter(row => row.current).map(row => `${row.appType}/${row.id}`)
    expect(malformed).toEqual(['codex/codex-a', 'agy/agy-a'])
  } finally { rmSync(directory, { recursive: true, force: true }) }
})

it('keeps same-named providers distinct by id and never returns provider payloads', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'harness-switch-'))
  try {
    createSwitchDb(directory, [
      { appType: 'agy', id: 'same-a', name: 'Same name', secret: 'secret-a', meta: '{"secret":"meta-a"}' },
      { appType: 'agy', id: 'same-b', name: 'Same name', secret: 'secret-b', meta: '{"secret":"meta-b"}' },
    ])
    writeFileSync(join(directory, 'settings.json'), JSON.stringify({ currentProviderAgy: 'same-b' }))
    const rows = await readSwitch(directory)
    expect(rows.map(row => [row.id, row.name, row.current])).toEqual([
      ['same-a', 'Same name', false], ['same-b', 'Same name', true],
    ])
    expect(JSON.stringify(rows)).not.toMatch(/secret-a|secret-b|meta-a|meta-b/)
  } finally { rmSync(directory, { recursive: true, force: true }) }
})

it('maps OpenCode, Oh My Pi, Kimi, and MiniMax Code applications while honoring only supported settings fields', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'harness-switch-'))
  try {
    createSwitchDb(directory, [
      { appType: 'opencode', id: 'oc-a', name: 'OpenCode A', current: 1 },
      { appType: 'opencode', id: 'oc-b', name: 'OpenCode B' },
      { appType: 'omp', id: 'omp-a', name: 'OMP A', current: 1 },
      { appType: 'omp', id: 'omp-b', name: 'OMP B' },
      { appType: 'kimi', id: 'kimi-a', name: 'Kimi A', current: 1 },
      { appType: 'kimi', id: 'kimi-b', name: 'Kimi B' },
      { appType: 'mcode', id: 'mc-a', name: 'MiniMax A' },
      { appType: 'mcode', id: 'mc-b', name: 'MiniMax B', current: 1 },
    ])
    writeFileSync(join(directory, 'settings.json'), JSON.stringify({
      currentProviderOpencode: 'oc-b',
      // CC Switch 4.0.56 has no currentProvider fields for OMP, Kimi, or mcode; decoys must be ignored.
      currentProviderOmp: 'omp-b', currentProviderKimi: 'kimi-b', currentProviderMcode: 'mc-a',
    }))
    const rows = await readSwitch(directory)
    expect(rows).toEqual([
      { id: 'oc-a', appType: 'opencode', engine: 'opencode', name: 'OpenCode A', current: false },
      { id: 'oc-b', appType: 'opencode', engine: 'opencode', name: 'OpenCode B', current: true },
      { id: 'omp-a', appType: 'omp', engine: 'omp', name: 'OMP A', current: true },
      { id: 'omp-b', appType: 'omp', engine: 'omp', name: 'OMP B', current: false },
      { id: 'kimi-a', appType: 'kimi', engine: 'kimi', name: 'Kimi A', current: true },
      { id: 'kimi-b', appType: 'kimi', engine: 'kimi', name: 'Kimi B', current: false },
      { id: 'mc-a', appType: 'mcode', engine: 'mcode', name: 'MiniMax A', current: false },
      { id: 'mc-b', appType: 'mcode', engine: 'mcode', name: 'MiniMax B', current: true },
    ])
    expect(JSON.stringify(rows)).not.toContain('private-settings')
    for (const engine of ['opencode', 'omp', 'kimi', 'mcode']) {
      await expect(switchEnvironment(engine, 'oc-b', directory)).rejects.toThrow('unsupported-provider')
    }
  } finally { rmSync(directory, { recursive: true, force: true }) }
})

it('leaves new applications non-current for ambiguous is_current rows or a stale OpenCode settings pointer', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'harness-switch-'))
  try {
    createSwitchDb(directory, [
      { appType: 'opencode', id: 'oc-a', name: 'OpenCode A', current: 1 },
      { appType: 'omp', id: 'omp-a', name: 'OMP A', current: 1 },
      { appType: 'omp', id: 'omp-b', name: 'OMP B', current: 1 },
      { appType: 'kimi', id: 'kimi-a', name: 'Kimi A', current: 1 },
      { appType: 'kimi', id: 'kimi-b', name: 'Kimi B', current: 1 },
      { appType: 'mcode', id: 'mc-a', name: 'MiniMax A', current: 1 },
      { appType: 'mcode', id: 'mc-b', name: 'MiniMax B', current: 1 },
    ])
    writeFileSync(join(directory, 'settings.json'), JSON.stringify({ currentProviderOpencode: 'missing-id' }))
    const rows = await readSwitch(directory)
    expect(rows).toHaveLength(7)
    expect(rows.every(row => !row.current)).toBe(true)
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
