import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { KimiWireStats, wireStepUsage } from '../src/wire-stats.ts'

const directories: string[] = []

afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true })
})

function tempHome(): string {
  const home = mkdtempSync(join(tmpdir(), 'kimi-wire-'))
  directories.push(home)
  return home
}

function begin(uuid: string, time: number) {
  return JSON.stringify({ type: 'context.append_loop_event', time, event: { type: 'step.begin', uuid, turnId: '0', step: 1 } })
}

function end(uuid: string, time: number, usage?: unknown, ttft = 100) {
  return JSON.stringify({ type: 'context.append_loop_event', time, event: { type: 'step.end', uuid, ...(usage === undefined ? {} : { usage }), llmFirstTokenLatencyMs: ttft } })
}

function appendLine(file: string, line: string): void {
  mkdirSync(dirname(file), { recursive: true })
  appendFileSync(file, line + '\n')
}

function usageRecord(time: number, usage: Record<string, number>) {
  return JSON.stringify({ type: 'usage.record', agentId: 'main', usageScope: 'turn', time, usage })
}

describe('wireStepUsage', () => {
  it('maps Kimi disjoint buckets into host TokenUsage', () => {
    expect(wireStepUsage({ inputOther: 120, output: 30, inputCacheRead: 900, inputCacheCreation: 50 }))
      .toEqual({ inputTokens: 120, outputTokens: 30, cacheReadTokens: 900, cacheWriteTokens: 50, totalTokens: 1100 })
    expect(wireStepUsage({ inputOther: 10, output: 5 })).toEqual({ inputTokens: 10, outputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 15 })
  })

  it('rejects missing or negative counters', () => {
    expect(wireStepUsage({ inputOther: -1, output: 5 })).toBeUndefined()
    expect(wireStepUsage({ output: 5 })).toBeUndefined()
    expect(wireStepUsage(null)).toBeUndefined()
  })
})

