/**
 * Browser half of the harness plugin: composer engine row, session header chip,
 * and the root-scoped global engine console.
 */
import type { Context } from '@deepseek-ai/cordis'
import type { ConnectionHandle } from '@deepseek-ai/dsh-client-connection/client'
import { SETTINGS_CHANNEL, type EngineActions, type EngineDocument } from '../preferences.ts'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'
import type {} from '@deepseek-ai/dsh-client-ui-layout/client'
import type {} from '@deepseek-ai/dsh-client-ui-model-selection/client'
import type {} from '@deepseek-ai/dsh-client-ui-plugin-manager/client'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-client-ui-session/client'
import type {} from '@deepseek-ai/dsh-client-ui-session-panel/client'
import type {} from '@deepseek-ai/dsh-client-ui-sidebar/client'
import type {} from '@deepseek-ai/dsh-client-ui-slots/client'
import type {} from '@deepseek-ai/dsh-api-session-controller/client'
import type {} from '@deepseek-ai/dsh-api-remotes/client'
import { createSnapshotStore, type ObservableSnapshot } from '@deepseek-ai/dsh-client-store'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { EnginePane, EngineRow, type EnginePaneInjected } from './EngineMenu.tsx'
import { EngineCenter, type EngineCenterInjected } from './EngineCenter.tsx'
import { EnginePanelBody, EnginePanelFrame, EnginePanelIcon, PANEL_ID, type EnginePanelInjected } from './EnginePanel.tsx'
import { CollaborationToggle, type CollaborationToggleInjected } from './CollaborationToggle.tsx'
import { SessionRouteLabel, type SessionStatusInjected } from './SessionRouteLabel.tsx'
import { registerActivities } from './processes.ts'
import { registerExternalToolView } from './register-tool-view.ts'
import { registerContextReadings } from './context.ts'
import { makeOperationsRequest } from './operation-request.ts'
import { registerCatalogScope } from './catalog-scope.ts'
import { en, NS, zh } from './locales.ts'
import type {} from './panel-slots.ts'
import {
  engineChoices, mergeEngineChoices, visibleProviderIds,
  type HostRouteState, type ModelCatalogSnapshot, type RouteSelection,
} from './route.ts'

/** Client services required to mount the engine row and header. */
export const inject = [
  'slots',
  'connection',
  'layout',
  'locale',
  'remote',
  'remote:session',
  'remote:models',
  'remote:subagents',
  'remote:agentTeams',
  'sessions',
]

const EMPTY_HOST_ROUTE: HostRouteState = {}
const EMPTY_HOST_ROUTE_FACE: ObservableSnapshot<HostRouteState> = {
  getSnapshot: () => EMPTY_HOST_ROUTE,
  subscribe: () => () => {},
}

/**
 * Register the engine row, its list, and the session header chip.
 * @param ctx - client root context.
 */
