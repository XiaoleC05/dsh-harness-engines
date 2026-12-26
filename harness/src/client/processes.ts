/** 外部引擎只报告自己的活动，原生任务由 DSH 管理。 */
import { createElement } from 'react'
import type { Context } from '@deepseek-ai/cordis'
import type { ConnectionHandle } from '@deepseek-ai/dsh-client-connection/client'
import { IconAgentsOutlineRegular, IconTerminalOutlineRegular } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { SessionPanelActivity, SessionPanelActivityItem, SessionPanelActivityItemDetails, SessionPanelActivityItemUsage } from '@deepseek-ai/dsh-client-ui-session-panel/client'
import { SETTINGS_CHANNEL, type EngineProcessStatus, type HarnessSubagent } from '../preferences.ts'
import { createSnapshotStore, type ObservableSnapshot } from '@deepseek-ai/dsh-client-store'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { activeEngine, engineChoices, NATIVE_ENGINE_ID } from './route.ts'
import type {} from './projections.ts'
import { NS } from './locales.ts'
import { ProcessDetailsPanel, ProcessHoverDetails, SubagentDetailsPanel, SubagentHoverDetails, type ProcessDetailsInjected } from './process-details.tsx'
import {
  agentDescription, agentStatusText, agentTitle, agentUsage, clean, currentProcessTool, PROCESS_ITEM_ID, processDescription, processEngineLabel,
  processStatusText, realNumber, toolTitle, validTime,
} from './process-details-model.ts'
import { translateProcessZh, type ProcessTranslate } from './process-locales.ts'

/** Lifecycle of the external process reading. */
export type ProcessStatus = 'idle' | 'loading' | 'ready' | 'error'

export interface ProcessSnapshot {
  /** Last valid engine status; kept while a refresh is failing. */
  readonly engine: EngineProcessStatus | null
  /** idle: no external binding; loading: first read; ready: last read succeeded; error: last read failed. */
  readonly status: ProcessStatus
  /** Latest read failure while status is 'error'. */
  readonly error: string | null
  /** Time the last accepted snapshot changed, or null before the first success. */
  readonly updatedAt: number | null
  /** Whether another automatic retry is scheduled after a failed read. */
  readonly retrying: boolean
}

export interface ProcessSource extends ObservableSnapshot<ProcessSnapshot> {
  /** Retry an immediate read and renew the bounded auto-retry budget. */
  refresh(): void
}

/** Delays after consecutive failed reads; no further automatic attempt follows the last one. */
export const PROCESS_RETRY_DELAYS = [1000, 2000, 4000] as const
const POLL_BUSY_MS = 1000
const POLL_IDLE_MS = 5000

const empty: ProcessSnapshot = { engine: null, status: 'idle', error: null, updatedAt: null, retrying: false }
type Monitors = Map<SessionId, ReturnType<typeof monitor>>
const active = new WeakMap<Context, Monitors>()

/** 一个会话只需要一个轮询。 */
export function observeProcesses(ctx: Context, sessionId: SessionId): ProcessSource {
  const sessions: Monitors = active.get(ctx) ?? new Map()
  active.set(ctx, sessions)
  return {
    getSnapshot: () => sessions.get(sessionId)?.state.getSnapshot() ?? empty,
    subscribe(listener) {
      const source = sessions.get(sessionId) ?? monitor(ctx, sessionId)
      if (source.users === 0) sessions.set(sessionId, source)
      source.users++
      const unsubscribe = source.state.subscribe(listener)
      let disposed = false
      return () => {
        if (disposed) return
        disposed = true
        unsubscribe()
        if (--source.users === 0) {
          sessions.delete(sessionId)
          source.stop()
        }
      }
    },
    refresh() {
      sessions.get(sessionId)?.wake()
    },
  }
}

function activeSubagent({ status }: HarnessSubagent): boolean {
  return status === 'starting' || status === 'running' || status === 'waiting'
}

/** Whether an engine process is actively working for its Session. */
export function isProcessBusy(engine: EngineProcessStatus): boolean {
  return engine.busy || engine.children > 0 || (engine.subagents?.some(activeSubagent) ?? false)
}

function failureText(value: unknown): string {
  if (typeof value === 'object' && value !== null) {
    const message: unknown = Reflect.get(value, 'message')
    if (typeof message === 'string' && message.length > 0) return message
    const code: unknown = Reflect.get(value, 'code')
    if (typeof code === 'string' && code.length > 0) return code
  }
  return 'unavailable'
}

