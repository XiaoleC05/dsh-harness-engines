/**
 * Browser half of the harness plugin: the composer engine row and the session header chip.
 * The host plugin publishes `harnessEngines`; this entry renders it.
 */
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'
import type {} from '@deepseek-ai/dsh-client-ui-layout/client'
import type { ModelCatalogScope } from '@deepseek-ai/dsh-client-ui-model-selection/client'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-client-ui-session/client'
import type {} from '@deepseek-ai/dsh-client-ui-sidebar/client'
import type {} from '@deepseek-ai/dsh-client-ui-slots/client'
import type {} from '@deepseek-ai/dsh-api-session-controller/client'
import type {} from '@deepseek-ai/dsh-api-remotes/client'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { EnginePane, EngineRow, type EnginePaneInjected } from './EngineMenu.tsx'
import { EnginePanelBody, EnginePanelFrame, EnginePanelIcon, PANEL_ID, type EnginePanelInjected } from './EnginePanel.tsx'
import { SessionRouteLabel, type SessionRouteLabelInjected } from './SessionRouteLabel.tsx'
import { de, en, es, fr, ja, NS, pt, ru, zh } from './locales.ts'
import type {} from './panel-slots.ts'
import { engineChoices, visibleProviderIds, type ModelCatalogSnapshot, type RouteSelection } from './route.ts'

/** Client services required to mount the engine row and header. */
export const inject = [
  'slots',
  'locale',
  'remote',
  'remote.session',
  'remote.models',
  'remote.subagents',
  'sessions',
]

/**
 * Register the engine row, its list, and the session header chip.
 * @param ctx - client root context.
 */
export function apply(ctx: Context): void {
  ctx.effect(() => ctx.locale.register(NS, { zh, en, ja, es, fr, de, ru, pt }), 'harness: dictionaries')
  const catalog = createSnapshotStore<ModelCatalogSnapshot | null>(null)
  const refresh = (): void => {
    void ctx.remote.models.catalog().then((response) => {
      if (response.ok) catalog.set(response.value)
    }, (error: unknown) => {
      // A disconnected catalog leaves names as ids until the next models update.
      void error
    })
  }
  refresh()
  ctx.effect(() => ctx.remote.$on('llm/models-updated', refresh), 'harness: model catalog')
  ctx.effect(() => ctx.remote.$on('llm/adapters-updated', refresh), 'harness: model adapters')

  const selectEngine = async (sessionId: SessionId, selection: RouteSelection): Promise<string | null> => {
    const address = ctx.sessions.subagentAddress(sessionId)
    const response = address === undefined
      ? await ctx.remote.session.selectModel({ sessionId, ...selection })
      : await ctx.remote.subagents.selectModelByUser({ childSessionId: sessionId, ...selection })
    return response.ok ? null : `${response.error.code}: ${response.error.message}`
  }

  ctx.slots.inject('conversation.input.model.leading', () => ctx.slots.register({
    name: 'conversation.input.model.leading',
    id: 'harness-engine',
    locale: NS,
  }, EngineRow))
  ctx.slots.inject('conversation.input.model.pane', () => ctx.slots.register({
    name: 'conversation.input.model.pane',
    key: 'harness-engine',
    locale: NS,
    inject: (sessionId): EnginePaneInjected => ({
      hooks: { catalog },
      selectEngine: selection => selectEngine(sessionId, selection),
    }),
  }, EnginePane))
  ctx.slots.inject('conversation.session.header.actions', () => ctx.slots.register({
    name: 'conversation.session.header.actions',
    id: 'harness-route',
    order: -5,
    locale: NS,
    inject: (): SessionRouteLabelInjected => ({ hooks: { catalog } }),
  }, SessionRouteLabel))

  // Resident sidebar entry: the engine roster of the Session the main column shows.
  const panelLabel = (): string => ctx.locale.bind(NS)('panel.title')
  ctx.slots.inject('main', () => ctx.slots.register({
    name: 'main',
    key: PANEL_ID,
    locale: NS,
    children: { 'harness.panel': { kind: 'single', scope: 'session-maybe' } },
  }, EnginePanelFrame))
  ctx.slots.inject('harness.panel', () => ctx.slots.register({
    name: 'harness.panel',
    locale: NS,
    inject: (): EnginePanelInjected => ({ hooks: { catalog } }),
  }, EnginePanelBody))
  ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
    name: 'sidebar.panellist',
    id: PANEL_ID,
    order: 5,
    locale: NS,
    label: panelLabel,
  }, EnginePanelIcon))

  const scope: ModelCatalogScope = {
    visibleProviders: (sessionId, selection, groups) => visibleProviderIds(
      engineChoices(ctx.sessions.binding(sessionId)?.session.projections.faceOf('harnessEngines').getSnapshot()),
      selection?.provider,
      groups,
    ),
    watch: (sessionId, onChange) => {
      const face = ctx.sessions.binding(sessionId)?.session.projections.faceOf('harnessEngines')
      return face === undefined ? () => {} : face.subscribe(onChange)
    },
  }
  ctx.inject(['modelDirectories'], (child) => {
    child.effect(() => child.modelDirectories.registerCatalogScope(scope), 'harness: catalog providers')
  })
}
