/** Session activity. Command lines, process environments and task output stay out of the header. */
import type { Context } from '@deepseek-ai/cordis'
import type { ConnectionHandle } from '@deepseek-ai/dsh-client-connection/client'
import { SETTINGS_CHANNEL, type EngineProcessStatus, type HarnessSubagent } from '../preferences.ts'
import { createSnapshotStore, type ObservableSnapshot } from '@deepseek-ai/dsh-client-store'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { SessionModelSelectionLock } from '@deepseek-ai/dsh-api-remotes/client'
import { activeEngine, engineChoices, NATIVE_ENGINE_ID } from './route.ts'
import type {} from './projections.ts'

export interface ProcessSnapshot {
  readonly engine: EngineProcessStatus | null
  readonly jobs: number
}

/** Optional host service. Older installations may not include the jobs controller. */
interface Jobs {
  watchRows(sessionId: SessionId): () => void
  state: ObservableSnapshot<{
    rows: Record<string, readonly { owner?: string; status: string }[]>
  }>
}

const empty: ProcessSnapshot = { engine: null, jobs: 0 }
type Monitors = Map<SessionId, ReturnType<typeof monitor>>
const active = new WeakMap<Context, Monitors>()

/** The header and composer share one job stream and polling loop while either is mounted. */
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

export function activeSubagent({ status }: { status: HarnessSubagent['status'] | 'idle' }): boolean {
  return status === 'starting' || status === 'running' || status === 'waiting'
}

function sameAgents(a: readonly HarnessSubagent[] = [], b: readonly HarnessSubagent[] = []): boolean {
  return a.length === b.length && a.every(({ id, name, status }, i) =>
    id === b[i]?.id && name === b[i]?.name && status === b[i]?.status)
}

function monitor(ctx: Context, sessionId: SessionId) {
  const state = createSnapshotStore<ProcessSnapshot>(empty)
  const connection = ctx.get('connection') as ConnectionHandle
  const jobs: Jobs | undefined = ctx.get('jobs')
  const updateJobs = (): void => {
    const rows = jobs?.state.getSnapshot().rows[sessionId] ?? []
    const count = rows.filter(row => row.owner === sessionId && (row.status === 'running' || row.status === 'stopping')).length
    if (state.getSnapshot().jobs !== count) state.set({ ...state.getSnapshot(), jobs: count })
  }
  const unwatch = jobs?.watchRows(sessionId)
  const off = jobs?.state.subscribe(updateJobs)
  updateJobs()
  const session = ctx.sessions.binding(sessionId)?.session
  const lock = session?.projections.faceOf('modelSelectionLock')
  const roster = session?.projections.faceOf('harnessEngines')
  const controller = new AbortController()
  let timer: ReturnType<typeof setTimeout> | undefined
  let pending = false
  let requested = false
  let running = session?.getSnapshot().running
  const poll = async (): Promise<void> => {
    if (controller.signal.aborted) return
    if (pending) {
      requested = true
      return
    }
    clearTimeout(timer)
    if (document.hidden || session === undefined) return
    const engines = engineChoices(roster?.getSnapshot())
    const provider = (lock?.getSnapshot() as SessionModelSelectionLock | null | undefined)?.selection.provider
    if (engines === undefined || provider === undefined || activeEngine(engines, provider)?.id === NATIVE_ENGINE_ID) return
    pending = true
    let engine: EngineProcessStatus | null = null
    try {
      const result = await connection.rpc.call(SETTINGS_CHANNEL, 'processes', sessionId, controller.signal)
      if (result.ok) engine = result.value as EngineProcessStatus | null
    } catch {
      // A disconnected host must not leave stale child counts in the header.
    }
    pending = false
    if (controller.signal.aborted) return
    if (requested) {
      requested = false
      refresh()
      return
    }
    const previous = state.getSnapshot().engine
    if (previous?.engine !== engine?.engine || previous?.busy !== engine?.busy
      || previous?.children !== engine?.children || previous?.contextWindow !== engine?.contextWindow
      || previous?.contextUsed !== engine?.contextUsed || !sameAgents(previous?.subagents, engine?.subagents)) {
      state.set({ ...state.getSnapshot(), engine })
    }
    // A released engine cannot acquire new children before another turn starts.
    if (running || engine !== null) {
      const active = running || engine?.children || engine?.subagents?.some(activeSubagent)
      timer = setTimeout(refresh, active ? 1000 : 5000)
    }
  }
  const refresh = (): void => { void poll() }
  const onLock = lock?.subscribe(refresh)
  const onRoster = roster?.subscribe(refresh)
  const onReconnect = ctx.on('connection/reset', refresh)
  const onRunning = session?.subscribe(() => {
    const next = session.getSnapshot().running
    if (next === running) return
    running = next
    refresh()
  })
  document.addEventListener('visibilitychange', refresh)
  refresh()
  const stop = (): void => {
    controller.abort()
    document.removeEventListener('visibilitychange', refresh)
    onRunning?.()
    onLock?.()
    onRoster?.()
    onReconnect()
    clearTimeout(timer)
    off?.()
    unwatch?.()
  }
  return { state, stop, users: 0 }
}