function monitor(ctx: Context, sessionId: SessionId) {
  const state = createSnapshotStore<ProcessSnapshot>(empty)
  const connection = ctx.get('connection') as ConnectionHandle
  const controller = new AbortController()
  let timer: ReturnType<typeof setTimeout> | undefined
  let pending = false
  let requested = false
  let running = false
  let bound = false
  let failures = 0
  const clearTimer = (): void => {
    if (timer === undefined) return
    clearTimeout(timer)
    timer = undefined
  }
  const schedule = (delay: number): void => {
    clearTimer()
    timer = setTimeout(() => { timer = undefined; void poll() }, delay)
  }
  const reset = (): void => {
    clearTimer()
    failures = 0
    requested = false
    if (state.getSnapshot() !== empty) state.set(empty)
  }
  const poll = async (): Promise<void> => {
    if (controller.signal.aborted) return
    clearTimer()
    if (!bound) {
      reset()
      return
    }
    if (pending) {
      requested = true
      return
    }
    if (document.hidden) return
    pending = true
    const first = state.getSnapshot()
    if (first.status === 'idle') state.set({ ...first, status: 'loading' })
    let engine: EngineProcessStatus | null = first.engine
    let failure: string | null = null
    try {
      const result = await connection.rpc.call(SETTINGS_CHANNEL, 'processes', sessionId, controller.signal)
      if (result.ok) engine = (result.value as EngineProcessStatus | null) ?? null
      else failure = failureText(result.error)
    } catch (error) {
      failure = error instanceof Error ? error.message : String(error)
    }
    pending = false
    if (controller.signal.aborted || !bound) return
    const before = state.getSnapshot()
    if (failure === null) {
      failures = 0
      const unchanged = before.status === 'ready' && before.error === null && !before.retrying
        && JSON.stringify(before.engine) === JSON.stringify(engine)
      if (!unchanged) {
        state.set({ engine, status: 'ready', error: null, updatedAt: Date.now(), retrying: false })
      }
    } else {
      failures += 1
      state.set({
        engine: before.engine,
        status: 'error',
        error: failure,
        updatedAt: before.updatedAt,
        retrying: failures <= PROCESS_RETRY_DELAYS.length,
      })
    }
    if (requested) {
      requested = false
      failures = 0
      schedule(0)
      return
    }
    if (document.hidden) return
    const current = state.getSnapshot()
    if (current.status === 'error') {
      if (current.retrying) {
        schedule(PROCESS_RETRY_DELAYS[Math.min(failures - 1, PROCESS_RETRY_DELAYS.length - 1)] ?? POLL_BUSY_MS)
      }
      return
    }
    if (current.engine !== null || running) {
      schedule(running || (current.engine !== null && isProcessBusy(current.engine)) ? POLL_BUSY_MS : POLL_IDLE_MS)
    }
  }
  const wake = (): void => {
    if (controller.signal.aborted) return
    clearTimer()
    failures = 0
    if (pending) {
      requested = true
      return
    }
    requested = false
    void poll()
  }
  const onVisibility = (): void => {
    if (document.hidden) {
      clearTimer()
      return
    }
    wake()
  }
  let offSession: (() => void) | undefined
  let offLock: (() => void) | undefined
  let offRoster: (() => void) | undefined
  const bind = (): void => {
    offSession?.()
    offLock?.()
    offRoster?.()
    const session = ctx.sessions.binding(sessionId)?.session
    const lock = session?.projections.faceOf('modelSelectionLock')
    const roster = session?.projections.faceOf('harnessEngines')
    const observesExternal = (): boolean => {
      const value = lock?.getSnapshot() as { selection?: { provider: string } } | null | undefined
      const provider = value?.selection?.provider
      if (!provider) return false
      // 旧会话的引擎名单可能尚未包含新增的 ACP。
      const selected = activeEngine(engineChoices(roster?.getSnapshot()) ?? [], provider)
      return selected === undefined || selected.id !== NATIVE_ENGINE_ID
    }
    const update = (): void => {
      const nextRunning = !!session?.getSnapshot().running
      const nextBound = observesExternal()
      if (running === nextRunning && bound === nextBound) return
      running = nextRunning
      bound = nextBound
      if (!bound) {
        reset()
        return
      }
      wake()
    }
    offSession = session?.subscribe(update)
    offLock = lock?.subscribe(update)
    offRoster = roster?.subscribe(update)
    running = !!session?.getSnapshot().running
    bound = observesExternal()
    if (bound) wake()
    else reset()
  }
  // 面板可能先于会话数据挂载。
  const offRetention = ctx.sessions.retainInfo?.(sessionId).subscribe(bind)
  const offReconnect = ctx.on('connection/reset', bind)
  document.addEventListener('visibilitychange', onVisibility)
  bind()
  const stop = (): void => {
    controller.abort()
    clearTimer()
    document.removeEventListener('visibilitychange', onVisibility)
    offSession?.()
    offLock?.()
    offRoster?.()
    offRetention?.()
    offReconnect()
  }
  return { state, stop, users: 0, wake }
}

