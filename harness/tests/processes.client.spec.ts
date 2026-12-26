// @vitest-environment jsdom
import type { Context } from '@deepseek-ai/cordis'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { afterEach, expect, it, vi } from 'vitest'
import type { SessionPanelActivity } from '@deepseek-ai/dsh-client-ui-session-panel/client'
import { observeProcesses, processActivity, registerActivities, subagentActivities, type ProcessSnapshot, type SubagentBridge } from '../src/client/processes.ts'
import { contextReadings } from '../src/client/context.ts'
import { processLocales, translateProcess, type ProcessTranslate } from '../src/client/process-locales.ts'
import type { EngineProcessStatus, HarnessSubagent } from '../src/preferences.ts'
import { ProcessDetailsPanel, ProcessHoverDetails, SubagentCatalogEnrichment, SubagentDetailsPanel } from '../src/client/process-details.tsx'

const idle: ProcessSnapshot = { engine: null, status: 'idle', error: null, updatedAt: null, retrying: false }

it('updates the native DSH meter after compaction without rewriting usage and keeps the last valid reading after failures', () => {
  const meter = createSnapshotStore({ contextWindow: 200000, pressureTokens: 45000, projectedTokens: 46000 })
  const status = { engine: 'Pi', busy: false, children: 0, contextUsed: 45000, contextWindow: 100000 }
  const live = createSnapshotStore<ProcessSnapshot>(idle)
  const readings = contextReadings(meter, live)
  const update = vi.fn()
  const off = readings.subscribe(update)
  expect(readings.getSnapshot()).toBe(meter.getSnapshot())
  live.set({ engine: status, status: 'ready', error: null, updatedAt: 1, retrying: false })
  expect(readings.getSnapshot()).toMatchObject({ contextWindow: 100000, projectedTokens: 45000 })
  live.set({ engine: { ...status, contextUsed: 4100 }, status: 'ready', error: null, updatedAt: 2, retrying: false })
  expect(readings.getSnapshot()?.projectedTokens).toBe(4100)
  expect(readings.getSnapshot()).toBe(readings.getSnapshot())
  live.set({ engine: { ...status, contextUsed: 4100 }, status: 'error', error: 'Connection lost', updatedAt: 2, retrying: true })
  expect(readings.getSnapshot()).toMatchObject({ contextWindow: 100000, projectedTokens: 4100 })
  live.set(idle)
  expect(readings.getSnapshot()).toBe(meter.getSnapshot())
  off()
  live.set({ engine: status, status: 'ready', error: null, updatedAt: 3, retrying: false })
  expect(update).toHaveBeenCalledTimes(4)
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
    expect(processes.getSnapshot()).toEqual(idle)
    expect(projections).not.toHaveBeenCalled()
    session.set({ running: true })
    lock.set({ selection: { provider: 'native' } })
    await vi.advanceTimersByTimeAsync(2000)
    expect(projections).not.toHaveBeenCalled()
    lock.set({ selection: { provider: 'open' } })
    await vi.advanceTimersByTimeAsync(0)
    expect(projections).toHaveBeenCalledWith('/harness-settings', 'processes', id, expect.any(AbortSignal))
    expect(projections).toHaveBeenCalledOnce()
    expect(processes.getSnapshot()).toEqual({ engine, status: 'ready', error: null, updatedAt: expect.any(Number), retrying: false })
    expect(observer.getSnapshot()).toEqual(processes.getSnapshot())
    // 先 loading 占位，再发布成功快照。
    expect(update).toHaveBeenCalledTimes(2)
    stop()
    engine = { ...engine, contextUsed: 8000 }
    await vi.advanceTimersByTimeAsync(1000)
    expect(observer.getSnapshot().engine?.contextUsed).toBe(8000)
    expect(update).toHaveBeenCalledTimes(3)
    hidden.mockReturnValue(true)
    document.dispatchEvent(new Event('visibilitychange'))
    await vi.advanceTimersByTimeAsync(10_000)
    expect(projections).toHaveBeenCalledTimes(2)
    projections.mockRejectedValueOnce(new Error('Connection lost'))
    hidden.mockReturnValue(false)
    document.dispatchEvent(new Event('visibilitychange'))
    await vi.advanceTimersByTimeAsync(0)
    expect(observer.getSnapshot()).toMatchObject({
      engine: { engine: 'Codex', contextUsed: 8000 },
      status: 'error', error: 'Connection lost', retrying: true,
    })
    expect(on).toHaveBeenCalledExactlyOnceWith('connection/reset', expect.any(Function))
    on.mock.calls[0]![1]()
    await vi.advanceTimersByTimeAsync(0)
    expect(observer.getSnapshot()).toMatchObject({ engine, status: 'ready', error: null, retrying: false })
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
    expect(processes.getSnapshot()).toMatchObject({ engine, status: 'ready' })
  } finally {
    remount()
  }
})

