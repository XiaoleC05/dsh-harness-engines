import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  CLAUDE_SETTINGS_CONTEXT_FALLBACK,
  claudeEffortFromSettings,
  claudeModelsFromSettings,
  readClaudeSettingsEffort,
  readClaudeSettingsFile,
} from '../src/settings-models.ts'

const directories: string[] = []

afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true })
})

const minimax = {
  env: {
    ANTHROPIC_AUTH_TOKEN: 'secret-token',
    ANTHROPIC_BASE_URL: 'https://api.minimax.cn/anthropic',
    ANTHROPIC_MODEL: 'MiniMax-M4[1m]',
    ANTHROPIC_DEFAULT_OPUS_MODEL: 'MiniMax-M4[1m]',
    ANTHROPIC_DEFAULT_SONNET_MODEL: 'MiniMax-M4[1m]',
    ANTHROPIC_DEFAULT_HAIKU_MODEL: 'MiniMax-M4[1m]',
    ANTHROPIC_DEFAULT_SONNET_MODEL_NAME: 'MiniMax-M4',
    ANTHROPIC_DEFAULT_HAIKU_MODEL_NAME: 'MiniMax-M4',
    CLAUDE_CODE_AUTO_COMPACT_WINDOW: '1000000',
  },
}

describe('claudeModelsFromSettings', () => {
  it('collapses the MiniMax provider slots to one named model', () => {
    const models = claudeModelsFromSettings(minimax)
    expect(models).toEqual([{
      id: 'MiniMax-M4[1m]',
      name: 'MiniMax-M4',
      default: true,
      contextWindow: 1_000_000,
    }])
    expect(JSON.stringify(models)).not.toContain('secret-token')
  })

  it('keeps distinct ids and marks ANTHROPIC_MODEL as the default', () => {
    expect(claudeModelsFromSettings({
      env: {
        ANTHROPIC_MODEL: 'sonnet-id',
        ANTHROPIC_MODEL_NAME: 'Sonnet',
        ANTHROPIC_DEFAULT_OPUS_MODEL: 'opus-id',
        ANTHROPIC_DEFAULT_OPUS_MODEL_NAME: 'Opus',
        ANTHROPIC_DEFAULT_FABLE_MODEL: 'fable-id',
        CLAUDE_CODE_AUTO_COMPACT_WINDOW: 200_000,
      },
    })).toEqual([
      { id: 'sonnet-id', name: 'Sonnet', default: true, contextWindow: 200_000 },
      { id: 'opus-id', name: 'Opus', default: false, contextWindow: 200_000 },
      { id: 'fable-id', name: 'fable-id', default: false, contextWindow: 200_000 },
    ])
  })

  it('uses the documented context fallback when the compact window is absent or invalid', () => {
    expect(claudeModelsFromSettings({ env: { ANTHROPIC_MODEL: 'only' } })?.[0]?.contextWindow)
      .toBe(CLAUDE_SETTINGS_CONTEXT_FALLBACK)
    expect(claudeModelsFromSettings({
      env: { ANTHROPIC_MODEL: 'only', CLAUDE_CODE_AUTO_COMPACT_WINDOW: '0' },
    })?.[0]?.contextWindow).toBe(CLAUDE_SETTINGS_CONTEXT_FALLBACK)
  })

  it('honors a top-level effort and a per-model effort', () => {
    expect(claudeEffortFromSettings({
      effortLevel: 'xhigh',
      modelSettings: {
        'MiniMax-M4[1m]': { effortLevel: 'high' },
        skipped: null,
        blank: { effortLevel: '  ' },
      },
    })).toEqual({ effortLevel: 'xhigh', byModel: { 'MiniMax-M4[1m]': 'high' } })
    expect(claudeEffortFromSettings(null)).toEqual({ byModel: {} })
    expect(claudeEffortFromSettings({ modelSettings: 'nope' })).toEqual({ byModel: {} })
  })

  it('returns undefined when the document has no model env', () => {
    expect(claudeModelsFromSettings({ env: { ANTHROPIC_BASE_URL: 'https://api.minimax.cn/anthropic' } })).toBeUndefined()
    expect(claudeModelsFromSettings({})).toBeUndefined()
    expect(claudeModelsFromSettings(null)).toBeUndefined()
    expect(claudeModelsFromSettings({ env: { ANTHROPIC_MODEL: '   ' } })).toBeUndefined()
  })
})

describe('readClaudeSettingsFile', () => {
  it('reads a fixture file and falls back when the file is missing or invalid', () => {
    const directory = mkdtempSync(join(tmpdir(), 'dsh-claude-settings-'))
    directories.push(directory)
    const file = join(directory, 'settings.json')
    writeFileSync(file, JSON.stringify(minimax))
    expect(readClaudeSettingsFile(file)?.[0]).toMatchObject({ id: 'MiniMax-M4[1m]', name: 'MiniMax-M4' })
    writeFileSync(file, JSON.stringify({ ...minimax, effortLevel: 'xhigh' }))
    expect(readClaudeSettingsEffort(file)).toEqual({ effortLevel: 'xhigh', byModel: {} })
    writeFileSync(file, '{')
    expect(readClaudeSettingsEffort(file)).toEqual({ byModel: {} })
    writeFileSync(file, JSON.stringify(minimax))
    expect(readClaudeSettingsFile(join(directory, 'missing.json'))).toBeUndefined()
    writeFileSync(file, '{')
    expect(readClaudeSettingsFile(file)).toBeUndefined()
  })
})
