import type { Context } from '@deepseek-ai/cordis'
import type { ModelDirectory, ModelDirectoryState } from '@deepseek-ai/dsh-client-ui-model-selection/client'
import type { ObservableSnapshot } from '@deepseek-ai/dsh-client-store'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { visibleProviderIds, type EngineChoice, type RouteSelection } from './route.ts'
import type {} from './projections.ts'

type CatalogScope = {
  visibleProviders(sessionId: SessionId, selection: RouteSelection | null, groups: readonly { id: string }[]): readonly string[] | null
  watch(sessionId: SessionId, change: () => void): () => void
}

export function registerCatalogScope(
  ctx: Context,
  roster: (sessionId: SessionId) => readonly EngineChoice[] | undefined,
  scope: CatalogScope,
): void {
  ctx.inject(['modelDirectories'], child => {
    const service = child.modelDirectories as typeof child.modelDirectories & {
      registerCatalogScope?: (scope: CatalogScope) => () => void
    }
    child.effect(() => {
      if (typeof service.registerCatalogScope === 'function') return service.registerCatalogScope(scope)
      const original = service.directoryFor
      const wrappers = new WeakMap<ModelDirectory, ModelDirectory>()
      service.directoryFor = function (sessionId) {
        const directory = original.call(this, sessionId)
        const prior = wrappers.get(directory)
        if (prior) return prior
        const lock = () => ctx.sessions.binding(sessionId)?.session.projections.faceOf('modelSelectionLock') as
          ObservableSnapshot<{ selection: ModelDirectoryState['current'] } | null> | undefined
        const source = directory.store
        let previous: ModelDirectoryState | undefined
        let key = ''
        let snapshot: ModelDirectoryState
        const getSnapshot = (): ModelDirectoryState => {
          const state = source.getSnapshot()
          const selected = lock()?.getSnapshot()?.selection
          const ids = visibleProviderIds(roster(sessionId), state.current?.provider, state.groups)
          const next = JSON.stringify([selected ?? null, ids])
          if (previous === state && next === key) return snapshot
          previous = state
          key = next
          if (!selected) {
            snapshot = ids ? { ...state, groups: state.groups.filter(group => ids.includes(group.id)) } : state
            return snapshot
          }
          const group = state.groups.find(row => row.id === selected.provider)
          const model = group?.models.find(row => row.id === selected.model)
          const reasoning = model?.reasoning
          const effort = selected.reasoningEffort ?? reasoning?.defaultEffort
          const label = reasoning?.efforts.find(row => row.id === effort)?.name ?? effort
          const { reasoning: _reasoning, ...selectedModel } = model ?? { id: selected.model, name: selected.model }
          snapshot = {
            ...state, current: selected, groups: group ? [{ ...group, models: [selectedModel] }] : [],
            ...label === undefined ? {} : { retainedEffort: label },
            failures: [], pending: null, status: 'ready',
          }
          return snapshot
        }
        const store = {
          ...source, getSnapshot,
          subscribe(change: () => void) {
            const disposers = [source.subscribe(change), lock()?.subscribe(change), scope.watch(sessionId, change)]
            return () => { for (const dispose of disposers) dispose?.() }
          },
        }
        // 旧版菜单没有锁定投影。
        const wrapper = new Proxy(directory, {
          get(target, property) {
            if (property === 'store') return store
            if (property === 'load') return async () => { await target.load(); return getSnapshot() }
            if (property === 'select') return (selection: RouteSelection) => {
              if (lock()?.getSnapshot()?.selection) {
                return Promise.resolve({ ok: false, error: {
                  code: 'session/model-locked', message: '当前会话已锁定。请带历史新建会话来切换。', details: {},
                } })
              }
              return target.select(selection as Parameters<ModelDirectory['select']>[0])
            }
            const value: unknown = Reflect.get(target, property)
            return typeof value === 'function' ? value.bind(target) : value
          },
        })
        wrappers.set(directory, wrapper)
        return wrapper
      }
      return () => { service.directoryFor = original }
    }, 'harness: model catalog')
  })
}