function externalContext(options: { call: () => Promise<unknown>; hidden?: () => boolean }): { ctx: Context; session: ReturnType<typeof createSnapshotStore<{ running: boolean }>>; lock: ReturnType<typeof createSnapshotStore<{ selection: { provider: string } } | null>> } {
  const lock = createSnapshotStore<{ selection: { provider: string } } | null>({ selection: { provider: 'open' } })
  const roster = createSnapshotStore({ engines: [
    { id: 'deepseek-harness', provider: 'native', name: 'Native', model: 'test' },
    { id: 'codex', provider: 'open', name: 'Codex', model: 'test' },
  ] })
  const session = {
    ...createSnapshotStore({ running: false }),
    projections: { faceOf: (key: string) => key === 'harnessEngines' ? roster : lock },
  }
  const ctx = {
    get: (service: string) => service === 'connection' ? { rpc: { call: options.call } } : undefined,
    on: () => () => {},
    sessions: { binding: () => ({ session }) },
  } as unknown as Context
  return { ctx, session, lock }
}

it('keeps the last valid snapshot, retries a bounded number of times, and separates empty data from failure', async () => {
  vi.useFakeTimers()
  vi.spyOn(document, 'hidden', 'get').mockReturnValue(false)
  const id = brandString<SessionId>('limited')
  const initial = { engine: 'Codex', busy: false, children: 0, contextUsed: 100 }
  let mode: 'live' | 'fail' | 'empty' = 'live'
  const call = vi.fn(async () => {
    if (mode === 'fail') throw new Error('Connection lost')
    if (mode === 'empty') return { ok: true, value: null }
    return { ok: true, value: structuredClone(initial) }
  })
  const { ctx } = externalContext({ call })
  const source = observeProcesses(ctx, id)
  const listener = vi.fn()
  const stop = source.subscribe(listener)
  try {
    await vi.advanceTimersByTimeAsync(0)
    expect(call).toHaveBeenCalledTimes(1)
    const first = source.getSnapshot()
    expect(first).toMatchObject({ engine: initial, status: 'ready', error: null, retrying: false })
    expect(first.updatedAt).toEqual(expect.any(Number))
    mode = 'fail'
    await vi.advanceTimersByTimeAsync(5000)
    expect(call).toHaveBeenCalledTimes(2)
    expect(source.getSnapshot()).toMatchObject({
      engine: initial, status: 'error', error: 'Connection lost', retrying: true, updatedAt: first.updatedAt,
    })
    expect(source.getSnapshot().engine).toBe(first.engine)
    await vi.advanceTimersByTimeAsync(1000)
    expect(call).toHaveBeenCalledTimes(3)
    expect(source.getSnapshot().retrying).toBe(true)
    await vi.advanceTimersByTimeAsync(2000)
    expect(call).toHaveBeenCalledTimes(4)
    expect(source.getSnapshot().retrying).toBe(true)
    await vi.advanceTimersByTimeAsync(4000)
    expect(call).toHaveBeenCalledTimes(5)
    expect(source.getSnapshot()).toMatchObject({
      engine: initial, status: 'error', error: 'Connection lost', retrying: false, updatedAt: first.updatedAt,
    })
    await vi.advanceTimersByTimeAsync(20_000)
    expect(call).toHaveBeenCalledTimes(5)
    expect(vi.getTimerCount()).toBe(0)
    mode = 'empty'
    source.refresh()
    await vi.advanceTimersByTimeAsync(0)
    expect(call).toHaveBeenCalledTimes(6)
    const empty = source.getSnapshot()
    expect(empty).toMatchObject({ engine: null, status: 'ready', error: null, retrying: false })
    expect(empty.updatedAt).toEqual(expect.any(Number))
    expect(empty.updatedAt!).toBeGreaterThan(first.updatedAt!)
    await vi.advanceTimersByTimeAsync(20_000)
    expect(call).toHaveBeenCalledTimes(6)
    expect(source.getSnapshot()).toBe(empty)
  } finally {
    stop()
  }
  expect(listener).toHaveBeenCalled()
})

