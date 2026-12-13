// @vitest-environment jsdom
import type { Context } from '@deepseek-ai/cordis'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { afterEach, expect, it, vi } from 'vitest'
import { observeProcesses } from '../src/client/processes.ts'

afterEach(() => {
  vi.restoreAllMocks()
  vi.useRealTimers()
})

it('shares the session stream across the header and composer, pauses when hidden and releases on last unmount', async () => {
  vi.useFakeTimers()
  const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(false)
  const id = brandString<SessionId>('root')
  const lock = createSnapshotStore<{ selection: { provider: string } } | null>(null)
  const roster = createSnapshotStore({ engines: [
    { id: 'deepseek-harness', provider: '', name: 'Native', model: '' },
    { id: 'codex', provider: 'open', name: 'Codex', model: 'test' },
  ] })
  const session = {
    ...createSnapshotStore({ running: false }),
    projections: { faceOf: (key: string) => key === 'harnessEngines' ? roster : lock },
  }
  const rows = createSnapshotStore({ rows: { root: [
    { owner: id, status: 'running' },
    { owner: id, status: 'completed' },
    { owner: 'other', status: 'running' },
    { owner: undefined, status: 'running' },
  ] } })
  const unwatch = vi.fn()
  const unsubscribe = vi.fn()
  const on = vi.fn((_event: string, _refresh: () => void) => unsubscribe)
  const watchRows = vi.fn(() => unwatch)
  let engine = { engine: 'Codex', busy: true, children: 3, contextUsed: 32000 }
  const projections = vi.fn(async () => ({ ok: true, value: engine }))
  const ctx = {
    on,
    get: (service: string) => service === 'connection' ? { rpc: { call: projections } } : { state: rows, watchRows },
    sessions: { binding: () => ({ session }) },
  } as unknown as Context
  const processes = observeProcesses(ctx, id)
  const stop = processes.subscribe(() => {})
  const composer = observeProcesses(ctx, id)
  const update = vi.fn()
  const stopComposer = composer.subscribe(update)
  try {
    expect(watchRows).toHaveBeenCalledOnce()
    expect(watchRows).toHaveBeenCalledWith(id)
    expect(processes.getSnapshot()).toEqual({ jobs: 1, engine: null })
    expect(projections).not.toHaveBeenCalled()
    session.set({ running: true })
    lock.set({ selection: { provider: 'open' } })
    await vi.advanceTimersByTimeAsync(0)
    expect(projections).toHaveBeenCalledWith('/harness-settings', 'processes', id, expect.any(AbortSignal))
    expect(projections).toHaveBeenCalledOnce()
    expect(processes.getSnapshot()).toEqual({ jobs: 1, engine })
    expect(composer.getSnapshot()).toEqual({ jobs: 1, engine })
    expect(update).toHaveBeenCalledOnce()
    stop()
    expect(unwatch).not.toHaveBeenCalled()
    engine = { ...engine, contextUsed: 8000 }
    await vi.advanceTimersByTimeAsync(1000)
    expect(composer.getSnapshot().engine?.contextUsed).toBe(8000)
    expect(update).toHaveBeenCalledTimes(2)
    hidden.mockReturnValue(true)
    document.dispatchEvent(new Event('visibilitychange'))
    await vi.advanceTimersByTimeAsync(10_000)
    expect(projections).toHaveBeenCalledTimes(2)
    rows.set({ rows: { root: [] } })
    projections.mockRejectedValueOnce(new Error('Connection lost'))
    hidden.mockReturnValue(false)
    document.dispatchEvent(new Event('visibilitychange'))
    await vi.advanceTimersByTimeAsync(0)
    expect(composer.getSnapshot()).toEqual({ jobs: 0, engine: null })
    expect(on).toHaveBeenCalledExactlyOnceWith('connection/reset', expect.any(Function))
    on.mock.calls[0]![1]()
    await vi.advanceTimersByTimeAsync(0)
    expect(composer.getSnapshot().engine).toEqual(engine)
  } finally {
    stop()
    stopComposer()
  }
  expect(unwatch).toHaveBeenCalledOnce()
  expect(unsubscribe).toHaveBeenCalledOnce()
  await vi.advanceTimersByTimeAsync(10_000)
  expect(projections).toHaveBeenCalledTimes(4)
  const remount = processes.subscribe(() => {})
  try {
    await vi.advanceTimersByTimeAsync(0)
    expect(watchRows).toHaveBeenCalledTimes(2)
    expect(processes.getSnapshot()).toEqual({ jobs: 0, engine })
  } finally {
    remount()
  }
  expect(unwatch).toHaveBeenCalledTimes(2)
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
