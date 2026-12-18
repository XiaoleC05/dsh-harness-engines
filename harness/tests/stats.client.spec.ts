// @vitest-environment jsdom
import type { Context } from '@deepseek-ai/cordis'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import { describe, expect, it } from 'vitest'
import { registerContextReadings } from '../src/client/context.ts'
import {
  effectiveSessionStats, effectiveTokenUsage, harnessStatsReadings,
  type HarnessStatsView, type SessionStatsView, type TokenUsageView,
} from '../src/client/stats.ts'

const harness: HarnessStatsView = {
  turns: 2, steps: 4, llmMs: 900, ttftMs: 120, ttftSteps: 4, decodeMs: 300, decodeTokens: 60,
  uncachedInputTokens: 100, outputTokens: 80, cacheReadTokens: 900, cacheWriteTokens: 20, usageComplete: true,
}
const nativeStats: SessionStatsView = {
  turns: 1, steps: 1, llmMs: 10, toolMs: 55, ttftMs: 2, ttftSteps: 1, decodeMs: 8, decodeTokens: 5,
}
const nativeUsage: TokenUsageView = { uncachedInputTokens: 2, outputTokens: 3, cacheReadTokens: 5, cacheWriteTokens: 1 }

describe('external session stats readings', () => {
  it('replaces only the fields the harness observes and keeps native tool time', () => {
    expect(effectiveSessionStats(harness, nativeStats)).toEqual({
      turns: 2, steps: 4, llmMs: 900, toolMs: 55, ttftMs: 120, ttftSteps: 4, decodeMs: 300, decodeTokens: 60,
    })
    expect(effectiveSessionStats(null, nativeStats)).toBe(nativeStats)
    expect(effectiveSessionStats({ ...harness, steps: 0 }, nativeStats)).toBe(nativeStats)
    expect(effectiveTokenUsage(harness, nativeUsage)).toEqual({
      uncachedInputTokens: 100, outputTokens: 80, cacheReadTokens: 900, cacheWriteTokens: 20,
    })
    // A failed step without usage must not discard exact buckets that other steps already reported.
    expect(effectiveTokenUsage({ ...harness, usageComplete: false }, nativeUsage)).toEqual({
      uncachedInputTokens: 100, outputTokens: 80, cacheReadTokens: 900, cacheWriteTokens: 20,
    })
    expect(effectiveTokenUsage({
      ...harness, usageComplete: false, uncachedInputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0,
    }, nativeUsage)).toBe(nativeUsage)
    expect(effectiveTokenUsage(null, nativeUsage)).toBe(nativeUsage)
  })

  it('wraps the native projection faces with stable snapshots and follows external updates', () => {
    const harnessStore = createSnapshotStore<HarnessStatsView | null | undefined>(null)
    const statsStore = createSnapshotStore<SessionStatsView | undefined>(nativeStats)
    const usageStore = createSnapshotStore<TokenUsageView | undefined>(nativeUsage)
    const faces = harnessStatsReadings((key) => {
      if (key === 'harnessStats') return harnessStore
      if (key === 'sessionStats') return statsStore
      if (key === 'tokenUsage') return usageStore
      throw new Error(`unexpected projection ${key}`)
    })
    expect(faces.sessionStats.getSnapshot()).toBe(nativeStats)
    expect(faces.tokenUsage.getSnapshot()).toBe(nativeUsage)

    harnessStore.set(harness)
    const liveStats = faces.sessionStats.getSnapshot()
    const liveUsage = faces.tokenUsage.getSnapshot()
    expect(liveStats).toMatchObject({ turns: 2, steps: 4, toolMs: 55, decodeTokens: 60 })
    expect(liveUsage).toMatchObject({ uncachedInputTokens: 100, cacheReadTokens: 900 })
    expect(faces.sessionStats.getSnapshot()).toBe(liveStats)
    expect(faces.tokenUsage.getSnapshot()).toBe(liveUsage)

    statsStore.set({ ...nativeStats, toolMs: 99 })
    expect(faces.sessionStats.getSnapshot()).not.toBe(liveStats)
    expect(faces.sessionStats.getSnapshot()).toMatchObject({ steps: 4, toolMs: 99 })
    harnessStore.set({ ...harness, usageComplete: false })
    expect(faces.tokenUsage.getSnapshot()).toMatchObject({ cacheReadTokens: 900 })
    harnessStore.set({ ...harness, usageComplete: false, uncachedInputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 })
    expect(faces.tokenUsage.getSnapshot()).toBe(usageStore.getSnapshot())
    harnessStore.set(null)
    expect(faces.sessionStats.getSnapshot()).toBe(statsStore.getSnapshot())
    expect(harnessStatsReadings(() => undefined).sessionStats.getSnapshot()).toBeUndefined()
    expect(harnessStatsReadings(() => undefined).tokenUsage.getSnapshot()).toBeUndefined()
  })

  it('installs the effective faces into the real Session projection store wrapper', () => {
    const harnessStore = createSnapshotStore<HarnessStatsView | null | undefined>(harness)
    const statsStore = createSnapshotStore<SessionStatsView | undefined>(nativeStats)
    const usageStore = createSnapshotStore<TokenUsageView | undefined>(nativeUsage)
    const pressureStore = createSnapshotStore<unknown>(undefined)
    const byKey = new Map<string, unknown>([
      ['harnessStats', harnessStore], ['sessionStats', statsStore], ['tokenUsage', usageStore], ['contextPressure', pressureStore],
    ])
    const store = {
      faceOf(key: string) { return byKey.get(key) ?? createSnapshotStore(undefined) },
    }
    let provider: { resolve(binding: unknown): unknown } | undefined
    const cleanups: Array<() => void> = []
    const child = {
      uiSession: { provide(value: { resolve(binding: unknown): unknown }) { provider = value } },
      effect(run: () => () => void) { cleanups.push(run()) },
    }
    const ctx = {
      inject(_names: string[], run: (scope: typeof child) => void) { run(child) },
      get() { return undefined },
    } as unknown as Context
    registerContextReadings(ctx)
    provider!.resolve({
      sessionId: 'session-stats', session: { projections: store },
      ctx: { effect(run: () => () => void) { cleanups.push(run()) } },
    })
    expect(store.faceOf('sessionStats').getSnapshot()).toMatchObject({ turns: 2, steps: 4, toolMs: 55 })
    expect(store.faceOf('tokenUsage').getSnapshot()).toMatchObject({ cacheReadTokens: 900, outputTokens: 80 })
  })
})
