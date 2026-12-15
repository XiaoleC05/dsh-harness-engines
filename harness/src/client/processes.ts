/** 外部引擎只报告自己的活动，原生任务由 DSH 管理。 */
import { createElement } from 'react'
import type { Context } from '@deepseek-ai/cordis'
import type { ConnectionHandle } from '@deepseek-ai/dsh-client-connection/client'
import { IconAgentsOutlineRegular, IconTerminalOutlineRegular } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { SessionPanelActivity, SessionPanelActivityItem } from '@deepseek-ai/dsh-client-ui-session-panel/client'
import { SETTINGS_CHANNEL, type EngineProcessStatus, type HarnessSubagent } from '../preferences.ts'
import { createSnapshotStore, type ObservableSnapshot } from '@deepseek-ai/dsh-client-store'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { activeEngine, engineChoices, NATIVE_ENGINE_ID } from './route.ts'
import type {} from './projections.ts'

export interface ProcessSnapshot {
  readonly engine: EngineProcessStatus | null
}

const empty: ProcessSnapshot = { engine: null }
type Monitors = Map<SessionId, ReturnType<typeof monitor>>
const active = new WeakMap<Context, Monitors>()

/** 一个会话只需要一个轮询。 */
export function observeProcesses(ctx: Context, sessionId: SessionId): ObservableSnapshot<ProcessSnapshot> {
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
  }
}

function activeSubagent({ status }: HarnessSubagent): boolean {
  return status === 'starting' || status === 'running' || status === 'waiting'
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
  const poll = async (): Promise<void> => {
    if (controller.signal.aborted) return
    clearTimeout(timer)
    if (!bound && state.getSnapshot().engine) state.set(empty)
    if (pending) {
      requested = true
      return
    }
    if (document.hidden || !bound) return
    pending = true
    let engine: EngineProcessStatus | null = null
    try {
      const result = await connection.rpc.call(SETTINGS_CHANNEL, 'processes', sessionId, controller.signal)
      if (result.ok) engine = result.value as EngineProcessStatus | null
    } catch {
      // 断线后清除旧状态。
    }
    pending = false
    if (controller.signal.aborted) return
    if (requested) {
      requested = false
      refresh()
      return
    }
    if (JSON.stringify(state.getSnapshot().engine) !== JSON.stringify(engine)) state.set({ engine })
    if (engine || running) {
      const busy = running || engine?.busy || engine?.children || engine?.subagents?.some(activeSubagent)
      timer = setTimeout(refresh, busy ? 1000 : 5000)
    }
  }
  const refresh = (): void => { void poll() }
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
      refresh()
    }
    offSession = session?.subscribe(update)
    offLock = lock?.subscribe(update)
    offRoster = roster?.subscribe(update)
    running = !!session?.getSnapshot().running
    bound = observesExternal()
    refresh()
  }
  // 面板可能先于会话数据挂载。
  const offRetention = ctx.sessions.retainInfo?.(sessionId).subscribe(bind)
  const offReconnect = ctx.on('connection/reset', bind)
  document.addEventListener('visibilitychange', refresh)
  bind()
  const stop = (): void => {
    controller.abort()
    document.removeEventListener('visibilitychange', refresh)
    offSession?.()
    offLock?.()
    offRoster?.()
    offRetention?.()
    offReconnect()
    clearTimeout(timer)
  }
  return { state, stop, users: 0 }
}

const agentStatus = {
  starting: 'running', running: 'running', waiting: 'waiting', completed: 'done', failed: 'failed', stopped: 'canceled',
} as const

type ActivityRows = (engine: EngineProcessStatus, stop: () => Promise<boolean>) => readonly SessionPanelActivityItem[]

function observeActivity(ctx: Context, rows: ActivityRows): SessionPanelActivity['observe'] {
  return sessionId => {
    const source = observeProcesses(ctx, sessionId)
    const stop = async () => {
      const connection = ctx.get('connection') as ConnectionHandle
      return (await connection.rpc.call(SETTINGS_CHANNEL, 'stop', sessionId)).ok
    }
    let previous: EngineProcessStatus | null = null
    let items: readonly SessionPanelActivityItem[] = []
    return {
      subscribe: source.subscribe,
      getSnapshot() {
        const { engine } = source.getSnapshot()
        if (engine !== previous) {
          previous = engine
          items = engine ? rows(engine, stop) : []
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
      observe: observeActivity(ctx, engine => (engine.subagents ?? []).map(agent => ({
        id: agent.id, text: agent.name || agent.id, status: agentStatus[agent.status],
        details: { description: [engine.engine] },
      }))),
    },
    {
      id: 'harness-process', title: () => '后台任务', order: 305, uncounted: true,
      observe: observeActivity(ctx, (engine, stop) => [{
        id: 'process', text: engine.engine + (engine.children ? ' · 子进程 ' + engine.children : ''),
        status: engine.busy || engine.children ? 'running' : 'inactive',
        details: {
          description: [
            ...(engine.mode ? ['模式 · ' + engine.mode] : []),
            ...(engine.plan ?? []),
          ],
        },
        onStop: stop,
      }]),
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
}
