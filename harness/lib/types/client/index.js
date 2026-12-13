import { SETTINGS_CHANNEL } from "../preferences.js";
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store';
import { EnginePane, EngineRow } from "./EngineMenu.js";
import { EnginePanelBody, EnginePanelFrame, EnginePanelIcon, PANEL_ID } from "./EnginePanel.js";
import { ComposerContext, SessionRouteLabel } from "./SessionRouteLabel.js";
import { SubagentBar } from "./SubagentBar.js";
import { observeProcesses } from "./processes.js";
import { de, en, es, fr, ja, NS, pt, ru, zh } from "./locales.js";
import { engineChoices, visibleProviderIds } from "./route.js";
/** Client services required to mount the engine row and header. */
export const inject = [
    'slots',
    'connection',
    'locale',
    'remote',
    'remote.session',
    'remote.models',
    'remote.subagents',
    'sessions',
];
/**
 * Register the engine row, its list, and the session header chip.
 * @param ctx - client root context.
 */
export function apply(ctx) {
    ctx.effect(() => ctx.locale.register(NS, { zh, en, ja, es, fr, de, ru, pt }), 'harness: dictionaries');
    const catalog = createSnapshotStore(null);
    const connection = ctx.get('connection');
    const request = async (method, data = null) => {
        const result = await connection.rpc.call(SETTINGS_CHANNEL, method, data);
        if (!result.ok)
            throw new Error(result.error.code);
        return result.value;
    };
    let generation = 0;
    const refresh = () => {
        const current = ++generation;
        void Promise.all([ctx.remote.models.catalog(), request('roster').catch(() => undefined)]).then(([response, roster]) => {
            if (current !== generation || !response.ok)
                return;
            const engines = engineChoices(roster);
            catalog.set({ ...response.value, ...engines && { engines } });
        }, (error) => {
            // A disconnected catalog leaves names as ids until the next models update.
            void error;
        });
    };
    const actions = {
        load: async () => await request('load'),
        save: async (preferences, revision) => {
            const result = await request('save', { preferences, revision });
            refresh();
            return result;
        },
        openSwitch: async () => { await request('open-switch'); },
    };
    refresh();
    ctx.on('connection/reset', refresh);
    ctx.effect(() => ctx.remote.$on('llm/models-updated', refresh), 'harness: model catalog');
    ctx.effect(() => ctx.remote.$on('llm/adapters-updated', refresh), 'harness: model adapters');
    const selectEngine = async (sessionId, selection) => {
        const address = ctx.sessions.subagentAddress(sessionId);
        const response = address === undefined
            ? await ctx.remote.session.selectModel({ sessionId, ...selection })
            : await ctx.remote.subagents.selectModelByUser({ childSessionId: sessionId, ...selection });
        return response.ok ? null : `${response.error.code}: ${response.error.message}`;
    };
    ctx.slots.inject('conversation.input.model.leading', () => ctx.slots.register({
        name: 'conversation.input.model.leading',
        id: 'harness-engine',
        locale: NS,
    }, EngineRow));
    ctx.slots.inject('conversation.input.model.pane', () => ctx.slots.register({
        name: 'conversation.input.model.pane',
        key: 'harness-engine',
        locale: NS,
        inject: (sessionId) => ({
            hooks: { catalog },
            selectEngine: selection => selectEngine(sessionId, selection),
        }),
    }, EnginePane));
    const sessionStatus = (sessionId) => ({
        hooks: { catalog, processes: observeProcesses(ctx, sessionId) },
    });
    ctx.slots.inject('conversation.session.header.actions', () => ctx.slots.register({
        name: 'conversation.session.header.actions',
        id: 'harness-route',
        order: -5,
        locale: NS,
        inject: sessionStatus,
    }, SessionRouteLabel));
    ctx.slots.inject('conversation.session.header.utilities', () => ctx.slots.register({
        name: 'conversation.session.header.utilities',
        id: 'harness-subagents',
        order: -20,
        locale: NS,
        inject: (sessionId) => ({ hooks: { processes: observeProcesses(ctx, sessionId) } }),
    }, SubagentBar));
    ctx.slots.inject('conversation.composer.dock', () => ctx.slots.register({
        name: 'conversation.composer.dock',
        id: 'harness-context',
        order: 100,
        locale: NS,
        inject: sessionStatus,
    }, ComposerContext));
    // Resident sidebar entry: the engine roster of the Session the main column shows.
    const panelLabel = () => ctx.locale.bind(NS)('panel.title');
    ctx.slots.inject('main', () => ctx.slots.register({
        name: 'main',
        key: PANEL_ID,
        locale: NS,
        children: { 'harness.panel': { kind: 'single', scope: 'session-maybe' } },
    }, EnginePanelFrame));
    ctx.slots.inject('harness.panel', () => ctx.slots.register({
        name: 'harness.panel',
        locale: NS,
        inject: (sessionId) => ({
            hooks: { catalog }, actions,
            ...sessionId === undefined ? {} : { selectModel: selection => selectEngine(sessionId, selection) },
        }),
    }, EnginePanelBody));
    ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
        name: 'sidebar.panellist',
        id: PANEL_ID,
        order: 5,
        locale: NS,
        label: panelLabel,
    }, EnginePanelIcon));
    const scope = {
        visibleProviders: (sessionId, selection, groups) => visibleProviderIds(engineChoices(ctx.sessions.binding(sessionId)?.session.projections.faceOf('harnessEngines').getSnapshot()), selection?.provider, groups),
        watch: (sessionId, onChange) => {
            const face = ctx.sessions.binding(sessionId)?.session.projections.faceOf('harnessEngines');
            return face === undefined ? () => { } : face.subscribe(onChange);
        },
    };
    ctx.inject(['modelDirectories'], (child) => {
        child.effect(() => child.modelDirectories.registerCatalogScope(scope), 'harness: catalog providers');
    });
}
//# sourceMappingURL=index.js.map