const agentStatus = {
  starting: 'running', running: 'running', waiting: 'waiting', completed: 'done', failed: 'failed', stopped: 'canceled',
} as const

/** Inputs shared by the pure activity builders; tests and the observer supply their own clock/translator. */
export interface ActivityProjectionOptions {
  /** Localized copy; defaults to the Chinese process dictionary. */
  readonly t?: ProcessTranslate
  /** Clock fallback when neither the engine nor the observation supplied a timestamp. */
  readonly now?: number
  /** First-observation timestamp for an item, kept stable across snapshots by the observer. */
  readonly observedAt?: (id: string) => number | undefined
  /** Stop callback attached only while the process is active. */
  readonly stop?: () => Promise<boolean>
}

/** Project the engine's subagents into native session-panel activity items. */
export function subagentActivities(engine: EngineProcessStatus, options: ActivityProjectionOptions = {}): SessionPanelActivityItem[] {
  const t = options.t ?? translateProcessZh
  const now = options.now ?? Date.now()
  return (engine.subagents ?? []).map((agent): SessionPanelActivityItem => {
    const text = agentTitle(agent)
    const time = validTime(agent.startedAt) ?? validTime(agent.finishedAt) ?? options.observedAt?.(agent.id) ?? now
    const usage = agentUsage(agent)
    const details: SessionPanelActivityItemDetails = {
      title: text,
      statusText: agentStatusText(agent, t),
      description: agentDescription(engine, agent, t),
      ...(usage === undefined ? {} : { usage }),
    }
    return {
      id: agent.id,
      text,
      status: agentStatus[agent.status],
      time,
      action: { kind: 'expand' },
      details,
    }
  })
}

/** Project the engine process into its single native session-panel activity item. */
export function processActivity(engine: EngineProcessStatus, options: ActivityProjectionOptions = {}): SessionPanelActivityItem {
  const t = options.t ?? translateProcessZh
  const now = options.now ?? Date.now()
  const name = processEngineLabel(engine)
  const current = currentProcessTool(engine)
  const active = engine.busy || engine.children > 0
  const suffix = engine.busy && current !== undefined
    ? ` · ${clean(current.summary) ?? toolTitle(current)}`
    : engine.children > 0 ? ` · ${t('process.text.children', { n: engine.children })}` : ''
  const time = validTime(engine.startedAt) ?? validTime(engine.lastActiveAt) ?? options.observedAt?.(PROCESS_ITEM_ID) ?? now
  const tokens = realNumber(engine.turnTokens)
  const durationMs = engine.busy ? undefined : realNumber(engine.turnDurationMs)
  const usage: SessionPanelActivityItemUsage = {
    ...(tokens === undefined ? {} : { tokens }),
    ...(durationMs === undefined ? {} : { durationMs }),
  }
  const details: SessionPanelActivityItemDetails = {
    title: name,
    statusText: processStatusText(engine, t),
    description: processDescription(engine, t),
    ...(tokens === undefined && durationMs === undefined ? {} : { usage }),
  }
  return {
    id: PROCESS_ITEM_ID,
    text: name + suffix,
    status: active ? 'running' : 'inactive',
    time,
    action: { kind: 'expand' },
    details,
    ...(active && options.stop !== undefined ? { onStop: options.stop } : {}),
  }
}

type ActivityRows = (
  engine: EngineProcessStatus,
  stop: () => Promise<boolean>,
  t: ProcessTranslate,
  observedAt: (id: string) => number,
) => readonly SessionPanelActivityItem[]

