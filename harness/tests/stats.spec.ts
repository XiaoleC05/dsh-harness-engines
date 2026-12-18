import { describe, expect, it } from 'vitest'
import {
  applyStepRecord, applyTurnUsage, emptyTurnStats, harnessStepRecord, harnessTokenUsage,
} from '../src/stats.ts'

describe('harnessStats folds', () => {
  it('sums settled request steps and lets an authoritative turn usage replace only the buckets', () => {
    const first = harnessStepRecord(1, 1, 1, {
      startedAt: 100, firstTokenAt: 120, completedAt: 200,
      usage: { inputTokens: 10, outputTokens: 30, cacheReadTokens: 40, cacheWriteTokens: 5, totalTokens: 85 },
    })!
    const second = harnessStepRecord(1, 1, 2, { startedAt: 250, completedAt: 300 })!
    let stats = applyStepRecord(emptyTurnStats(), first)
    stats = applyStepRecord(stats, second)
    expect(stats).toEqual({
      steps: 2, llmMs: 150, ttftMs: 20, ttftSteps: 1, decodeMs: 80, decodeTokens: 30,
      uncachedInputTokens: 10, outputTokens: 30, cacheReadTokens: 40, cacheWriteTokens: 5, usageComplete: false,
    })
    expect(applyTurnUsage(stats, {
      inputTokens: 12, outputTokens: 35, cacheReadTokens: 50, cacheWriteTokens: 6, totalTokens: 103,
    })).toEqual({
      steps: 2, llmMs: 150, ttftMs: 20, ttftSteps: 1, decodeMs: 80, decodeTokens: 30,
      uncachedInputTokens: 12, outputTokens: 35, cacheReadTokens: 50, cacheWriteTokens: 6, usageComplete: true,
    })
  })

  it('drops unusable timestamps and negative counts instead of inventing statistics', () => {
    expect(harnessStepRecord(1, 1, 1, { completedAt: Number.NaN })).toBeUndefined()
    expect(harnessStepRecord(1, 1, 1, { completedAt: 10, usage: { inputTokens: -1, outputTokens: 1 } })).toEqual({
      turn: 1, hostStep: 1, step: 1, completedAt: 10,
    })
    expect(harnessTokenUsage({ inputTokens: 1, outputTokens: 2, cacheReadTokens: -1 })).toBeUndefined()
    expect(harnessStepRecord(1, 1, 1, { startedAt: 100, firstTokenAt: 50, completedAt: 80 })).toEqual({
      turn: 1, hostStep: 1, step: 1, startedAt: 100, firstTokenAt: 50, completedAt: 80,
    })
    expect(applyStepRecord(emptyTurnStats(), { turn: 1, hostStep: 1, step: 1, startedAt: 100, firstTokenAt: 50, completedAt: 80 }))
      .toMatchObject({ steps: 1, llmMs: 0, ttftMs: 0, ttftSteps: 0, decodeMs: 0, decodeTokens: 0 })
  })
})
