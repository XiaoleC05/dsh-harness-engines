// @vitest-environment jsdom
import type { Context } from '@deepseek-ai/cordis'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { afterEach, expect, it, vi } from 'vitest'
import type { SessionPanelActivity } from '@deepseek-ai/dsh-client-ui-session-panel/client'
import { observeProcesses, registerActivities } from '../src/client/processes.ts'
import { contextReadings } from '../src/client/context.ts'

it('updates the native DSH meter after compaction without rewriting usage', () => {
  const meter = createSnapshotStore({ contextWindow: 200000, pressureTokens: 45000, projectedTokens: 46000 })
  const status = { engine: 'Pi', busy: false, children: 0, contextUsed: 45000, contextWindow: 100000 }
  const live = createSnapshotStore<{ engine: typeof status | null }>({ engine: null })
  const readings = contextReadings(meter, live)
  const update = vi.fn()
  const off = readings.subscribe(update)
  expect(readings.getSnapshot()).toBe(meter.getSnapshot())
  live.set({ engine: status })
  expect(readings.getSnapshot()).toMatchObject({ contextWindow: 100000, projectedTokens: 45000 })
  live.set({ engine: { ...status, contextUsed: 4100 } })
  expect(readings.getSnapshot()?.projectedTokens).toBe(4100)
  expect(readings.getSnapshot()).toBe(readings.getSnapshot())
  live.set({ engine: null })
  expect(readings.getSnapshot()).toBe(meter.getSnapshot())
  off()
  live.set({ engine: status })
  expect(update).toHaveBeenCalledTimes(3)
})

afterEach(() => {
  vi.restoreAllMocks()
  vi.useRealTimers()
})

it('shares the session stream across native activities, pauses when hidden and releases on last unmount', async () => {
  vi.useFakeTimers()
  const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(false)
  const id = brandString<SessionId>('root')
  const lock = createSnapshotStore<{ selection: { provider: string } } | null>(null)
  const roster = createSnapshotStore({ engines: [
    { id: 'deepseek-harness', provider: 'native', name: 'Native', model: 'test' },
    { id: 'codex', provider: 'open', name: 'Codex', model: 'test' },
  ] })
  const session = {
    ...createSnapshotStore({ running: false }),
    projections: { faceOf: (key: string) => key === 'harnessEngines' ? roster : lock },
  }
  const unsubscribe = vi.fn()
  const on = vi.fn((_event: string, _refresh: () => void) => unsubscribe)
  let engine = { engine: 'Codex', busy: true, children: 3, contextUsed: 32000 }
  const projections = vi.fn(async () => ({ ok: true, value: engine }))
  const ctx = {
    on,
    get: (service: string) => service === 'connection' ? { rpc: { call: projections } } : undefined,
    sessions: { binding: () => ({ session }) },
  } as unknown as Context
  const processes = observeProcesses(ctx, id)
  const stop = processes.subscribe(() => {})
  const observer = observeProcesses(ctx, id)
  const update = vi.fn()
  const stopObserver = observer.subscribe(update)
  try {
    expect(processes.getSnapshot()).toEqual({ engine: null })
    expect(projections).not.toHaveBeenCalled()
    session.set({ running: true })
    lock.set({ selection: { provider: 'native' } })
    await vi.advanceTimersByTimeAsync(2000)
    expect(projections).not.toHaveBeenCalled()
    lock.set({ selection: { provider: 'open' } })
    await vi.advanceTimersByTimeAsync(0)
    expect(projections).toHaveBeenCalledWith('/harness-settings', 'processes', id, expect.any(AbortSignal))
    expect(projections).toHaveBeenCalledOnce()
    expect(processes.getSnapshot()).toEqual({ engine })
    expect(observer.getSnapshot()).toEqual({ engine })
    expect(update).toHaveBeenCalledOnce()
    stop()
    engine = { ...engine, contextUsed: 8000 }
    await vi.advanceTimersByTimeAsync(1000)
    expect(observer.getSnapshot().engine?.contextUsed).toBe(8000)
    expect(update).toHaveBeenCalledTimes(2)
    hidden.mockReturnValue(true)
    document.dispatchEvent(new Event('visibilitychange'))
    await vi.advanceTimersByTimeAsync(10_000)
    expect(projections).toHaveBeenCalledTimes(2)
    projections.mockRejectedValueOnce(new Error('Connection lost'))
    hidden.mockReturnValue(false)
    document.dispatchEvent(new Event('visibilitychange'))
    await vi.advanceTimersByTimeAsync(0)
    expect(observer.getSnapshot()).toEqual({ engine: null })
    expect(on).toHaveBeenCalledExactlyOnceWith('connection/reset', expect.any(Function))
    on.mock.calls[0]![1]()
    await vi.advanceTimersByTimeAsync(0)
    expect(observer.getSnapshot().engine).toEqual(engine)
  } finally {
    stop()
    stopObserver()
  }
  expect(unsubscribe).toHaveBeenCalledOnce()
  await vi.advanceTimersByTimeAsync(10_000)
  expect(projections).toHaveBeenCalledTimes(4)
  const remount = processes.subscribe(() => {})
  try {
    await vi.advanceTimersByTimeAsync(0)
    expect(processes.getSnapshot()).toEqual({ engine })
  } finally {
    remount()
  }
})

