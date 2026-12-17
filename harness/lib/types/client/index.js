import { SETTINGS_CHANNEL } from "../preferences.js";
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store';
import { EnginePane, EngineRow } from "./EngineMenu.js";
import { EngineCenter } from "./EngineCenter.js";
import { EnginePanelBody, EnginePanelFrame, EnginePanelIcon, PANEL_ID } from "./EnginePanel.js";
import { CollaborationToggle } from "./CollaborationToggle.js";
import { SessionRouteLabel } from "./SessionRouteLabel.js";
import { registerActivities } from "./processes.js";
import { registerContextReadings } from "./context.js";
import { makeOperationsRequest } from "./operation-request.js";
import { registerCatalogScope } from "./catalog-scope.js";
import { en, NS, zh } from "./locales.js";
import { engineChoices, visibleProviderIds } from "./route.js";
/** Client services required to mount the engine row and header. */
export const inject = [
    'slots',
    'connection',
    'layout',
    'locale',
    'remote',
    'remote.session',
    'remote.models',
    'remote.subagents',
    'remote.agentTeams',
    'sessions',
];
/**
 * Register the engine row, its list, and the session header chip.
 * @param ctx - client root context.
 */
export function apply(ctx) {
    ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'harness: dictionaries');
    const catalog = createSnapshotStore(null);
    const connection = ctx.get('connection');
    const request = async (method, data = null, signal) => {
        const result = await connection.rpc.call(SETTINGS_CHANNEL, method, data, signal);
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
        request: makeOperationsRequest(ctx, async (method, data, signal) => {
            const result = await request(method, data, signal);
            if (method === 'add-engine' || method === 'remove-engine' || method === 'provider')
                refresh();
            return result;
        }),
        load: async () => await request('load'),
        save: async (preferences, revision) => {
            const result = await request('save', { preferences, revision });
            refresh();
            return result;
        },
        saveSessionDefaults: async (sessionDefaults, revision) => await request('save-session-defaults', { sessionDefaults, revision }),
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
    const setTeamMode = async (sessionId, enabled) => {
        const response = await ctx.remote.agentTeams.setEnabled(sessionId, enabled);
        return response.ok ? null : response.error.message;
    };
    const lockSelection = async (sessionId, selection) => {
        try {
            const result = await connection.rpc.call(SETTINGS_CHANNEL, 'lock', { sessionId, selection });
            if (result.ok)
                return null;
            const code = result.error?.code ?? 'unavailable';
            const message = result.error?.message;
            if (typeof message === 'string' && message.length > 0 && message !== code)
                return message;
            if (code === 'invalid')
                return ctx.locale.bind(NS)('error.lockInvalid');
            if (code === 'no-process')
                return ctx.locale.bind(NS)('error.lockNoProcess');
            return ctx.locale.bind(NS)('error.lockUnavailable');
        }
        catch (error) {
            return error instanceof Error ? error.message : String(error);
        }
    };
    ctx.slots.inject('conversation.input.model.options', () => ctx.slots.register({
        name: 'conversation.input.model.options',
        id: 'harness-engine',
        locale: NS,
        inject: () => ({ hooks: { catalog } }),
    }, EngineRow));
    ctx.slots.inject('conversation.input.model.pane', () => ctx.slots.register({
        name: 'conversation.input.model.pane',
        key: 'harness-engine',
        locale: NS,
        inject: (sessionId) => ({
            hooks: { catalog },
            selectEngine: selection => selectEngine(sessionId, selection),
            lockSelection: selection => lockSelection(sessionId, selection),
        }),
    }, EnginePane));
    // 菜单入口由外部按钮取代；隐藏宿主同名入口。
    ctx.slots.inject('conversation.input.model.options', () => ctx.slots.register({
        name: 'conversation.input.model.options',
        id: 'agent-team',
        priority: -1,
        locale: NS,
    }, () => null));
    const sessionStatus = () => ({ hooks: { catalog } });
    ctx.slots.inject('conversation.session.header.actions', () => ctx.slots.register({
        name: 'conversation.session.header.actions',
        id: 'harness-route',
        order: -5,
        locale: NS,
        inject: sessionStatus,
    }, SessionRouteLabel));
    registerContextReadings(ctx);
    registerActivities(ctx);
    ctx.slots.inject('conversation.composer.dock', () => ctx.slots.register({
        name: 'conversation.composer.dock',
        id: 'harness-team',
        order: 2,
        locale: NS,
        inject: () => ({ setTeamMode }),
    }, CollaborationToggle));
    // Sidebar entry opens a root-scoped global console; it never injects a session.
    const panelLabel = () => ctx.locale.bind(NS)('panel.title');
    // The Plugins page owns the native tab bar and detail crumb; this tab only chooses its own page key.
    const engineCenterLabel = () => ctx.locale.bind(NS)('center.tab');
    ctx.slots.inject('plugins.tab', () => ctx.slots.register({
        name: 'plugins.tab',
        id: 'engines',
        order: 10,
        label: engineCenterLabel,
        locale: NS,
        inject: () => ({
            request: actions.request,
            catalog,
            openConfig: () => { ctx.layout.selectPanel(PANEL_ID); },
        }),
    }, EngineCenter));
    ctx.slots.inject('main', () => ctx.slots.register({
        name: 'main',
        key: PANEL_ID,
        locale: NS,
        children: { 'harness.panel': { kind: 'single', scope: 'root' } },
    }, EnginePanelFrame));
    ctx.slots.inject('harness.panel', () => ctx.slots.register({
        name: 'harness.panel',
        locale: NS,
        inject: () => ({ hooks: { catalog }, actions }),
    }, EnginePanelBody));
    // Workbench owns the sidebar entry while present; standalone installs keep this one.
    ctx.slots.inject('sidebar.panellist', () => {
        let dispose = null;
        const sync = () => {
            const managed = typeof window !== 'undefined' && window.__DSH_WORKBENCH_ACTIVE__ === true;
            if (managed) {
                if (dispose) {
                    try {
                        dispose();
                    }
                    catch { }
                    dispose = null;
                }
            }
            else if (dispose === null) {
                dispose = ctx.slots.register({
                    name: 'sidebar.panellist',
                    id: PANEL_ID,
                    order: 5,
                    locale: NS,
                    label: panelLabel,
                }, EnginePanelIcon);
            }
        };
        const onPresence = () => sync();
        if (typeof window !== 'undefined')
            window.addEventListener('dsh-workbench:presence', onPresence);
        sync();
        return () => {
            if (typeof window !== 'undefined')
                window.removeEventListener('dsh-workbench:presence', onPresence);
            if (dispose) {
                try {
                    dispose();
                }
                catch { }
                dispose = null;
            }
        };
    });
    const roster = (id) => catalog.getSnapshot()?.engines
        ?? engineChoices(ctx.sessions.binding(id)?.session.projections.faceOf('harnessEngines').getSnapshot());
    registerCatalogScope(ctx, roster, {
        visibleProviders: (sessionId, selection, groups) => visibleProviderIds(roster(sessionId), selection?.provider, groups),
        watch: (sessionId, onChange) => {
            const face = ctx.sessions.binding(sessionId)?.session.projections.faceOf('harnessEngines');
            const offRoster = face?.subscribe(onChange);
            const offCatalog = catalog.subscribe(onChange);
            return () => {
                offCatalog();
                offRoster?.();
            };
        },
    });
}
//# sourceMappingURL=index.js.map