export function apply(ctx: Context): void {
  ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'harness: dictionaries')
  const catalog = createSnapshotStore<ModelCatalogSnapshot | null>(null)
  const connection = ctx.get('connection') as ConnectionHandle
  const request = async (method: string, data: unknown = null, signal?: AbortSignal) => {
    const result = await connection.rpc.call(SETTINGS_CHANNEL, method, data, signal)
    if (!result.ok) throw new Error(result.error.code)
    return result.value
  }
  let generation = 0
  const refresh = (): void => {
    const current = ++generation
    void Promise.all([ctx.remote.models.catalog(), request('roster').catch(() => undefined)]).then(([response, roster]) => {
      if (current !== generation || !response.ok) return
      const engines = engineChoices(roster) ?? catalog.getSnapshot()?.engines
      catalog.set({ ...response.value, ...engines === undefined ? {} : { engines } })
    }, (error: unknown) => {
      // A disconnected catalog leaves names as ids until the next models update.
      void error
    })
  }
  const actions: EngineActions = {
    request: makeOperationsRequest(ctx, async (method, data, signal) => {
      const result = await request(method, data, signal)
      if (method === 'add-engine' || method === 'remove-engine' || method === 'provider') refresh()
      return result
    }),
    load: async () => await request('load') as EngineDocument,
    save: async (preferences, revision) => {
      const result = await request('save', { preferences, revision }) as EngineDocument
      refresh()
      return result
    },
    saveSessionDefaults: async (sessionDefaults, revision) =>
      await request('save-session-defaults', { sessionDefaults, revision }) as EngineDocument,
    openSwitch: async () => { await request('open-switch') },
  }
  refresh()
  ctx.on('connection/reset', refresh)
  ctx.effect(() => ctx.remote.$on('llm/models-updated', refresh), 'harness: model catalog')
  ctx.effect(() => ctx.remote.$on('llm/adapters-updated', refresh), 'harness: model adapters')
  // The Host saves the global default on every model selection; keep the fallback copy fresh too.
  ctx.effect(() => ctx.remote.$on('settings/document-updated', refresh), 'harness: model catalog settings')
  ctx.effect(() => ctx.remote.$on('credentials/record-updated', refresh), 'harness: model catalog credentials')
  ctx.effect(() => ctx.remote.$on('credentials/reference-updated', refresh), 'harness: model catalog credential refs')

  /** Same Host directory store the native model trigger reads, after our catalog-scope wrapper. */
  const hostRouteState = (sessionId: SessionId): ObservableSnapshot<HostRouteState> | undefined => {
    try {
      const directories = ctx.get('modelDirectories') as {
        directoryFor?: (id: SessionId) => { store?: ObservableSnapshot<HostRouteState> }
      } | undefined
      const store = directories?.directoryFor?.(sessionId)?.store
      return store !== undefined && typeof store.getSnapshot === 'function' && typeof store.subscribe === 'function'
        ? store
        : undefined
    } catch {
      return undefined
    }
  }

  const selectEngine = async (sessionId: SessionId, selection: RouteSelection): Promise<string | null> => {
    const address = ctx.sessions.subagentAddress(sessionId)
    const response = address === undefined
      ? await ctx.remote.session.selectModel({ sessionId, ...selection })
      : await ctx.remote.subagents.selectModelByUser({ childSessionId: sessionId, ...selection })
    return response.ok ? null : `${response.error.code}: ${response.error.message}`
  }
  const setTeamMode = async (sessionId: SessionId, enabled: boolean): Promise<string | null> => {
    const response = await ctx.remote.agentTeams.setEnabled(sessionId, enabled)
    if (!response.ok) return response.error.message
    // DSH 0.4's native row also saves the choice as the default for new root Sessions.
    const forms = ctx.get('configForms') as {
      get?: (entryId: string) => { set(field: string, value: unknown): Promise<boolean> } | undefined
    } | undefined
    const settings = forms?.get?.('agent-team')
    const saved = await settings?.set('defaultEnabled', enabled).catch((error: unknown) => {
      ctx.logger.warn(error)
      return false
    })
    return saved === false ? ctx.locale.bind(NS)('team.defaultFailed') : null
  }
  ctx.slots.inject('conversation.input.model.options', () => ctx.slots.register({
    name: 'conversation.input.model.options',
    id: 'harness-engine',
    locale: NS,
    inject: (sessionId) => {
      return { hooks: { catalog, hostRoute: hostRouteState(sessionId) ?? EMPTY_HOST_ROUTE_FACE } }
    },
  }, EngineRow))
  ctx.slots.inject('conversation.input.model.pane', () => ctx.slots.register({
    name: 'conversation.input.model.pane',
    key: 'harness-engine',
    locale: NS,
    inject: (sessionId): EnginePaneInjected => {
      return {
        hooks: { catalog, hostRoute: hostRouteState(sessionId) ?? EMPTY_HOST_ROUTE_FACE },
        selectEngine: selection => selectEngine(sessionId, selection),
      }
    },
  }, EnginePane))
  // 用可见的“协作模式”行替换宿主原生条目，放在模型/引擎列表里。
  ctx.slots.inject('conversation.input.model.options', () => ctx.slots.register({
    name: 'conversation.input.model.options',
    id: 'agent-team',
    priority: -1,
    locale: NS,
    inject: (sessionId): CollaborationToggleInjected => ({
      setTeamMode: enabled => setTeamMode(sessionId, enabled),
    }),
  }, CollaborationToggle))
  const sessionStatus = (sessionId: SessionId): SessionStatusInjected => {
    return { hooks: { catalog, hostRoute: hostRouteState(sessionId) ?? EMPTY_HOST_ROUTE_FACE } }
  }
  ctx.slots.inject('conversation.session.header.actions', () => ctx.slots.register({
    name: 'conversation.session.header.actions',
    id: 'harness-route',
    order: -5,
    locale: NS,
    inject: sessionStatus,
  }, SessionRouteLabel))
  registerContextReadings(ctx)
  registerExternalToolView(ctx)
  registerActivities(ctx)

  // Sidebar entry opens a root-scoped global console; it never injects a session.
  const panelLabel = (): string => ctx.locale.bind(NS)('panel.title')

  // The Plugins page owns the native tab bar and detail crumb; this tab only chooses its own page key.
  const engineCenterLabel = (): string => ctx.locale.bind(NS)('center.tab')
  ctx.slots.inject('plugins.tab', () => ctx.slots.register({
    name: 'plugins.tab',
    id: 'engines',
    order: 10,
    label: engineCenterLabel,
    locale: NS,
  inject: (): EngineCenterInjected => ({
    request: actions.request,
    catalog,
    openConfig: () => { ctx.layout.selectPanel(PANEL_ID) },
  }),
  }, EngineCenter))
  ctx.slots.inject('main', () => ctx.slots.register({
    name: 'main',
    key: PANEL_ID,
    locale: NS,
    children: { 'harness.panel': { kind: 'single', scope: 'root' } },
  }, EnginePanelFrame))
  ctx.slots.inject('harness.panel', () => ctx.slots.register({
    name: 'harness.panel',
    locale: NS,
    inject: (): EnginePanelInjected => ({ hooks: { catalog }, actions }),
  }, EnginePanelBody))
  // Workbench owns the sidebar entry while present; standalone installs keep this one.
  ctx.slots.inject('sidebar.panellist', () => {
    let dispose: (() => void) | null = null
    const sync = () => {
      const managed = typeof window !== 'undefined' && (window as unknown as { __DSH_WORKBENCH_ACTIVE__?: boolean }).__DSH_WORKBENCH_ACTIVE__ === true
      if (managed) {
        if (dispose) { try { dispose() } catch {} dispose = null }
      } else if (dispose === null) {
        dispose = ctx.slots.register({
          name: 'sidebar.panellist',
          id: PANEL_ID,
          order: 5,
          locale: NS,
          label: panelLabel,
        }, EnginePanelIcon)
      }
    }
    const onPresence = () => sync()
    if (typeof window !== 'undefined') window.addEventListener('dsh-workbench:presence', onPresence)
    sync()
    return () => {
      if (typeof window !== 'undefined') window.removeEventListener('dsh-workbench:presence', onPresence)
      if (dispose) { try { dispose() } catch {} dispose = null }
    }
  })

  const roster = (id: SessionId) => mergeEngineChoices(
    catalog.getSnapshot()?.engines,
    engineChoices(ctx.sessions.binding(id)?.session.projections.faceOf('harnessEngines').getSnapshot()),
  )
  registerCatalogScope(ctx, roster, {
    visibleProviders: (sessionId, selection, groups) => visibleProviderIds(roster(sessionId), selection?.provider, groups),
    watch: (sessionId, onChange) => {
      const face = ctx.sessions.binding(sessionId)?.session.projections.faceOf('harnessEngines')
      const offRoster = face?.subscribe(onChange)
      const offCatalog = catalog.subscribe(onChange)
      return () => {
        offCatalog()
        offRoster?.()
      }
    },
  })
}