describe('KimiWireStats', () => {
  it('excludes pre-baseline rows, reassembles partial lines, and drains delayed step.end rows', async () => {
    const home = tempHome()
    const sessionId = 'session_unit_1'
    const file = join(home, 'sessions', 'wd_hash', sessionId, 'agents', 'main', 'wire.jsonl')
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, '')
    appendLine(file, begin('old', 100))
    appendLine(file, end('old', 200, { inputOther: 500, output: 50 }))

    const stats = new KimiWireStats(home, sessionId)
    stats.beginTurn()
    const delayed = end('b', 2_000, { inputOther: 20, output: 30, inputCacheRead: 300, inputCacheCreation: 10 }, 150) + '\n'
    appendLine(file, begin('a', 1_000))
    appendLine(file, end('a', 1_500, { inputOther: 10, output: 20, inputCacheRead: 200, inputCacheCreation: 5 }, 120))
    appendLine(file, begin('b', 1_600))

    const timers: ReturnType<typeof setTimeout>[] = [
      setTimeout(() => appendFileSync(file, delayed.slice(0, 17)), 60),
      setTimeout(() => appendFileSync(file, delayed.slice(17)), 120),
    ]
    try {
      await stats.drain({ timeoutMs: 3_000 })
    } finally {
      for (const timer of timers) clearTimeout(timer)
    }

    const summary = stats.summary()
    expect(summary.complete).toBe(true)
    expect(summary.steps).toEqual([
      { startedAt: 1_000, firstTokenAt: 1_120, completedAt: 1_500, usage: { inputTokens: 10, outputTokens: 20, cacheReadTokens: 200, cacheWriteTokens: 5, totalTokens: 235 } },
      { startedAt: 1_600, firstTokenAt: 1_750, completedAt: 2_000, usage: { inputTokens: 20, outputTokens: 30, cacheReadTokens: 300, cacheWriteTokens: 10, totalTokens: 360 } },
    ])
    expect(summary.turnUsage).toEqual({ inputTokens: 30, outputTokens: 50, cacheReadTokens: 500, cacheWriteTokens: 15, totalTokens: 595 })
    expect(summary.lastUsage).toEqual({ inputTokens: 20, outputTokens: 30, cacheReadTokens: 300, cacheWriteTokens: 10, totalTokens: 360 })

    stats.beginTurn()
    appendLine(file, begin('c', 3_000))
    appendLine(file, end('c', 3_400, { inputOther: 7, output: 8 }, 50))
    await stats.drain({ timeoutMs: 2_000 })
    expect(stats.summary().steps).toHaveLength(1)
    expect(stats.summary().turnUsage?.outputTokens).toBe(8)
  })

  it('degrades to incomplete summary without turnUsage when a step has no usage', async () => {
    const home = tempHome()
    const sessionId = 'session_unit_no_usage'
    const file = join(home, 'sessions', 'wd_hash', sessionId, 'agents', 'main', 'wire.jsonl')
    const stats = new KimiWireStats(home, sessionId)
    stats.beginTurn()
    appendLine(file, begin('a', 100))
    appendLine(file, end('a', 200))
    await stats.drain({ timeoutMs: 2_000 })
    const summary = stats.summary()
    expect(summary.steps).toHaveLength(1)
    expect(summary.complete).toBe(false)
    expect(summary.turnUsage).toBeUndefined()
  })

  it('tracks Kimi token_counting context sizes across compaction and drains new steps only once', () => {
    const home = tempHome()
    const sessionId = 'session_unit_context'
    const file = join(home, 'sessions', 'wd_hash', sessionId, 'agents', 'main', 'wire.jsonl')
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, '')
    const stats = new KimiWireStats(home, sessionId)
    stats.beginTurn()
    expect(stats.contextTokens).toBeUndefined()

    appendLine(file, JSON.stringify({ type: 'token_counting.measured', tokens: 48_193, length: 18, time: 100 }))
    appendLine(file, begin('s1', 110))
    appendLine(file, end('s1', 200, { inputOther: 120, output: 30, inputCacheRead: 47_000 }))
    const first = stats.drainNew()
    expect(stats.contextTokens).toBe(48_193)
    expect(first).toHaveLength(1)
    expect(stats.drainNew()).toEqual([])

    appendLine(file, JSON.stringify({ type: 'context.apply_compaction', summary: '摘要', time: 300 }))
    appendLine(file, JSON.stringify({ type: 'token_counting.rebased', tokens: 12_345, length: 9, measured: false, time: 301 }))
    appendLine(file, JSON.stringify({ type: 'token_counting.measured', tokens: -5, length: 9, time: 302 }))
    stats.drainNew()
    expect(stats.contextTokens).toBe(12_345)

    stats.beginTurn()
    expect(stats.contextTokens).toBeUndefined()
    expect(stats.drainNew()).toEqual([])
    appendLine(file, JSON.stringify({ type: 'token_counting.turn_recorded', tokens: 13_000, length: 10, turnId: 1, time: 400 }))
    stats.drainNew()
    expect(stats.contextTokens).toBe(13_000)
  })

  it('publishes usage.record before a delayed step.end without double counting and derives context without token_counting', () => {
    const home = tempHome()
    const sessionId = 'session_unit_live_record'
    const file = join(home, 'sessions', 'wd_hash', sessionId, 'agents', 'main', 'wire.jsonl')
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, '')
    const stats = new KimiWireStats(home, sessionId)
    stats.beginTurn()

    appendLine(file, begin('live', 1_000))
    appendLine(file, usageRecord(1_500, { inputOther: 120, output: 40, inputCacheRead: 18_000, inputCacheCreation: 100 }))
    const first = stats.drainNew()
    expect(first).toEqual([{
      startedAt: 1_000,
      completedAt: 1_500,
      usage: { inputTokens: 120, outputTokens: 40, cacheReadTokens: 18_000, cacheWriteTokens: 100, totalTokens: 18_260 },
    }])
    // With no token_counting row in the current CLI log, the prompt side of the settled request is the context reading.
    expect(stats.contextTokens).toBe(18_220)
    expect(stats.drainNew()).toEqual([])

    // The later step.end closes the step but never bills it again or delays the live reading.
    appendLine(file, JSON.stringify({
      type: 'context.append_loop_event', time: 5_000,
      event: { type: 'step.end', uuid: 'live', finishReason: 'interrupted', llmFirstTokenLatencyMs: 90 },
    }))
    expect(stats.drainNew()).toEqual([])
    const summary = stats.summary()
    expect(summary.steps).toHaveLength(1)
    expect(summary.steps[0]).toMatchObject({ startedAt: 1_000, completedAt: 1_500 })
    expect(summary.turnUsage?.totalTokens).toBe(18_260)
    expect(stats.contextTokens).toBe(18_220)
  })

  it('keeps measured token_counting authoritative and backfills settled steps from trailing usage records', () => {
    const home = tempHome()
    const sessionId = 'session_unit_backfill'
    const file = join(home, 'sessions', 'wd_hash', sessionId, 'agents', 'main', 'wire.jsonl')
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, '')
    const stats = new KimiWireStats(home, sessionId)
    stats.beginTurn()

    // A held step.end without usage waits briefly for a trailing usage.record (older CLI ordering).
    appendLine(file, begin('a', 1_000))
    appendLine(file, end('a', 1_500, undefined, 120))
    expect(stats.drainNew()).toEqual([])
    appendLine(file, usageRecord(1_500, { inputOther: 10, output: 20, inputCacheRead: 200, inputCacheCreation: 5 }))
    expect(stats.drainNew()).toEqual([{
      startedAt: 1_000, firstTokenAt: 1_120, completedAt: 1_500,
      usage: { inputTokens: 10, outputTokens: 20, cacheReadTokens: 200, cacheWriteTokens: 5, totalTokens: 235 },
    }])

    // A duplicate usage.record after a step already settled with usage is ignored.
    appendLine(file, begin('b', 2_000))
    appendLine(file, end('b', 2_300, { inputOther: 7, output: 8 }, 50))
    appendLine(file, usageRecord(2_300, { inputOther: 7, output: 8 }))
    expect(stats.drainNew()).toHaveLength(1)
    expect(stats.summary().steps).toHaveLength(2)

    // Explicit token_counting measurements still override the prompt-side fallback for context occupancy.
    stats.beginTurn()
    appendLine(file, JSON.stringify({ type: 'token_counting.measured', tokens: 48_193, length: 18, time: 3_000 }))
    appendLine(file, begin('c', 3_100))
    appendLine(file, usageRecord(3_200, { inputOther: 100, output: 30, inputCacheRead: 1_000 }))
    stats.drainNew()
    expect(stats.contextTokens).toBe(48_193)
  })

  it('waits for a Kimi background cycle and carries its settled steps into the next turn without duplication', async () => {
    const home = tempHome()
    const sessionId = 'session_unit_background_cycle'
    const file = join(home, 'sessions', 'wd_hash', sessionId, 'agents', 'main', 'wire.jsonl')
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, '')
    const stats = new KimiWireStats(home, sessionId)
    stats.beginTurn()

    appendLine(file, JSON.stringify({ type: 'turn.prompt', promptId: 'p1', time: 1_000 }))
    appendLine(file, begin('t1', 1_100))
    appendLine(file, usageRecord(1_500, { inputOther: 10, output: 20, inputCacheRead: 300 }))
    appendLine(file, end('t1', 1_600, { inputOther: 10, output: 20, inputCacheRead: 300 }, 100))
    appendLine(file, JSON.stringify({ type: 'turn.ended', turnId: 0, time: 1_700 }))
    expect(stats.drainNew()).toHaveLength(1)
    expect(stats.summary().steps).toHaveLength(1)
    stats.endTurn()

    // Kimi starts another turn on its own for a background-task notification after the ACP prompt settled.
    appendLine(file, JSON.stringify({ type: 'turn.prompt', promptId: 'p2', time: 2_000 }))
    appendLine(file, begin('bg1', 2_100))
    appendLine(file, usageRecord(2_400, { inputOther: 11, output: 22, inputCacheRead: 400 }))
    expect(await stats.waitForIdle({ timeoutMs: 40, intervalMs: 5 })).toBe(false)
    expect(stats.contextTokens).toBe(411)
    appendLine(file, end('bg1', 2_500, { inputOther: 11, output: 22, inputCacheRead: 400 }, 100))
    appendLine(file, JSON.stringify({ type: 'turn.ended', turnId: 1, time: 2_600 }))
    expect(await stats.waitForIdle({ timeoutMs: 500, intervalMs: 5 })).toBe(true)

    // The next DSH turn absorbs the background step instead of skipping it with a new EOF baseline.
    stats.beginTurn()
    const carried = stats.drainNew()
    expect(carried).toHaveLength(1)
    expect(carried[0]).toMatchObject({ usage: { inputTokens: 11, outputTokens: 22, cacheReadTokens: 400 } })
    expect(stats.contextTokens).toBe(411)
    appendLine(file, JSON.stringify({ type: 'turn.prompt', promptId: 'p3', time: 3_000 }))
    appendLine(file, begin('new1', 3_100))
    appendLine(file, usageRecord(3_300, { inputOther: 12, output: 24, inputCacheRead: 500 }))
    appendLine(file, end('new1', 3_400, { inputOther: 12, output: 24, inputCacheRead: 500 }, 100))
    appendLine(file, JSON.stringify({ type: 'turn.ended', turnId: 2, time: 3_500 }))
    const next = stats.drainNew()
    expect(next).toHaveLength(1)
    expect(next[0]).toMatchObject({ usage: { inputTokens: 12, outputTokens: 24, cacheReadTokens: 500 } })
    expect(stats.summary().steps).toHaveLength(2)
    expect(stats.contextTokens).toBe(512)
  })

  it('no-ops safely when the session wire file never appears or the session id is invalid', async () => {
    const home = tempHome()
    const missing = new KimiWireStats(home, 'session_missing')
    missing.beginTurn()
    await missing.drain({ timeoutMs: 150, intervalMs: 20 })
    expect(missing.summary()).toEqual({ steps: [], complete: false })

    const traversal = new KimiWireStats(home, '../escape')
    traversal.beginTurn()
    await traversal.drain({ timeoutMs: 100 })
    expect(traversal.summary().steps).toEqual([])
  })
})