it('reports a failed first read separately from a ready empty result', async () => {
  vi.useFakeTimers()
  vi.spyOn(document, 'hidden', 'get').mockReturnValue(false)
  const id = brandString<SessionId>('first-failure')
  let result: { ok: true; value: null } | { ok: false; error: { code: string; message: string } } = {
    ok: false, error: { code: 'unavailable', message: 'host offline' },
  }
  const call = vi.fn(async () => result)
  const { ctx } = externalContext({ call })
  const source = observeProcesses(ctx, id)
  const stop = source.subscribe(() => {})
  try {
    await vi.advanceTimersByTimeAsync(0)
    expect(source.getSnapshot()).toEqual({
      engine: null, status: 'error', error: 'host offline', updatedAt: null, retrying: true,
    })
    await vi.advanceTimersByTimeAsync(1000)
    await vi.advanceTimersByTimeAsync(2000)
    await vi.advanceTimersByTimeAsync(4000)
    expect(call).toHaveBeenCalledTimes(4)
    expect(source.getSnapshot()).toEqual({
      engine: null, status: 'error', error: 'host offline', updatedAt: null, retrying: false,
    })
    await vi.advanceTimersByTimeAsync(20_000)
    expect(call).toHaveBeenCalledTimes(4)
    result = { ok: true, value: null }
    source.refresh()
    await vi.advanceTimersByTimeAsync(0)
    expect(call).toHaveBeenCalledTimes(5)
    expect(source.getSnapshot()).toEqual({
      engine: null, status: 'ready', error: null, updatedAt: expect.any(Number), retrying: false,
    })
  } finally {
    stop()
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
    expect(agents.getSnapshot()[0]).toMatchObject({
      id: 'review', text: '审阅', status: 'running', action: { kind: 'expand' },
      details: { title: '审阅', statusText: '运行中', description: ['引擎 · Pi'] },
    })
    expect(agents.getSnapshot()).toBe(agents.getSnapshot())
    const agent = agents.getSnapshot()[0]!
    expect(agent.time).toEqual(expect.any(Number))
    expect(agent.onStop).toBeUndefined()
    expect(agent.details?.usage).toBeUndefined()
    let process = processes.getSnapshot()[0]!
    expect(process).toMatchObject({
      id: 'process', status: 'running', text: 'Pi · 读取', action: { kind: 'expand' },
      details: {
        title: 'Pi', statusText: '运行中 · 读取',
        description: ['引擎 · Pi', '模式 · work', '子进程 · 2', '检查代码'],
      },
    })
    expect(process.time).toEqual(expect.any(Number))
    expect(process.details?.usage).toBeUndefined()
    expect(process.onStop).toBeTypeOf('function')
    const observedProcessTime = process.time
    const observedAgentTime = agent.time
    engine.subagents[0]!.status = 'waiting'
    engine.tools[0]!.status = 'completed'
    engine.mode = 'plan'
    await vi.advanceTimersByTimeAsync(1000)
    const waiting = agents.getSnapshot()[0]!
    expect(waiting).toMatchObject({ status: 'waiting', time: observedAgentTime, details: { statusText: '等待中' } })
    process = processes.getSnapshot()[0]!
    expect(process).toMatchObject({
      status: 'running', text: 'Pi · 子进程 2', time: observedProcessTime,
      details: {
        statusText: '模型处理中',
        description: ['引擎 · Pi', '模式 · plan', '子进程 · 2', '检查代码'],
      },
    })
    expect(process.onStop).toBeTypeOf('function')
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

const zhT: ProcessTranslate = (key, params) => translateProcess('zh', key, params)
const enT: ProcessTranslate = (key, params) => translateProcess('en', key, params)

it('keeps process dictionaries complete for both languages and namespaced under process.*', () => {
  const zhKeys = Object.keys(processLocales.zh).sort()
  const enKeys = Object.keys(processLocales.en).sort()
  expect(enKeys).toEqual(zhKeys)
  expect(zhKeys.length).toBeGreaterThan(20)
  expect(zhKeys.every(key => key.startsWith('process.'))).toBe(true)
  for (const key of zhKeys as (keyof typeof processLocales.zh)[]) {
    expect(processLocales.zh[key].length).toBeGreaterThan(0)
    expect(processLocales.en[key].length).toBeGreaterThan(0)
  }
  expect(translateProcess('zh', 'process.metric.exitCode', { value: 2 })).toBe('退出码 2')
  expect(translateProcess('en', 'process.metric.exitCode', { value: 2 })).toBe('Exit code 2')
  expect(translateProcess('en', 'process.status.runningTool', { tool: 'npm test' })).toBe('Running · npm test')
})

it('projects subagent metadata, settled-only duration and stable fallback time', () => {
  const engine: EngineProcessStatus = {
    engine: 'codex', engineName: 'Codex CLI', busy: true, children: 4,
    subagents: [
      { id: 'a1', role: 'explorer', status: 'starting', startedAt: 1000, model: 'gpt-5', tokens: 1200 },
      {
        id: 'a2', name: '审阅', role: 'reviewer', model: 'gpt-5', status: 'completed', startedAt: 2000, finishedAt: 5000,
        tokens: 800, background: true, parentId: 'a1', lastActivity: '检查 diff',
      },
      { id: 'a3', name: '失败者', status: 'failed', startedAt: 3000, finishedAt: 3500, durationMs: 9000, tokens: 5 },
      { id: 'a4', status: 'stopped', startedAt: 3000, finishedAt: 4500 },
      { id: 'a5', name: '等待者', status: 'waiting' },
    ],
  }
  const items = subagentActivities(engine, { t: zhT, now: 9999, observedAt: id => id === 'a5' ? 7777 : undefined })
  expect(items.map(item => [item.id, item.text, item.status])).toEqual([
    ['a1', 'explorer', 'running'],
    ['a2', '审阅', 'done'],
    ['a3', '失败者', 'failed'],
    ['a4', 'a4', 'canceled'],
    ['a5', '等待者', 'waiting'],
  ])
  expect(items.map(item => item.time)).toEqual([1000, 2000, 3000, 3000, 7777])
  for (const item of items) {
    expect(item.action).toEqual({ kind: 'expand' })
    expect(item.onStop).toBeUndefined()
    expect(item.details?.title).toBe(item.text)
  }
  expect(items[0]).toMatchObject({
    details: {
      statusText: '启动中 · explorer',
      description: ['引擎 · Codex CLI', '角色 · explorer', '模型 · gpt-5'],
      usage: { tokens: 1200 },
    },
  })
  expect(items[0]!.details?.usage).toEqual({ tokens: 1200 })
  expect(items[1]).toMatchObject({
    details: {
      statusText: '已完成 · reviewer · 后台',
      description: ['引擎 · Codex CLI', '角色 · reviewer', '模型 · gpt-5', '最近活动 · 检查 diff', '来源 · a1', '后台'],
      usage: { tokens: 800, durationMs: 3000 },
    },
  })
  expect(items[2]!.details?.usage).toEqual({ tokens: 5, durationMs: 9000 })
  expect(items[3]!.details?.usage).toEqual({ durationMs: 1500 })
  expect(items[4]).toMatchObject({
    details: { statusText: '等待中', description: ['引擎 · Codex CLI'] },
  })
  expect(items[4]!.details?.usage).toBeUndefined()
  const english = subagentActivities(engine, { t: enT, now: 9999 })[1]!
  expect(english.details).toMatchObject({
    title: '审阅',
    statusText: 'Completed · reviewer · Background',
    description: ['Engine · Codex CLI', 'Role · reviewer', 'Model · gpt-5', 'Last activity · 检查 diff', 'Source · a1', 'Background'],
  })
  expect(subagentActivities({ engine: 'Pi', busy: false, children: 0 })).toEqual([])
})

it('maps every subagent status to the native activity status', () => {
  const statuses: HarnessSubagent['status'][] = ['starting', 'running', 'waiting', 'completed', 'failed', 'stopped']
  const engine: EngineProcessStatus = {
    engine: 'Pi', busy: true, children: 6,
    subagents: statuses.map((status, index) => ({ id: 's' + index, name: 'N' + index, status, startedAt: 100 + index })),
  }
  expect(subagentActivities(engine, { t: zhT }).map(item => [item.status, item.details?.statusText])).toEqual([
    ['running', '启动中'], ['running', '运行中'], ['waiting', '等待中'],
    ['done', '已完成'], ['failed', '失败'], ['canceled', '已停止'],
  ])
})

it('skips catalog-listed subagents, dedupes repeats and navigates known child sessions', () => {
  const engine: EngineProcessStatus = {
    engine: 'codex', engineName: 'Codex', busy: true, children: 0,
    subagents: [
      { id: 'sess-native', name: '原生', status: 'running' },
      { id: 'engine-internal', name: '桥接', status: 'running', sessionId: 'child-b' } as HarnessSubagent,
      { id: 'engine-only', name: '本地', status: 'completed' },
      { id: 'plain', name: '普通', status: 'failed' },
      { id: 'engine-internal-2', name: '重复', status: 'running', sessionId: 'child-b' } as HarnessSubagent,
    ],
  }
  const opened: string[] = []
  const bridge: SubagentBridge = {
    catalogIds: new Set<string>(['sess-native']),
    sessionIds: new Set<string>(['child-b', 'engine-only']),
    open: child => { opened.push(child) },
  }
  const items = subagentActivities(engine, { t: zhT, bridge, now: 5000, observedAt: () => 1 })
  expect(items.map(item => [item.id, item.action?.kind])).toEqual([
    ['engine-internal', 'goto'], ['engine-only', 'goto'], ['plain', 'expand'],
  ])
  const goto = items[0]!.action as { readonly kind: 'goto'; readonly onClick: () => void }
  goto.onClick()
  expect(opened).toEqual(['child-b'])
  // Rows keep their full honest details whether or not they navigate.
  expect(items[2]).toMatchObject({
    text: '普通', status: 'failed', action: { kind: 'expand' },
    details: { statusText: '失败', description: ['引擎 · Codex'] },
  })
  // Without workspace navigation the same rows stay honest expand-only rows.
  const honest = subagentActivities(engine, { t: zhT, bridge: { catalogIds: bridge.catalogIds, sessionIds: bridge.sessionIds, open: undefined } })
  expect(honest.map(item => item.action)).toEqual([{ kind: 'expand' }, { kind: 'expand' }, { kind: 'expand' }])
  // Without a bridge (older host, tests) every engine agent keeps its own row.
  expect(subagentActivities(engine, { t: zhT }).map(item => item.id)).toEqual(['sess-native', 'engine-internal', 'engine-only', 'plain'])
})

it('mirrors the native catalog: covered agents yield, bridged children navigate and list changes re-render', async () => {
  vi.useFakeTimers()
  vi.spyOn(document, 'hidden', 'get').mockReturnValue(false)
  const id = brandString<SessionId>('bridge')
  const lock = createSnapshotStore<{ selection: { provider: string } } | null>({ selection: { provider: 'custom' } })
  const session = {
    ...createSnapshotStore({ running: false }),
    projections: { faceOf: () => lock },
  }
  const engine = {
    engine: 'Codex', engineName: 'Codex', busy: false, children: 0,
    subagents: [{ id: 'child-a', name: '子代理', status: 'running' }],
  }
  const call = vi.fn(async () => ({ ok: true, value: structuredClone(engine) }))
  const opened: string[] = []
  const catalogRow = { id: 'child-a', mode: 'continuable', label: '子代理' }
  const listStore = createSnapshotStore({
    ids: [],
    byId: { 'child-a': { title: '子代理' } },
    phase: 'ready', state: 'idle', error: null,
    projectionsBySession: {
      [String(id)]: { values: { subagentCatalog: [catalogRow] }, state: 'ready', error: null },
    },
  })
  const workspace = { openSession: (target: unknown) => { opened.push(String(target)) } }
  const retention = createSnapshotStore(false)
  const items: SessionPanelActivity[] = []
  const ctx = {
    get: (service: string) => service === 'connection' ? { rpc: { call } } : service === 'uiWorkspace' ? workspace : undefined,
    on: () => () => {},
    slots: { inject: () => {} },
    inject: (_keys: string[], apply: (context: unknown) => void) => apply({
      effect: (run: () => void) => run(),
      sessionPanelActivities: { register: (entry: SessionPanelActivity) => items.push(entry) },
    }),
    sessions: {
      binding: () => retention.getSnapshot() ? { session } : undefined,
      retainInfo: () => retention,
      list: listStore,
    },
  } as unknown as Context
  registerActivities(ctx)
  const agents = items.find(entry => entry.id === 'harness-agents')!.observe(id)
  const listener = vi.fn()
  const stop = agents.subscribe(listener)
  try {
    retention.set(true)
    await vi.advanceTimersByTimeAsync(0)
    expect(call).toHaveBeenCalledOnce()
    // The native Subagents section already lists the catalog entry; ours stays silent.
    expect(agents.getSnapshot()).toEqual([])
    // The catalog projection drops the entry: our single honest goto row appears and navigates.
    listStore.set(current => ({
      ...current,
      projectionsBySession: {
        [String(id)]: { values: { subagentCatalog: [] }, state: 'ready', error: null },
      },
    }))
    expect(listener).toHaveBeenCalled()
    const row = agents.getSnapshot()[0]!
    expect(row).toMatchObject({ id: 'child-a', text: '子代理', status: 'running', details: { title: '子代理' } })
    expect(row.action).toEqual({ kind: 'goto', onClick: expect.any(Function) })
    ;(row.action as { readonly onClick: () => void }).onClick()
    expect(opened).toEqual(['child-a'])
    // The host list losing the session returns the row to an honest expand.
    listStore.set(current => ({ ...current, byId: {} }))
    expect(agents.getSnapshot()[0]!.action).toEqual({ kind: 'expand' })
    expect(opened).toEqual(['child-a'])
  } finally {
    stop()
  }
  expect(vi.getTimerCount()).toBe(0)
})

it('projects the engine process with current-tool text, active-only stop and real usage', () => {
  const stop = vi.fn(async () => true)
  const running: EngineProcessStatus = {
    engine: 'codex', engineName: 'Codex', provider: 'openai', model: 'gpt-5', busy: true, children: 3, mode: 'work',
    plan: ['检查', '  ', '提交'], contextUsed: 12000, contextWindow: 200000, turnTokens: 12345, turnDurationMs: 5000,
    startedAt: 1000, lastActiveAt: 2000,
    tools: [
      { id: 't1', title: '执行', kind: 'execute', status: 'in_progress', summary: 'npm test', startedAt: 100 },
      { id: 't0', title: '读取', kind: 'read', status: 'in_progress', summary: 'a.ts', startedAt: 50 },
    ],
  }
  const active = processActivity(running, { t: zhT, stop, now: 9999 })
  expect(active).toMatchObject({
    id: 'process', status: 'running', text: 'Codex · npm test', time: 1000, action: { kind: 'expand' },
    details: {
      title: 'Codex', statusText: '运行中 · 执行',
      description: ['引擎 · Codex', '模型 · openai/gpt-5', '模式 · work', '子进程 · 3', '上下文 · 12K / 200K', '检查', '提交'],
      usage: { tokens: 12345 },
    },
  })
  expect(active.details?.usage).toEqual({ tokens: 12345 })
  expect(active.onStop).toBe(stop)

  const waitingChildren: EngineProcessStatus = {
    engine: 'codex', engineName: 'Codex', busy: false, children: 2, turnTokens: 4200, turnDurationMs: 6500, lastActiveAt: 9000,
    tools: [{ id: 'done', title: '读取配置', kind: 'read', status: 'completed', startedAt: 100, finishedAt: 200 }],
  }
  const childActive = processActivity(waitingChildren, { t: zhT, stop })
  expect(childActive).toMatchObject({
    status: 'running', text: 'Codex · 子进程 2', time: 9000,
    details: { statusText: '子进程运行中', usage: { tokens: 4200, durationMs: 6500 } },
  })
  expect(childActive.onStop).toBe(stop)

  const idle: EngineProcessStatus = {
    engine: 'codex', engineName: 'Codex', busy: false, children: 0, lastActiveAt: 9000, turnTokens: 500, turnDurationMs: 0,
  }
  const settled = processActivity(idle, { t: zhT, stop })
  expect(settled).toMatchObject({
    status: 'inactive', text: 'Codex', time: 9000,
    details: { statusText: '已就绪 · 上次运行 0ms', usage: { tokens: 500, durationMs: 0 } },
  })
  expect(settled.onStop).toBeUndefined()
  expect('onStop' in settled).toBe(false)

  const bare = processActivity({ engine: 'Pi', busy: false, children: 0 }, { t: zhT, observedAt: () => 4242, now: 9999, stop })
  expect(bare).toMatchObject({
    status: 'inactive', text: 'Pi', time: 4242,
    details: { title: 'Pi', statusText: '已就绪', description: ['引擎 · Pi'] },
  })
  expect(bare.details?.usage).toBeUndefined()
  expect(bare.onStop).toBeUndefined()
  expect('onStop' in bare).toBe(false)
})

it('derives process status text and description only from real fields', () => {
  const modelBusy: EngineProcessStatus = { engine: 'Pi', busy: true, children: 0, turnTokens: 10 }
  expect(processActivity(modelBusy, { t: zhT })).toMatchObject({
    status: 'running', text: 'Pi', details: { statusText: '模型处理中', usage: { tokens: 10 } },
  })
  expect(processActivity(modelBusy, { t: zhT }).details?.description).toEqual(['引擎 · Pi'])

  const pendingTool: EngineProcessStatus = {
    engine: 'Pi', busy: true, children: 0,
    tools: [{ id: 'p', title: '读取配置', status: 'pending' }],
  }
  expect(processActivity(pendingTool, { t: zhT })).toMatchObject({
    text: 'Pi · 读取配置', details: { statusText: '运行中 · 读取配置' },
  })
  const english = processActivity({ ...modelBusy, model: 'm1', contextUsed: 1500 }, { t: enT })
  expect(english.details).toMatchObject({
    statusText: 'Model working',
    description: ['Engine · Pi', 'Model · m1', 'Context · 1.5K'],
  })
  const idleEnglish = processActivity({ engine: 'Pi', busy: false, children: 1 }, { t: enT })
  expect(idleEnglish).toMatchObject({ text: 'Pi · 1 subprocesses', details: { statusText: 'Subprocesses running' } })
})

it('registers hover/details and expanded/content slots for both activity ids with the shared observer', async () => {
  const slots: { name: string; options: Record<string, unknown>; component: unknown }[] = []
  const inject = vi.fn((name: string, run: () => unknown) => { run() })
  const register = vi.fn((options: Record<string, unknown>, component: unknown) => {
    slots.push({ name: options.name as string, options, component })
    return () => {}
  })
  const registered: SessionPanelActivity[] = []
  const ctx = {
    slots: { inject, register },
    get: () => undefined,
    inject: (_keys: string[], apply: (context: unknown) => void) => apply({
      effect: (run: () => void) => run(),
      sessionPanelActivities: { register: (entry: SessionPanelActivity) => { registered.push(entry); return () => {} } },
    }),
  } as unknown as Context
  registerActivities(ctx)
  expect(registered.map(entry => [entry.id, entry.title(), entry.order])).toEqual([
    ['harness-agents', '子智能体', 205], ['harness-process', '后台任务', 305],
  ])
  expect(inject.mock.calls.map(call => call[0])).toEqual([
    'conversation.session.panel.activity.icon',
    'conversation.session.panel.activity.icon',
    'conversation.session.panel.activity.item.details',
    'conversation.session.panel.activity.item.details',
    'conversation.session.panel.activity.item.content',
    'conversation.session.panel.activity.item.content',
  ])
  expect(slots.map(slot => [slot.name, slot.options.key, slot.options.locale ?? null])).toEqual([
    ['conversation.session.panel.activity.icon', 'harness-agents', null],
    ['conversation.session.panel.activity.icon', 'harness-process', null],
    ['conversation.session.panel.activity.item.details', 'harness-process', 'harness'],
    ['conversation.session.panel.activity.item.details', 'subagents', 'harness'],
    ['conversation.session.panel.activity.item.content', 'harness-agents', 'harness'],
    ['conversation.session.panel.activity.item.content', 'harness-process', 'harness'],
  ])
  const detailComponents = slots.filter(slot => slot.name === 'conversation.session.panel.activity.item.details')
  expect(detailComponents.map(slot => slot.component)).toEqual([ProcessHoverDetails, SubagentCatalogEnrichment])
  const contentComponents = slots.filter(slot => slot.name === 'conversation.session.panel.activity.item.content')
  expect(contentComponents.map(slot => slot.component)).toEqual([SubagentDetailsPanel, ProcessDetailsPanel])
  for (const slot of [...detailComponents, ...contentComponents]) {
    expect(typeof slot.options.inject).toBe('function')
    const injected = (slot.options.inject as () => { observe: (id: SessionId) => { getSnapshot: () => ProcessSnapshot; subscribe: (listener: () => void) => () => void } })()
    const source = injected.observe(brandString<SessionId>('panel'))
    expect(source.getSnapshot()).toEqual(idle)
    expect(typeof source.subscribe).toBe('function')
    expect(typeof source.refresh).toBe('function')
  }
})

it('leaves the Environment section to the native panel and registers no environment rows of its own', () => {
  const injectedNames: string[] = []
  const ctx = {
    slots: { inject: (name: string) => { injectedNames.push(name) }, register: () => () => {} },
    get: () => undefined,
    inject: (_keys: string[], apply: (context: unknown) => void) => apply({
      effect: (run: () => void) => run(),
      sessionPanelActivities: { register: () => () => {} },
    }),
  } as unknown as Context
  registerActivities(ctx)
  expect(injectedNames).not.toContain('conversation.session.panel.environment.row')
  expect(injectedNames).not.toContain('conversation.session.panel.section')
})
