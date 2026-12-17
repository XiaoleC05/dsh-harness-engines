import { expect, it } from 'vitest'
import {
  assessCheck, callOutcome, countAvailableModels, formatClock, formatCost, formatCount,
  formatDuration, shortId, summarizeHealth, summarizeMetrics,
} from '../src/client/console-state.ts'
import type { CheckRow, EngineView, TurnMetrics } from '../src/preferences.ts'
import type { ModelCatalogSnapshot } from '../src/client/route.ts'

const okRow: CheckRow = {
  name: 'Pi', installed: '已安装', auth: '已登录', network: '地址可达（HTTP 200）', models: '已配置 3 个模型',
}

function metric(status: string, extra: Partial<TurnMetrics> = {}): TurnMetrics {
  return { engine: 'pi', provider: 'pi', model: 'small', sessionId: 's', started: 1, durationMs: 100, status, ...extra }
}

function engine(id: string, models: EngineView['models'] = [], prefs: EngineView['preferences']['models'] = []): EngineView {
  return { id, name: id, provider: id === 'deepseek-harness' ? 'deepseek-account' : id, model: 'small', models, preferences: { id, models: prefs } }
}

it('classifies all-healthy diagnostics as ok', () => {
  expect(assessCheck(okRow).tone).toBe('ok')
  expect(assessCheck(okRow).fields.map(field => field.tone)).toEqual(['ok', 'ok', 'ok', 'ok'])
  expect(summarizeHealth([okRow])).toEqual({ total: 1, healthy: 1, warning: 0, critical: 0, unknown: 0, state: 'ok' })
})

it('keeps unverified credentials as attention instead of healthy', () => {
  const row: CheckRow = { ...okRow, name: 'Claude Code', auth: '已配置凭据，未验证密钥' }
  expect(assessCheck(row).tone).toBe('warn')
  expect(assessCheck(row).fields.find(field => field.key === 'auth')?.tone).toBe('warn')
  expect(summarizeHealth([okRow, row])).toEqual({ total: 2, healthy: 1, warning: 1, critical: 0, unknown: 0, state: 'warning' })
})

it('gives field errors priority and reports critical before warnings', () => {
  const row: CheckRow = { ...okRow, name: 'Codex', network: '连接失败，请检查地址', models: '模型不在目录中' }
  expect(assessCheck(row).tone).toBe('critical')
  expect(assessCheck(row).fields.filter(field => field.tone === 'error').map(field => field.key)).toEqual(['network', 'models'])
  expect(summarizeHealth([okRow, { ...okRow, auth: '无法确认登录状态' }, row])).toEqual({
    total: 3, healthy: 1, warning: 1, critical: 1, unknown: 0, state: 'critical',
  })
  expect(summarizeHealth(undefined).state).toBe('pending')
  expect(summarizeHealth([]).total).toBe(0)
})

it('counts native catalog models and external overrides without duplicates', () => {
  const catalog = {
    groups: [
      { id: 'deepseek-account', models: [{ id: 'chat', name: 'Chat' }, { id: 'reasoner', name: 'Reasoner' }] },
      { id: 'claude-code', models: [{ id: 'sonnet', name: 'Sonnet' }] },
    ],
  } as ModelCatalogSnapshot
  const native = engine('deepseek-harness', [], [{ provider: 'deepseek-account', id: 'custom', name: 'Custom' }])
  const claude = engine('claude-code', [{ provider: 'claude-code', id: 'sonnet', name: 'Sonnet' }], [
    { provider: 'claude-code', id: 'sonnet', name: 'Sonnet override' },
    { provider: 'claude-code', id: 'haiku', name: 'Haiku' },
  ])
  expect(countAvailableModels([native, claude], catalog)).toBe(5)
  expect(countAvailableModels(undefined, catalog)).toBe(3)
  expect(countAvailableModels([claude], null)).toBe(2)
  expect(countAvailableModels(undefined, null)).toBeUndefined()
})

it('summarizes success rate, cancelled turns and only reported usage', () => {
  const rows = [
    metric('completed', { costUsd: 0.001, input: 120, output: 30 }),
    metric('failed', { costUsd: 0.002, input: 50 }),
    metric('max-tokens', { output: 80 }),
    metric('cancelled'),
    metric('error'),
  ]
  const summary = summarizeMetrics(rows)
  expect(summary.total).toBe(5)
  expect(summary.completed).toBe(1)
  expect(summary.issues).toBe(3)
  expect(summary.cancelled).toBe(1)
  expect(summary.successRate).toBe(20)
  expect(summary.hasCost).toBe(true)
  expect(summary.costUsd).toBeCloseTo(0.003)
  expect(summary.hasTokens).toBe(true)
  expect(summary.input).toBe(170)
  expect(summary.output).toBe(110)
  expect(summarizeMetrics([]).successRate).toBeUndefined()
  expect(summarizeMetrics([]).hasCost).toBe(false)
})

it('maps statuses and formats missing measurements honestly', () => {
  expect(callOutcome('completed')).toBe('completed')
  expect(callOutcome('max-tokens')).toBe('issue')
  expect(callOutcome('aborted')).toBe('cancelled')
  expect(callOutcome('queued')).toBe('other')
  expect(formatDuration(undefined)).toBe('—')
  expect(formatDuration(250)).toBe('250 ms')
  expect(formatDuration(2300)).toBe('2.30 s')
  expect(formatDuration(12500)).toBe('12.5 s')
  expect(formatDuration(125000)).toBe('125 s')
  expect(formatCount(undefined)).toBe('—')
  expect(formatCount(1200)).toBe('1,200')
  expect(formatCost(undefined)).toBe('—')
  expect(formatCost(0)).toBe('$0.00000')
  expect(formatCost(0.000001)).toBe('< $0.00001')
  expect(formatCost(0.0123)).toBe('$0.01230')
  expect(formatCost(1.2)).toBe('$1.20')
  expect(formatClock(undefined)).toBe('—')
  expect(formatClock(Number.NaN)).toBe('—')
  const clock = formatClock(Date.UTC(2026, 0, 1, 10, 20, 30))
  expect(clock).toMatch(/^\d{2}:\d{2}:\d{2}$/u)
  expect(shortId('')).toBe('—')
  expect(shortId('short-id')).toBe('short-id')
  expect(shortId('abcdefghijklmnop')).toBe('abcdefgh…')
})

it('classifies unverified fields as unknown instead of a warning', () => {
  const row: CheckRow = { name: 'OpenCode', installed: '已安装', auth: '由引擎 CLI 管理', network: '由引擎 CLI 管理', models: '已配置 opencode/big-pickle' }
  expect(assessCheck(row).tone).toBe('unknown')
  expect(assessCheck(row).fields.filter(field => field.tone === 'unknown').map(field => field.key)).toEqual(['auth', 'network'])
  expect(summarizeHealth([okRow, row])).toEqual({ total: 2, healthy: 1, warning: 0, critical: 0, unknown: 1, state: 'unknown' })
})