interface ActivityLocale {
  bind?(namespace: string): (key: string, params?: Record<string, unknown>) => string
  getSnapshot?(): { readonly revision?: number } | undefined
}

function readLocale(ctx: Context): ActivityLocale | undefined {
  try {
    return ctx.get('locale') as ActivityLocale | undefined
  } catch {
    return undefined
  }
}

function observeActivity(ctx: Context, rows: ActivityRows): SessionPanelActivity['observe'] {
  return sessionId => {
    const source = observeProcesses(ctx, sessionId)
    const stop = async () => {
      const connection = ctx.get('connection') as ConnectionHandle
      return (await connection.rpc.call(SETTINGS_CHANNEL, 'stop', sessionId)).ok
    }
    let previous: EngineProcessStatus | null = null
    let previousRevision: number | undefined
    let revisionInitialized = false
    let items: readonly SessionPanelActivityItem[] = []
    const firstSeen = new Map<string, number>()
    const observedAt = (id: string): number => {
      let at = firstSeen.get(id)
      if (at === undefined) {
        at = Date.now()
        firstSeen.set(id, at)
      }
      return at
    }
    const translator = (): ProcessTranslate => {
      const locale = readLocale(ctx)
      const bound = locale?.bind?.(NS)
      return typeof bound === 'function' ? (key, params) => bound(key, params) : translateProcessZh
    }
    const revision = (): number | undefined => {
      try {
        return readLocale(ctx)?.getSnapshot?.()?.revision
      } catch {
        return undefined
      }
    }
    return {
      subscribe: source.subscribe,
      getSnapshot() {
        const { engine } = source.getSnapshot()
        const nextRevision = revision()
        if (engine !== previous || !revisionInitialized || nextRevision !== previousRevision) {
          previous = engine
          previousRevision = nextRevision
          revisionInitialized = true
          items = engine ? rows(engine, stop, translator(), observedAt) : []
        }
        return items
      },
    }
  }
}

export function registerActivities(ctx: Context): void {
  const activities: SessionPanelActivity[] = [
    {
      // Mirror the native 子智能体 and 后台任务 sections; raw tool calls stay in the transcript.
      id: 'harness-agents', title: () => '子智能体', order: 205,
      observe: observeActivity(ctx, (engine, _stop, t, observedAt) => subagentActivities(engine, { t, observedAt })),
    },
    {
      id: 'harness-process', title: () => '后台任务', order: 305, uncounted: true,
      observe: observeActivity(ctx, (engine, stop, t, observedAt) => [processActivity(engine, { t, observedAt, stop })]),
    },
  ]
  ctx.inject(['sessionPanelActivities'], child => {
    for (const activity of activities) {
      child.effect(() => child.sessionPanelActivities.register(activity), activity.id)
    }
  })
  for (const activity of activities) {
    const icon = activity.id === 'harness-agents' ? IconAgentsOutlineRegular : IconTerminalOutlineRegular
    ctx.slots.inject('conversation.session.panel.activity.icon', () => ctx.slots.register({
      name: 'conversation.session.panel.activity.icon',
      key: activity.id,
    }, () => createElement(icon, { size: 16 })))
  }
  const injectDetails = (): ProcessDetailsInjected => ({ observe: sessionId => observeProcesses(ctx, sessionId) })
  ctx.slots.inject('conversation.session.panel.activity.item.details', () => ctx.slots.register({
    name: 'conversation.session.panel.activity.item.details', key: 'harness-agents', locale: NS, inject: injectDetails,
  }, SubagentHoverDetails))
  ctx.slots.inject('conversation.session.panel.activity.item.details', () => ctx.slots.register({
    name: 'conversation.session.panel.activity.item.details', key: 'harness-process', locale: NS, inject: injectDetails,
  }, ProcessHoverDetails))
  ctx.slots.inject('conversation.session.panel.activity.item.content', () => ctx.slots.register({
    name: 'conversation.session.panel.activity.item.content', key: 'harness-agents', locale: NS, inject: injectDetails,
  }, SubagentDetailsPanel))
  ctx.slots.inject('conversation.session.panel.activity.item.content', () => ctx.slots.register({
    name: 'conversation.session.panel.activity.item.content', key: 'harness-process', locale: NS, inject: injectDetails,
  }, ProcessDetailsPanel))
}