it('publishes agent-only transitions while the parent turn is idle', async () => {
  vi.useFakeTimers()
  vi.spyOn(document, 'hidden', 'get').mockReturnValue(false)
  const lock = createSnapshotStore({ selection: { provider: 'open' } })
  const roster = createSnapshotStore({ engines: [{ id: 'codex', provider: 'open', name: 'Codex', model: 'test' }] })
  const session = {
    ...createSnapshotStore({ running: false }),
    projections: { faceOf: (key: string) => key === 'harnessEngines' ? roster : lock },
  }
  let status = 'running'
  const call = vi.fn(async () => ({
    ok: true, value: { engine: 'Codex', busy: false, children: 0, subagents: [{ id: 'child', status }] },
  }))
  const ctx = {
    get: (service: string) => service === 'connection' ? { rpc: { call } } : undefined,
    on: () => () => {},
    sessions: { binding: () => ({ session }) },
  } as unknown as Context
  const source = observeProcesses(ctx, brandString<SessionId>('root'))
  const listener = vi.fn()
  const stop = source.subscribe(listener)
  try {
    await vi.advanceTimersByTimeAsync(1000)
    expect(listener).toHaveBeenCalledOnce()
    status = 'waiting'
    await vi.advanceTimersByTimeAsync(1000)
    expect(source.getSnapshot().engine?.subagents?.[0]?.status).toBe('waiting')
    status = 'completed'
    await vi.advanceTimersByTimeAsync(1000)
    expect(source.getSnapshot().engine?.subagents?.[0]?.status).toBe('completed')
    await vi.advanceTimersByTimeAsync(4000)
    expect(call).toHaveBeenCalledTimes(4)
    expect(listener).toHaveBeenCalledTimes(3)
  } finally {
    stop()
  }
})

it('uses native-style activities for external agents and processes without listing every tool', async () => {
  vi.useFakeTimers()
  vi.spyOn(document, 'hidden', 'get').mockReturnValue(false)
  const id = brandString<SessionId>('activity')
  const lock = createSnapshotStore<{ selection: { provider: string } } | null>({ selection: { provider: 'custom' } })
  const session = {
    ...createSnapshotStore({ running: false }),
    projections: { faceOf: () => lock },
  }
  const engine = {
    engine: 'Pi', busy: true, children: 2, mode: 'work', plan: ['检查代码'],
    subagents: [{ id: 'review', name: '审阅', status: 'running' }],
    tools: [{ id: 'a', title: '读取', status: 'in_progress' }],
  }
  const call = vi.fn(async () => ({ ok: true, value: structuredClone(engine) }))
  const items: SessionPanelActivity[] = []
  const retention = createSnapshotStore(false)
  const ctx = {
    get: () => ({ rpc: { call } }),
    on: () => () => {},
    slots: { inject: () => {} },
    inject: (_keys: string[], apply: (context: unknown) => void) => apply({
      effect: (run: () => void) => run(),
      sessionPanelActivities: { register: (entry: SessionPanelActivity) => items.push(entry) },
    }),
    sessions: {
      binding: () => retention.getSnapshot() ? { session } : undefined,
      retainInfo: () => retention,
    },
  } as unknown as Context
  registerActivities(ctx)
  expect(items.map(entry => [entry.id, entry.title()])).toEqual([
    ['harness-agents', '子智能体'], ['harness-process', '后台任务'],
  ])
  const group = (key: string) => items.find(entry => entry.id === key)!.observe(id)
  const agents = group('harness-agents')
  const processes = group('harness-process')
  const dispose = [agents, processes].map(source => source.subscribe(() => {}))
  try {
    expect(call).not.toHaveBeenCalled()
    retention.set(true)
    await vi.advanceTimersByTimeAsync(0)
    expect(call).toHaveBeenCalledOnce()
    expect(agents.getSnapshot()[0]).toMatchObject({ id: 'review', text: '审阅', status: 'running' })
    expect(agents.getSnapshot()).toBe(agents.getSnapshot())
    expect(agents.getSnapshot()[0]?.onStop).toBeUndefined()
    const process = processes.getSnapshot()[0]!
    expect(process).toMatchObject({
      status: 'running', text: 'Pi · 子进程 2', details: { description: ['模式 · work', '检查代码'] },
    })
    engine.subagents[0]!.status = 'waiting'
    engine.tools[0]!.status = 'completed'
    engine.mode = 'plan'
    await vi.advanceTimersByTimeAsync(1000)
    expect(agents.getSnapshot()[0]!.status).toBe('waiting')
    expect(processes.getSnapshot()[0]!.details?.description).toContain('模式 · plan')
    expect(await process.onStop?.()).toBe(true)
    expect(call).toHaveBeenLastCalledWith('/harness-settings', 'stop', id)
    lock.set(null)
    expect(agents.getSnapshot()).toEqual([])
    expect(processes.getSnapshot()).toEqual([])
  } finally {
    dispose.forEach(stop => stop())
  }
  expect(vi.getTimerCount()).toBe(0)
})
