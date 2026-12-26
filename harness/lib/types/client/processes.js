/** 外部引擎只报告自己的活动，原生任务由 DSH 管理。 */
import { createElement } from 'react';
import { IconAgentsOutlineRegular, IconTerminalOutlineRegular } from '@deepseek-ai/dsh-client-ui-primitives/client';
import { SETTINGS_CHANNEL } from "../preferences.js";
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store';
import { activeEngine, engineChoices, NATIVE_ENGINE_ID } from "./route.js";
import { NS } from "./locales.js";
import { ProcessDetailsPanel, ProcessHoverDetails, SubagentCatalogEnrichment, SubagentDetailsPanel } from "./process-details.js";
import { agentDescription, agentStatusText, agentTitle, agentUsage, childSessionIdOf, clean, currentProcessTool, PROCESS_ITEM_ID, processDescription, processEngineLabel, processStatusText, realNumber, toolTitle, validTime, } from "./process-details-model.js";
import { translateProcessZh } from "./process-locales.js";
/** Delays after consecutive failed reads; no further automatic attempt follows the last one. */
export const PROCESS_RETRY_DELAYS = [1000, 2000, 4000];
const POLL_BUSY_MS = 1000;
const POLL_IDLE_MS = 5000;
const empty = { engine: null, status: 'idle', error: null, updatedAt: null, retrying: false };
const active = new WeakMap();
/** 一个会话只需要一个轮询。 */
export function observeProcesses(ctx, sessionId) {
    const sessions = active.get(ctx) ?? new Map();
    active.set(ctx, sessions);
    return {
        getSnapshot: () => sessions.get(sessionId)?.state.getSnapshot() ?? empty,
        subscribe(listener) {
            const source = sessions.get(sessionId) ?? monitor(ctx, sessionId);
            if (source.users === 0)
                sessions.set(sessionId, source);
            source.users++;
            const unsubscribe = source.state.subscribe(listener);
            let disposed = false;
            return () => {
                if (disposed)
                    return;
                disposed = true;
                unsubscribe();
                if (--source.users === 0) {
                    sessions.delete(sessionId);
                    source.stop();
                }
            };
        },
        refresh() {
            sessions.get(sessionId)?.wake();
        },
    };
}
function activeSubagent({ status }) {
    return status === 'starting' || status === 'running' || status === 'waiting';
}
/** Whether an engine process is actively working for its Session. */
export function isProcessBusy(engine) {
    return engine.busy || engine.children > 0 || (engine.subagents?.some(activeSubagent) ?? false);
}
function failureText(value) {
    if (typeof value === 'object' && value !== null) {
        const message = Reflect.get(value, 'message');
        if (typeof message === 'string' && message.length > 0)
            return message;
        const code = Reflect.get(value, 'code');
        if (typeof code === 'string' && code.length > 0)
            return code;
    }
    return 'unavailable';
}
function monitor(ctx, sessionId) {
    const state = createSnapshotStore(empty);
    const connection = ctx.get('connection');
    const controller = new AbortController();
    let timer;
    let pending = false;
    let requested = false;
    let running = false;
    let bound = false;
    let failures = 0;
    const clearTimer = () => {
        if (timer === undefined)
            return;
        clearTimeout(timer);
        timer = undefined;
    };
    const schedule = (delay) => {
        clearTimer();
        timer = setTimeout(() => { timer = undefined; void poll(); }, delay);
    };
    const reset = () => {
        clearTimer();
        failures = 0;
        requested = false;
        if (state.getSnapshot() !== empty)
            state.set(empty);
    };
    const poll = async () => {
        if (controller.signal.aborted)
            return;
        clearTimer();
        if (!bound) {
            reset();
            return;
        }
        if (pending) {
            requested = true;
            return;
        }
        if (document.hidden)
            return;
        pending = true;
        const first = state.getSnapshot();
        if (first.status === 'idle')
            state.set({ ...first, status: 'loading' });
        let engine = first.engine;
        let failure = null;
        try {
            const result = await connection.rpc.call(SETTINGS_CHANNEL, 'processes', sessionId, controller.signal);
            if (result.ok)
                engine = result.value ?? null;
            else
                failure = failureText(result.error);
        }
        catch (error) {
            failure = error instanceof Error ? error.message : String(error);
        }
        pending = false;
        if (controller.signal.aborted || !bound)
            return;
        const before = state.getSnapshot();
        if (failure === null) {
            failures = 0;
            const unchanged = before.status === 'ready' && before.error === null && !before.retrying
                && JSON.stringify(before.engine) === JSON.stringify(engine);
            if (!unchanged) {
                state.set({ engine, status: 'ready', error: null, updatedAt: Date.now(), retrying: false });
            }
        }
        else {
            failures += 1;
            state.set({
                engine: before.engine,
                status: 'error',
                error: failure,
                updatedAt: before.updatedAt,
                retrying: failures <= PROCESS_RETRY_DELAYS.length,
            });
        }
        if (requested) {
            requested = false;
            failures = 0;
            schedule(0);
            return;
        }
        if (document.hidden)
            return;
        const current = state.getSnapshot();
        if (current.status === 'error') {
            if (current.retrying) {
                schedule(PROCESS_RETRY_DELAYS[Math.min(failures - 1, PROCESS_RETRY_DELAYS.length - 1)] ?? POLL_BUSY_MS);
            }
            return;
        }
        if (current.engine !== null || running) {
            schedule(running || (current.engine !== null && isProcessBusy(current.engine)) ? POLL_BUSY_MS : POLL_IDLE_MS);
        }
    };
    const wake = () => {
        if (controller.signal.aborted)
            return;
        clearTimer();
        failures = 0;
        if (pending) {
            requested = true;
            return;
        }
        requested = false;
        void poll();
    };
    const onVisibility = () => {
        if (document.hidden) {
            clearTimer();
            return;
        }
        wake();
    };
    let offSession;
    let offLock;
    let offRoster;
    const bind = () => {
        offSession?.();
        offLock?.();
        offRoster?.();
        const session = ctx.sessions.binding(sessionId)?.session;
        const lock = session?.projections.faceOf('modelSelectionLock');
        const roster = session?.projections.faceOf('harnessEngines');
        const observesExternal = () => {
            const value = lock?.getSnapshot();
            const provider = value?.selection?.provider;
            if (!provider)
                return false;
            // 旧会话的引擎名单可能尚未包含新增的 ACP。
            const selected = activeEngine(engineChoices(roster?.getSnapshot()) ?? [], provider);
            return selected === undefined || selected.id !== NATIVE_ENGINE_ID;
        };
        const update = () => {
            const nextRunning = !!session?.getSnapshot().running;
            const nextBound = observesExternal();
            if (running === nextRunning && bound === nextBound)
                return;
            running = nextRunning;
            bound = nextBound;
            if (!bound) {
                reset();
                return;
            }
            wake();
        };
        offSession = session?.subscribe(update);
        offLock = lock?.subscribe(update);
        offRoster = roster?.subscribe(update);
        running = !!session?.getSnapshot().running;
        bound = observesExternal();
        if (bound)
            wake();
        else
            reset();
    };
    // 面板可能先于会话数据挂载。
    const offRetention = ctx.sessions.retainInfo?.(sessionId).subscribe(bind);
    const offReconnect = ctx.on('connection/reset', bind);
    document.addEventListener('visibilitychange', onVisibility);
    bind();
    const stop = () => {
        controller.abort();
        clearTimer();
        document.removeEventListener('visibilitychange', onVisibility);
        offSession?.();
        offLock?.();
        offRoster?.();
        offRetention?.();
        offReconnect();
    };
    return { state, stop, users: 0, wake };
}
const agentStatus = {
    starting: 'running', running: 'running', waiting: 'waiting', completed: 'done', failed: 'failed', stopped: 'canceled',
};
/** Project the engine's subagents into native session-panel activity items. */
export function subagentActivities(engine, options = {}) {
    const t = options.t ?? translateProcessZh;
    const now = options.now ?? Date.now();
    const bridge = options.bridge;
    const items = [];
    const seen = new Set();
    for (const agent of engine.subagents ?? []) {
        const child = childSessionIdOf(agent);
        // The native Subagents section renders catalog entries itself; a second row would repeat it.
        if (bridge !== undefined && bridge.catalogIds.has(child))
            continue;
        if (seen.has(child))
            continue;
        seen.add(child);
        const text = agentTitle(agent);
        const time = validTime(agent.startedAt) ?? validTime(agent.finishedAt) ?? options.observedAt?.(agent.id) ?? now;
        const usage = agentUsage(agent);
        const details = {
            title: text,
            statusText: agentStatusText(agent, t),
            description: agentDescription(engine, agent, t),
            ...(usage === undefined ? {} : { usage }),
        };
        // A real child session the host knows navigates there; without one the row stays an honest expand.
        const open = bridge?.open;
        const navigable = open !== undefined && bridge !== undefined && bridge.sessionIds.has(child);
        items.push({
            id: agent.id,
            text,
            status: agentStatus[agent.status],
            time,
            ...(navigable ? { action: { kind: 'goto', onClick: () => { open(child); } } } : { action: { kind: 'expand' } }),
            details,
        });
    }
    return items;
}
/** Project the engine process into its single native session-panel activity item. */
export function processActivity(engine, options = {}) {
    const t = options.t ?? translateProcessZh;
    const now = options.now ?? Date.now();
    const name = processEngineLabel(engine);
    const current = currentProcessTool(engine);
    const active = engine.busy || engine.children > 0;
    const suffix = engine.busy && current !== undefined
        ? ` · ${clean(current.summary) ?? toolTitle(current)}`
        : engine.children > 0 ? ` · ${t('process.text.children', { n: engine.children })}` : '';
    const time = validTime(engine.startedAt) ?? validTime(engine.lastActiveAt) ?? options.observedAt?.(PROCESS_ITEM_ID) ?? now;
    const tokens = realNumber(engine.turnTokens);
    const durationMs = engine.busy ? undefined : realNumber(engine.turnDurationMs);
    const usage = {
        ...(tokens === undefined ? {} : { tokens }),
        ...(durationMs === undefined ? {} : { durationMs }),
    };
    const details = {
        title: name,
        statusText: processStatusText(engine, t),
        description: processDescription(engine, t),
        ...(tokens === undefined && durationMs === undefined ? {} : { usage }),
    };
    return {
        id: PROCESS_ITEM_ID,
        text: name + suffix,
        status: active ? 'running' : 'inactive',
        time,
        action: { kind: 'expand' },
        details,
        ...(active && options.stop !== undefined ? { onStop: options.stop } : {}),
    };
}
function readLocale(ctx) {
    try {
        return ctx.get('locale');
    }
    catch {
        return undefined;
    }
}
function readHostList(ctx) {
    try {
        const list = ctx.sessions?.list;
        return list !== undefined && typeof list.getSnapshot === 'function' && typeof list.subscribe === 'function' ? list : undefined;
    }
    catch {
        return undefined;
    }
}
function readWorkspace(ctx) {
    try {
        const workspace = ctx.get('uiWorkspace');
        return workspace !== undefined && typeof workspace.openSession === 'function' ? workspace : undefined;
    }
    catch {
        return undefined;
    }
}
/** Build the bridge from one host-list snapshot; without navigation the rows stay expand-only. */
function bridgeOf(sessionId, list, workspace) {
    if (list === undefined)
        return undefined;
    const catalogIds = new Set();
    for (const entry of list.projectionsBySession[sessionId]?.values.subagentCatalog ?? []) {
        if (typeof entry?.id === 'string')
            catalogIds.add(entry.id);
    }
    return {
        catalogIds,
        sessionIds: new Set(Object.keys(list.byId ?? {})),
        open: workspace === undefined ? undefined : childSessionId => { workspace.openSession?.(childSessionId); },
    };
}
function observeActivity(ctx, rows) {
    return sessionId => {
        const source = observeProcesses(ctx, sessionId);
        const stop = async () => {
            const connection = ctx.get('connection');
            return (await connection.rpc.call(SETTINGS_CHANNEL, 'stop', sessionId)).ok;
        };
        const hostList = readHostList(ctx);
        let previous = null;
        let previousRevision;
        let revisionInitialized = false;
        let previousListSnapshot;
        let items = [];
        const firstSeen = new Map();
        const observedAt = (id) => {
            let at = firstSeen.get(id);
            if (at === undefined) {
                at = Date.now();
                firstSeen.set(id, at);
            }
            return at;
        };
        const translator = () => {
            const locale = readLocale(ctx);
            const bound = locale?.bind?.(NS);
            return typeof bound === 'function' ? (key, params) => bound(key, params) : translateProcessZh;
        };
        const revision = () => {
            try {
                return readLocale(ctx)?.getSnapshot?.()?.revision;
            }
            catch {
                return undefined;
            }
        };
        return {
            subscribe: listener => {
                const offSource = source.subscribe(listener);
                const offList = hostList?.subscribe(listener);
                return () => {
                    offSource();
                    offList?.();
                };
            },
            getSnapshot() {
                const { engine } = source.getSnapshot();
                const listSnapshot = hostList?.getSnapshot();
                const nextRevision = revision();
                if (engine !== previous || !revisionInitialized || nextRevision !== previousRevision || listSnapshot !== previousListSnapshot) {
                    previous = engine;
                    previousRevision = nextRevision;
                    revisionInitialized = true;
                    previousListSnapshot = listSnapshot;
                    items = engine
                        ? rows(engine, stop, translator(), observedAt, bridgeOf(sessionId, listSnapshot, readWorkspace(ctx)))
                        : [];
                }
                return items;
            },
        };
    };
}
export function registerActivities(ctx) {
    const activities = [
        {
            // Mirror the native 子智能体 and 后台任务 sections; raw tool calls stay in the transcript.
            id: 'harness-agents', title: () => '子智能体', order: 205,
            observe: observeActivity(ctx, (engine, _stop, t, observedAt, bridge) => subagentActivities(engine, { t, observedAt, bridge })),
        },
        {
            id: 'harness-process', title: () => '后台任务', order: 305, uncounted: true,
            observe: observeActivity(ctx, (engine, stop, t, observedAt) => [processActivity(engine, { t, observedAt, stop })]),
        },
    ];
    ctx.inject(['sessionPanelActivities'], child => {
        for (const activity of activities) {
            child.effect(() => child.sessionPanelActivities.register(activity), activity.id);
        }
    });
    for (const activity of activities) {
        const icon = activity.id === 'harness-agents' ? IconAgentsOutlineRegular : IconTerminalOutlineRegular;
        ctx.slots.inject('conversation.session.panel.activity.icon', () => ctx.slots.register({
            name: 'conversation.session.panel.activity.icon',
            key: activity.id,
        }, () => createElement(icon, { size: 16 })));
    }
    const injectDetails = () => ({ observe: sessionId => observeProcesses(ctx, sessionId) });
    ctx.slots.inject('conversation.session.panel.activity.item.details', () => ctx.slots.register({
        name: 'conversation.session.panel.activity.item.details', key: 'harness-process', locale: NS, inject: injectDetails,
    }, ProcessHoverDetails));
    // The native Subagents section renders the catalog rows; this adds only the engine facts it lacks.
    ctx.slots.inject('conversation.session.panel.activity.item.details', () => ctx.slots.register({
        name: 'conversation.session.panel.activity.item.details', key: 'subagents', locale: NS, inject: injectDetails,
    }, SubagentCatalogEnrichment));
    ctx.slots.inject('conversation.session.panel.activity.item.content', () => ctx.slots.register({
        name: 'conversation.session.panel.activity.item.content', key: 'harness-agents', locale: NS, inject: injectDetails,
    }, SubagentDetailsPanel));
    ctx.slots.inject('conversation.session.panel.activity.item.content', () => ctx.slots.register({
        name: 'conversation.session.panel.activity.item.content', key: 'harness-process', locale: NS, inject: injectDetails,
    }, ProcessDetailsPanel));
}
//# sourceMappingURL=processes.js.map