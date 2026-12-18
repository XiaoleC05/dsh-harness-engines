import { jsx as _jsx, jsxs as _jsxs, Fragment as _Fragment } from "react/jsx-runtime";
/** Global engine console: reads aggregate run data, never the open session's projections. */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { IconCheckOutlineRegular, IconHubOutlineRegular, IconPlayOutlineRegular, IconRefreshOutlineRegular, IconShieldOutlineRegular, IconWarningTriangleOutlineRegular, } from '@deepseek-ai/dsh-client-ui-primitives/client';
import { activeEngine, contextWindowOf, NATIVE_ENGINE_ID } from "./route.js";
import { assessCheck, callOutcome, countAvailableModels, formatClock, formatCost, formatCount, formatDuration, shortId, summarizeHealth, summarizeMetrics, } from "./console-state.js";
import { Operations } from "./Operations.js";
import { EngineEditor } from "./EngineEditor.js";
import { SessionDefaultsEditor } from "./SessionDefaultsEditor.js";
import css from './EnginePanel.module.css';
import ui from './EngineConsole.module.css';
import { Tooltip } from "./Tooltip.js";
export const PANEL_ID = 'harness-engines';
const TASKS_INITIAL = 5;
const CALLS_PAGE = 6;
const TABS = [
    { id: 'overview', label: 'console.tab.overview' },
    { id: 'engines', label: 'console.tab.engines' },
    { id: 'advanced', label: 'console.tab.advanced' },
];
const FIELD_LABELS = {
    installed: 'console.health.field.installed',
    auth: 'console.health.field.auth',
    network: 'console.health.field.network',
    models: 'console.health.field.models',
};
function errorCode(reason) {
    if (reason instanceof Error && reason.message)
        return reason.message;
    if (typeof reason === 'string' && reason)
        return reason;
    return 'unknown';
}
function callTone(status) {
    const outcome = callOutcome(status);
    if (outcome === 'completed')
        return 'ok';
    if (outcome === 'issue')
        return status === 'max-tokens' ? 'warn' : 'error';
    return 'neutral';
}
export function EnginePanelFrame({ renderSlot }) {
    return _jsx("div", { className: css.frame, children: renderSlot('harness.panel', {}) });
}
export function EnginePanelBody({ useCatalog, t, actions }) {
    const catalog = useCatalog(value => value);
    const [tab, setTab] = useState('overview');
    const [doc, setDoc] = useState();
    const [docVersion, setDocVersion] = useState(0);
    const [docPending, setDocPending] = useState(true);
    const [loadError, setLoadError] = useState();
    const [focus, setFocus] = useState();
    const [pending, setPending] = useState(false);
    const [dirtySource, setDirtySource] = useState(null);
    const editing = dirtySource !== null;
    const [notice, setNotice] = useState();
    const [error, setError] = useState();
    const [overviewData, setOverviewData] = useState();
    const [overviewError, setOverviewError] = useState();
    const [overviewFetching, setOverviewFetching] = useState(true);
    const [overviewNonce, setOverviewNonce] = useState(0);
    const [manualRefresh, setManualRefresh] = useState(false);
    const [showAllTasks, setShowAllTasks] = useState(false);
    const [confirmStop, setConfirmStop] = useState();
    const [taskPending, setTaskPending] = useState();
    const [taskMessage, setTaskMessage] = useState();
    const [metricFilter, setMetricFilter] = useState('all');
    const [metricLimit, setMetricLimit] = useState(CALLS_PAGE);
    const [checks, setChecks] = useState();
    const [checkedAt, setCheckedAt] = useState();
    const [checking, setChecking] = useState(false);
    const [checkError, setCheckError] = useState();
    const [checkNotice, setCheckNotice] = useState();
    const [showAllHealth, setShowAllHealth] = useState(false);
    const [targetSessionId, setTargetSessionId] = useState('');
    const loadSequence = useRef(0);
    const mounted = useRef(true);
    const checkController = useRef(null);
    const overviewRequest = actions.request;
    useEffect(() => {
        mounted.current = true;
        return () => {
            mounted.current = false;
            checkController.current?.abort();
        };
    }, []);
    const loadDocument = useCallback(async () => {
        if (!mounted.current)
            return;
        const sequence = ++loadSequence.current;
        setDocPending(true);
        try {
            const next = await actions.load();
            if (!mounted.current || sequence !== loadSequence.current)
                return;
            setDoc(next);
            setLoadError(undefined);
            setError(undefined);
            setNotice(undefined);
            setDocVersion(value => value + 1);
        }
        catch (reason) {
            if (!mounted.current || sequence !== loadSequence.current)
                return;
            setLoadError(errorCode(reason));
        }
        finally {
            if (mounted.current && sequence === loadSequence.current)
                setDocPending(false);
        }
    }, [actions]);
    useEffect(() => {
        void loadDocument();
        return () => { loadSequence.current++; };
    }, [loadDocument]);
    useEffect(() => {
        if (manualRefresh && !overviewFetching && !docPending)
            setManualRefresh(false);
    }, [manualRefresh, overviewFetching, docPending]);
    const current = doc?.engines.find(row => row.id === focus) ?? doc?.engines[0];
    const scopeId = current?.id ?? '';
    useEffect(() => {
        if (!overviewRequest) {
            setOverviewError('unsupported');
            setOverviewFetching(false);
            return;
        }
        let live = true;
        let timer;
        let controller;
        const schedule = (busy) => {
            if (!live || document.hidden)
                return;
            clearTimeout(timer);
            timer = setTimeout(() => { void poll(); }, busy ? 2000 : 5000);
        };
        const poll = async () => {
            if (!live)
                return;
            clearTimeout(timer);
            if (document.hidden) {
                setOverviewFetching(false);
                return;
            }
            controller?.abort();
            const own = new AbortController();
            controller = own;
            setOverviewFetching(true);
            let busy = false;
            try {
                const payload = {};
                if (scopeId)
                    payload.id = scopeId;
                if (targetSessionId)
                    payload.sessionId = targetSessionId;
                const next = await overviewRequest('overview', payload, own.signal);
                if (!live || own.signal.aborted)
                    return;
                setOverviewData({
                    snapshot: next, updatedAt: Date.now(),
                    scope: { ...scopeId && { id: scopeId }, ...targetSessionId && { sessionId: targetSessionId } },
                });
                setOverviewError(undefined);
                busy = next.tasks.some(task => task.busy);
            }
            catch (reason) {
                if (!live || own.signal.aborted)
                    return;
                setOverviewError(errorCode(reason));
            }
            finally {
                if (live && own === controller) {
                    setOverviewFetching(false);
                    schedule(busy);
                }
            }
        };
        const visibility = () => {
            if (document.hidden) {
                clearTimeout(timer);
                controller?.abort();
                setOverviewFetching(false);
            }
            else {
                void poll();
            }
        };
        document.addEventListener('visibilitychange', visibility);
        void poll();
        return () => {
            live = false;
            clearTimeout(timer);
            controller?.abort();
            document.removeEventListener('visibilitychange', visibility);
        };
    }, [overviewRequest, scopeId, targetSessionId, overviewNonce]);
    const overview = overviewData?.snapshot;
    const hasOverview = overview !== undefined;
    const operationSnapshot = useMemo(() => {
        if (!overviewData || overviewData.scope.id !== current?.id)
            return undefined;
        return overviewData.scope.sessionId === (targetSessionId || undefined)
            ? overviewData.snapshot
            : { ...overviewData.snapshot, current: null, recovery: undefined };
    }, [overviewData, current?.id, targetSessionId]);
    useEffect(() => {
        if (!targetSessionId || !overviewData || overviewData.scope.sessionId !== targetSessionId)
            return;
        const snapshot = overviewData.snapshot;
        if (!snapshot.current && !snapshot.tasks.some(task => task.sessionId === targetSessionId))
            setTargetSessionId('');
    }, [targetSessionId, overviewData]);
    const sortedTasks = useMemo(() => [...(overview?.tasks ?? [])].sort((a, b) => Number(b.busy) - Number(a.busy) || a.engine.localeCompare(b.engine) || a.model.localeCompare(b.model) ||
        a.sessionId.localeCompare(b.sessionId)), [overview?.tasks]);
    const busyTasks = useMemo(() => sortedTasks.filter(task => task.busy), [sortedTasks]);
    const idleTasks = useMemo(() => sortedTasks.filter(task => !task.busy), [sortedTasks]);
    const visibleTasks = showAllTasks ? sortedTasks : sortedTasks.slice(0, TASKS_INITIAL);
    const stat = useMemo(() => summarizeMetrics(overview?.metrics ?? []), [overview?.metrics]);
    const filteredMetrics = useMemo(() => (overview?.metrics ?? []).filter(row => {
        if (metricFilter === 'all')
            return true;
        const outcome = callOutcome(row.status);
        return metricFilter === 'issues' ? outcome === 'issue' : outcome === 'completed';
    }), [overview?.metrics, metricFilter]);
    const visibleMetrics = filteredMetrics.slice(0, metricLimit);
    const metricRemaining = Math.max(0, filteredMetrics.length - metricLimit);
    const healthSummary = useMemo(() => summarizeHealth(checks), [checks]);
    const assessments = useMemo(() => checks?.map(assessCheck) ?? [], [checks]);
    const attentionHealth = useMemo(() => assessments.filter(row => row.tone === 'warn' || row.tone === 'critical'), [assessments]);
    const shownHealth = showAllHealth ? assessments : attentionHealth;
    const engines = doc?.engines ?? catalog?.engines ?? [];
    const nativeRows = useMemo(() => (catalog?.groups ?? []).flatMap(group => activeEngine(engines, group.id)?.id === NATIVE_ENGINE_ID
        ? group.models.map(model => {
            const limit = contextWindowOf(model);
            return {
                id: model.id, name: model.name, provider: group.id,
                ...limit && { contextWindow: limit },
                ...model.reasoning?.efforts.length && { efforts: model.reasoning.efforts.map(level => String(level.id)) },
                ...model.reasoning?.defaultEffort && { defaultEffort: model.reasoning.defaultEffort },
            };
        }) : []), [engines, catalog?.groups]);
    const operationEngines = useMemo(() => (doc?.engines ?? []).map(engine => ({
        ...engine, models: engine.id === NATIVE_ENGINE_ID ? nativeRows : engine.models,
    })), [doc?.engines, nativeRows]);
    const engineNames = useMemo(() => new Map(engines.map(engine => [engine.id, engine.name])), [engines]);
    const modelTotal = useMemo(() => countAvailableModels(doc?.engines, catalog), [doc?.engines, catalog]);
    const engineCount = doc ? doc.engines.length : catalog?.engines?.length;
    const providers = doc?.providers.filter(row => row.engine === current?.id) ?? [];
    const engineModelTotal = (engine) => {
        const keys = new Set();
        for (const row of [...engine.models, ...engine.preferences.models])
            keys.add(JSON.stringify([row.provider, row.id]));
        if (engine.id === NATIVE_ENGINE_ID)
            for (const row of nativeRows)
                keys.add(JSON.stringify([row.provider, row.id]));
        return keys.size;
    };
    const refreshAll = () => {
        if (editing || pending || manualRefresh || docPending)
            return;
        setManualRefresh(true);
        setOverviewNonce(value => value + 1);
        void loadDocument();
    };
    const save = async (preferences) => {
        if (pending || doc?.revision == null)
            return false;
        setPending(true);
        setError(undefined);
        setNotice(undefined);
        try {
            const next = await actions.save(preferences, doc.revision);
            if (!mounted.current)
                return false;
            setDoc(next);
            setDocVersion(value => value + 1);
            setNotice('settings.saved');
            setDirtySource(source => source === 'engine' ? null : source);
            setOverviewNonce(value => value + 1);
            return true;
        }
        catch (reason) {
            if (!mounted.current)
                return false;
            const code = errorCode(reason);
            setError(code === 'conflict' ? 'settings.conflict' : code === 'invalid' ? 'settings.invalid' : 'settings.saveError');
            return false;
        }
        finally {
            if (mounted.current)
                setPending(false);
        }
    };
    const openSwitch = async () => {
        if (pending || editing)
            return;
        setPending(true);
        setError(undefined);
        setNotice(undefined);
        try {
            await actions.openSwitch();
        }
        catch {
            if (mounted.current)
                setError('settings.openError');
        }
        finally {
            if (mounted.current)
                setPending(false);
        }
    };
    const saveDefaults = async (sessionDefaults) => {
        if (pending || doc?.revision == null)
            return false;
        setPending(true);
        setError(undefined);
        setNotice(undefined);
        try {
            const next = await actions.saveSessionDefaults(sessionDefaults, doc.revision);
            if (!mounted.current)
                return false;
            setDoc(next);
            setDocVersion(value => value + 1);
            setNotice('settings.saved');
            setDirtySource(source => source === 'defaults' ? null : source);
            return true;
        }
        catch (reason) {
            if (!mounted.current)
                return false;
            const code = errorCode(reason);
            setError(code === 'conflict' ? 'settings.conflict' : code === 'invalid' ? 'console.defaults.invalid' : 'settings.saveError');
            return false;
        }
        finally {
            if (mounted.current)
                setPending(false);
        }
    };
    const openTask = async (task) => {
        if (!overviewRequest || taskPending)
            return;
        setTaskPending(task.sessionId + ':open');
        setTaskMessage(undefined);
        try {
            await overviewRequest('open', task);
        }
        catch (reason) {
            if (!mounted.current)
                return;
            const code = errorCode(reason);
            setTaskMessage({ tone: 'error', text: code === 'unknown' ? t('console.actionErrorGeneric') : t('console.actionError', { code }) });
        }
        finally {
            if (mounted.current)
                setTaskPending(undefined);
        }
    };
    const stopTask = async (task, action) => {
        if (!overviewRequest || taskPending)
            return;
        setTaskPending(task.sessionId + ':' + action);
        setConfirmStop(undefined);
        setTaskMessage(undefined);
        try {
            await overviewRequest('stop', task.sessionId);
            if (!mounted.current)
                return;
            setTaskMessage({
                tone: 'ok',
                text: t(action === 'stop' ? 'console.tasks.stopped' : 'console.tasks.released'),
            });
            setOverviewNonce(value => value + 1);
        }
        catch (reason) {
            if (!mounted.current)
                return;
            const code = errorCode(reason);
            setTaskMessage({ tone: 'error', text: code === 'unknown' ? t('console.actionErrorGeneric') : t('console.actionError', { code }) });
            setOverviewNonce(value => value + 1);
        }
        finally {
            if (mounted.current)
                setTaskPending(undefined);
        }
    };
    const runCheck = async () => {
        if (checking || checkController.current)
            return;
        if (!overviewRequest) {
            setCheckError('unsupported');
            return;
        }
        const controller = new AbortController();
        checkController.current = controller;
        setChecking(true);
        setCheckError(undefined);
        setCheckNotice(undefined);
        try {
            const rows = await overviewRequest('check', undefined, controller.signal);
            controller.signal.throwIfAborted();
            if (!mounted.current || checkController.current !== controller)
                return;
            setChecks(Array.isArray(rows) ? rows : []);
            setCheckedAt(Date.now());
            setShowAllHealth(false);
        }
        catch (reason) {
            if (!mounted.current || checkController.current !== controller)
                return;
            if (controller.signal.aborted)
                setCheckNotice('console.health.cancelled');
            else
                setCheckError(errorCode(reason));
        }
        finally {
            if (checkController.current === controller) {
                checkController.current = null;
                if (mounted.current)
                    setChecking(false);
            }
        }
    };
    const autoCheckStarted = useRef(false);
    useEffect(() => {
        if (autoCheckStarted.current || !overviewRequest)
            return;
        autoCheckStarted.current = true;
        void runCheck();
    }, [overviewRequest]);
    const selectTab = (next) => {
        if (next === tab)
            return;
        if (tab === 'overview')
            setConfirmStop(undefined);
        setTab(next);
    };
    const selectFilter = (next) => {
        setMetricFilter(next);
        setMetricLimit(CALLS_PAGE);
    };
    const syncState = overviewError ? 'error' : overviewData ? 'live' : 'loading';
    const syncText = overviewError
        ? overviewData ? t('console.stale', { time: formatClock(overviewData.updatedAt) }) : t('console.syncError')
        : overviewData ? t('console.updated', { time: formatClock(overviewData.updatedAt) }) : t('console.syncing');
    const tasksValue = hasOverview ? String(busyTasks.length) : '—';
    const tasksUnit = hasOverview ? t('console.stat.tasksUnit', { total: sortedTasks.length }) : undefined;
    const tasksHint = !hasOverview
        ? overviewError ? t('console.stat.tasksUnavailableHint') : t('console.syncing')
        : busyTasks.length > 0 ? t('console.stat.tasksBusyHint')
            : idleTasks.length > 0 ? t('console.stat.tasksIdleHint', { n: idleTasks.length })
                : t('console.stat.tasksEmptyHint');
    const tasksTone = hasOverview && busyTasks.length > 0 ? 'info' : 'neutral';
    let healthValue;
    let healthHint;
    let healthTone;
    if (checking && !checks) {
        healthValue = t('console.stat.healthChecking');
        healthHint = t('console.stat.healthCheckingHint');
        healthTone = 'info';
    }
    else if (!checks || healthSummary.total === 0) {
        healthValue = t('console.stat.healthPending');
        healthHint = checks ? t('console.health.noRows') : checkError ? t('console.stat.healthRetryHint') : t('console.stat.healthPendingHint');
        healthTone = 'neutral';
    }
    else if (healthSummary.state === 'ok') {
        healthValue = t('console.stat.healthHealthy');
        healthHint = t('console.stat.healthHealthyHint', { healthy: healthSummary.healthy, total: healthSummary.total });
        healthTone = 'ok';
    }
    else if (healthSummary.state === 'critical') {
        healthValue = t('console.stat.healthCritical', { n: healthSummary.critical });
        healthHint = t('console.stat.healthUnverifiedHint', { healthy: healthSummary.healthy, warning: healthSummary.warning, unknown: healthSummary.unknown, critical: healthSummary.critical });
        healthTone = 'error';
    }
    else if (healthSummary.state === 'unknown') {
        healthValue = t('console.stat.healthUnverified', { n: healthSummary.unknown });
        healthHint = t('console.stat.healthUnverifiedHint', { healthy: healthSummary.healthy, warning: healthSummary.warning, unknown: healthSummary.unknown, critical: healthSummary.critical });
        healthTone = 'neutral';
    }
    else {
        healthValue = t('console.stat.healthWarning', { n: healthSummary.warning });
        healthHint = t('console.stat.healthUnverifiedHint', { healthy: healthSummary.healthy, warning: healthSummary.warning, unknown: healthSummary.unknown, critical: healthSummary.critical });
        healthTone = 'warn';
    }
    const enginesValue = engineCount === undefined ? '—' : String(engineCount);
    const enginesUnit = engineCount === undefined ? undefined : t('console.stat.enginesUnit');
    const enginesHint = doc
        ? modelTotal === undefined ? t('console.stat.modelsLoading') : t('console.stat.modelsHint', { n: modelTotal })
        : loadError
            ? catalog?.engines?.length ? t('console.stat.enginesFallbackHint') : t('console.stat.enginesUnavailableHint')
            : catalog?.engines?.length
                ? modelTotal === undefined ? t('console.stat.modelsLoading') : t('console.stat.modelsHint', { n: modelTotal })
                : t('console.syncing');
    const callsRate = hasOverview ? stat.successRate : undefined;
    const callsHint = !hasOverview
        ? overviewError ? t('console.stat.callsUnavailable') : t('console.syncing')
        : stat.total > 0 ? t('console.stat.callsHint', { total: stat.total, completed: stat.completed })
            : t('console.stat.callsEmpty');
    const callsTone = stat.total > 0 ? stat.issues > 0 ? 'warn' : 'ok' : 'neutral';
    const healthLabel = (tone) => tone === 'ok'
        ? t('console.health.ok') : tone === 'critical' ? t('console.health.critical')
        : tone === 'warn' ? t('console.health.warn') : t('console.health.unknown');
    const callLabel = (status) => status === 'completed'
        ? t('console.calls.completed') : status === 'failed' || status === 'error'
        ? t('console.calls.failed') : status === 'max-tokens'
        ? t('console.calls.truncated') : status === 'cancelled' || status === 'aborted'
        ? t('console.calls.cancelled') : status || '—';
    return (_jsxs("section", { className: ui.console, "aria-label": t('console.title'), children: [_jsxs("header", { className: ui.header, children: [_jsxs("div", { className: ui.heading, children: [_jsxs("div", { className: ui.titleRow, children: [_jsx("span", { className: ui.logo, "aria-hidden": true, children: _jsx(IconHubOutlineRegular, { size: 20 }) }), _jsx("h1", { children: t('console.title') })] }), _jsx("p", { className: ui.subtitle, children: t('console.subtitle') }), _jsxs("span", { className: ui.scope, children: [_jsx("span", { className: ui.scopeDot, "aria-hidden": true }), t('console.scope')] })] }), _jsxs("div", { className: ui.headerActions, children: [_jsx("span", { className: ui.sync, "data-state": syncState, children: syncText }), _jsx(Tooltip, { label: editing ? t('console.editingHint') : undefined, side: "bottom", delayMs: 250, maxWidth: 320, children: _jsx("span", { className: ui.tipWrap, children: _jsxs("button", { type: "button", className: `${ui.btn} ${ui.btnRefresh}`, disabled: editing || pending || manualRefresh || docPending, onClick: refreshAll, children: [_jsx(IconRefreshOutlineRegular, { className: ui.refreshIcon, "data-busy": manualRefresh || docPending || pending, size: 15, "aria-hidden": true }), t('console.refresh')] }) }) })] })] }), _jsx("div", { className: ui.tabs, role: "group", "aria-label": t('console.tabs.aria'), children: TABS.map(item => (_jsxs("button", { type: "button", className: ui.tab, "aria-pressed": tab === item.id, "aria-controls": `console-panel-${item.id}`, onClick: () => selectTab(item.id), children: [t(item.label), item.id === 'engines' && editing && _jsx("span", { className: ui.tabDot, "aria-hidden": true })] }, item.id))) }), editing && _jsxs("p", { className: ui.editingBanner, role: "status", children: [_jsx("span", { className: ui.editingDot, "aria-hidden": true }), t('console.editingHint')] }), _jsxs("div", { className: ui.kpis, children: [_jsxs("article", { className: ui.stat, "data-tone": tasksTone, "aria-label": t('console.stat.tasks'), children: [_jsxs("div", { className: ui.statTop, children: [_jsx("span", { className: ui.statIcon, "aria-hidden": true, children: _jsx(IconPlayOutlineRegular, { size: 16 }) }), _jsx("span", { className: ui.statLabel, children: t('console.stat.tasks') })] }), _jsxs("p", { className: ui.statValue, children: [_jsx("strong", { children: tasksValue }), tasksUnit && _jsx("span", { className: ui.statUnit, children: tasksUnit })] }), _jsx("p", { className: ui.statHint, children: tasksHint })] }), _jsxs("article", { className: ui.stat, "data-tone": healthTone, "aria-label": t('console.stat.health'), children: [_jsxs("div", { className: ui.statTop, children: [_jsx("span", { className: ui.statIcon, "aria-hidden": true, children: _jsx(IconShieldOutlineRegular, { size: 16 }) }), _jsx("span", { className: ui.statLabel, children: t('console.stat.health') })] }), _jsx("p", { className: ui.statValue, children: _jsx("strong", { className: ui.statPhrase, children: healthValue }) }), _jsx("p", { className: ui.statHint, children: healthHint })] }), _jsxs("article", { className: ui.stat, "data-tone": "neutral", "aria-label": t('console.stat.engines'), children: [_jsxs("div", { className: ui.statTop, children: [_jsx("span", { className: ui.statIcon, "aria-hidden": true, children: _jsx(IconHubOutlineRegular, { size: 16 }) }), _jsx("span", { className: ui.statLabel, children: t('console.stat.engines') })] }), _jsxs("p", { className: ui.statValue, children: [_jsx("strong", { children: enginesValue }), enginesUnit && _jsx("span", { className: ui.statUnit, children: enginesUnit })] }), _jsx("p", { className: ui.statHint, children: enginesHint })] }), _jsxs("article", { className: ui.stat, "data-tone": callsTone, "aria-label": t('console.stat.calls'), children: [_jsxs("div", { className: ui.statTop, children: [_jsx("span", { className: ui.statIcon, "aria-hidden": true, children: _jsx(IconCheckOutlineRegular, { size: 16 }) }), _jsx("span", { className: ui.statLabel, children: t('console.stat.calls') })] }), _jsxs("p", { className: ui.statValue, children: [_jsx("strong", { children: callsRate === undefined ? '—' : callsRate }), callsRate !== undefined && _jsx("span", { className: ui.statUnit, children: "%" })] }), _jsx("p", { className: ui.statHint, children: callsHint })] })] }), (overviewError || loadError) && _jsxs("div", { className: ui.alerts, children: [overviewError && (_jsxs("div", { className: ui.alert, "data-tone": "error", role: "alert", children: [_jsx("span", { className: ui.alertIcon, "aria-hidden": true, children: _jsx(IconWarningTriangleOutlineRegular, { size: 17 }) }), _jsxs("div", { className: ui.alertBody, children: [_jsx("strong", { children: t('console.overviewErrorTitle') }), _jsx("p", { children: t('console.overviewErrorBody', { code: overviewError }) })] }), _jsx("button", { type: "button", className: ui.btnSmall, onClick: () => setOverviewNonce(value => value + 1), children: t('console.retry') })] })), loadError && (_jsxs("div", { className: ui.alert, "data-tone": doc ? 'warning' : 'error', role: "alert", children: [_jsx("span", { className: ui.alertIcon, "aria-hidden": true, children: _jsx(IconWarningTriangleOutlineRegular, { size: 17 }) }), _jsxs("div", { className: ui.alertBody, children: [_jsx("strong", { children: doc ? t('console.configStale', { code: loadError }) : t('console.configErrorTitle') }), !doc && _jsx("p", { children: t('console.configErrorBody', { code: loadError }) })] }), _jsx("button", { type: "button", className: ui.btnSmall, disabled: docPending || editing || pending, onClick: () => { void loadDocument(); }, children: t('console.retry') })] }))] }), tab === 'overview' && (_jsxs("div", { id: "console-panel-overview", className: `${ui.tabPanel} ${ui.overviewGrid}`, children: [_jsxs("section", { className: `${ui.card} ${ui.tasksCard}`, "aria-labelledby": "console-tasks-title", children: [_jsxs("header", { className: ui.cardHead, children: [_jsxs("div", { children: [_jsx("h2", { id: "console-tasks-title", children: t('console.tasks.title') }), _jsx("p", { children: t('console.tasks.subtitle') })] }), hasOverview && _jsx("span", { className: ui.countBadge, children: t('console.tasks.summary', { busy: busyTasks.length, idle: idleTasks.length }) })] }), taskMessage && _jsx("p", { className: ui.feedback, "data-tone": taskMessage.tone, role: taskMessage.tone === 'error' ? 'alert' : 'status', children: taskMessage.text }), !hasOverview ? (_jsx("div", { className: ui.empty, children: _jsx("strong", { children: overviewError ? t('console.stat.tasksUnavailableHint') : t('console.syncing') }) })) : sortedTasks.length === 0 ? (_jsxs("div", { className: ui.empty, children: [_jsx("strong", { children: t('console.tasks.emptyTitle') }), _jsx("p", { children: t('console.tasks.emptyBody') })] })) : _jsxs(_Fragment, { children: [_jsx("ul", { className: ui.taskList, children: visibleTasks.map(task => {
                                            const busyKey = task.sessionId + ':' + (task.busy ? 'stop' : 'release');
                                            const openKey = task.sessionId + ':open';
                                            return (_jsxs("li", { className: ui.task, "data-busy": task.busy, children: [_jsxs("div", { className: ui.taskMain, children: [_jsxs("div", { className: ui.taskTitle, children: [_jsx("span", { className: ui.statusDot, "data-tone": task.busy ? 'info' : 'neutral', "aria-hidden": true }), _jsx("strong", { children: engineNames.get(task.engine) ?? task.engine }), _jsx("span", { className: ui.taskModel, children: task.model || '—' }), _jsx("span", { className: ui.badge, "data-tone": task.busy ? 'info' : 'neutral', children: task.busy ? t('console.tasks.running') : t('console.tasks.idle') })] }), _jsx(Tooltip, { label: task.sessionId, side: "top", delayMs: 250, maxWidth: 360, children: _jsx("span", { className: ui.meta, children: t('console.tasks.session', { id: shortId(task.sessionId) }) }) })] }), task.busy && confirmStop === task.sessionId ? (_jsxs("div", { className: ui.confirm, role: "group", "aria-label": t('console.tasks.confirmTitle'), children: [_jsxs("div", { children: [_jsx("strong", { children: t('console.tasks.confirmTitle') }), _jsx("p", { children: t('console.tasks.confirmBody') })] }), _jsx("button", { type: "button", className: `${ui.btn} ${ui.btnDanger}`, disabled: !!taskPending, onClick: () => { void stopTask(task, 'stop'); }, children: t('console.tasks.confirm') }), _jsx("button", { type: "button", className: ui.btn, disabled: !!taskPending, onClick: () => setConfirmStop(undefined), children: t('console.tasks.cancel') })] })) : (_jsxs("div", { className: ui.taskActions, children: [_jsx("button", { type: "button", className: ui.btn, disabled: !!taskPending, onClick: () => { void openTask(task); }, children: t('console.tasks.open') }), task.busy ? (_jsx("button", { type: "button", className: `${ui.btn} ${ui.btnDangerQuiet}`, disabled: !!taskPending, onClick: () => { setTaskMessage(undefined); setConfirmStop(task.sessionId); }, children: t('console.tasks.stop') })) : (_jsx("button", { type: "button", className: ui.btn, disabled: !!taskPending, onClick: () => { void stopTask(task, 'release'); }, children: taskPending === busyKey ? t('console.syncing') : t('console.tasks.release') }))] })), taskPending === openKey && _jsx("span", { className: ui.meta, children: t('console.syncing') })] }, task.sessionId));
                                        }) }), sortedTasks.length > TASKS_INITIAL && _jsx("div", { className: ui.moreRow, children: _jsx("button", { type: "button", className: ui.btn, onClick: () => setShowAllTasks(value => !value), children: showAllTasks ? t('console.tasks.showLess') : t('console.tasks.showMore', { n: sortedTasks.length - TASKS_INITIAL }) }) })] })] }), _jsxs("section", { className: `${ui.card} ${ui.healthCard}`, "aria-labelledby": "console-health-title", children: [_jsxs("header", { className: ui.cardHead, children: [_jsxs("div", { children: [_jsx("h2", { id: "console-health-title", children: t('console.health.title') }), _jsx("p", { children: checkedAt ? t('console.health.checkedAt', { time: formatClock(checkedAt) }) : t('console.health.subtitle') })] }), checking ? (_jsx("button", { type: "button", className: ui.btn, onClick: () => checkController.current?.abort(), children: t('console.health.cancel') })) : (_jsx("button", { type: "button", className: `${ui.btn} ${!checks ? ui.btnPrimary : ''}`, disabled: !overviewRequest, onClick: () => { void runCheck(); }, children: checkError ? t('console.health.retry') : checks ? t('console.health.recheck') : t('console.health.check') }))] }), checking && _jsxs("p", { className: ui.statusLine, role: "status", children: [_jsx("span", { className: ui.spinner, "aria-hidden": true }), t('console.health.checkingBody')] }), checkNotice && _jsx("p", { className: ui.feedback, "data-tone": "ok", role: "status", children: t(checkNotice) }), checkError && _jsxs("div", { className: ui.inlineError, role: "alert", children: [_jsx(IconWarningTriangleOutlineRegular, { size: 15, "aria-hidden": true }), _jsx("span", { children: checkError === 'unknown' ? t('console.health.errorGeneric') : t('console.health.error', { code: checkError }) })] }), !checks ? (!checking && !checkError && _jsxs("div", { className: ui.empty, children: [_jsx("strong", { children: t('console.health.emptyTitle') }), _jsx("p", { children: t('console.health.emptyBody') })] })) : assessments.length === 0 ? (_jsx("div", { className: ui.empty, children: _jsx("p", { children: t('console.health.noRows') }) })) : (_jsxs(_Fragment, { children: [_jsx("p", { className: ui.healthSummaryLine, role: "status", children: t('console.health.summary', {
                                            healthy: healthSummary.healthy, warning: healthSummary.warning,
                                            unknown: healthSummary.unknown, critical: healthSummary.critical,
                                        }) }), shownHealth.length === 0 ? (_jsx("div", { className: ui.empty, children: _jsx("p", { children: t('console.health.noAttention') }) })) : (_jsx("ul", { className: ui.healthList, "data-health-scope": showAllHealth ? 'all' : 'attention', children: shownHealth.map(row => (_jsxs("li", { className: ui.healthRow, "data-tone": row.tone, children: [_jsxs("div", { className: ui.healthHead, children: [_jsx("strong", { children: row.name }), _jsx("span", { className: ui.badge, "data-tone": row.tone, children: healthLabel(row.tone) })] }), _jsx("dl", { className: ui.fields, children: row.fields.map(field => (_jsxs("div", { className: ui.field, children: [_jsxs("dt", { children: [_jsx("span", { className: ui.statusDot, "data-tone": field.tone, "aria-hidden": true }), t(FIELD_LABELS[field.key])] }), _jsx("dd", { children: field.value })] }, field.key))) })] }, row.name))) })), _jsx("div", { className: ui.moreRow, children: _jsx("button", { type: "button", className: ui.btn, "aria-expanded": showAllHealth, onClick: () => { setShowAllHealth(value => !value); }, children: showAllHealth ? t('console.health.showAttention') : t('console.health.showAll', { n: assessments.length }) }) })] }))] }), _jsxs("section", { className: `${ui.card} ${ui.callsCard}`, "aria-labelledby": "console-calls-title", children: [_jsxs("header", { className: ui.cardHead, children: [_jsxs("div", { children: [_jsx("h2", { id: "console-calls-title", children: t('console.calls.title') }), _jsx("p", { children: t('console.calls.subtitle') })] }), _jsx("div", { className: ui.segments, role: "group", "aria-label": t('console.calls.filterAria'), children: [
                                            ['all', 'console.calls.filterAll'], ['completed', 'console.calls.filterCompleted'], ['issues', 'console.calls.filterIssues'],
                                        ].map(([id, key]) => (_jsx("button", { type: "button", className: ui.segment, "aria-pressed": metricFilter === id, onClick: () => selectFilter(id), children: t(key) }, id))) })] }), !hasOverview ? (_jsx("div", { className: ui.empty, children: _jsx("strong", { children: overviewError ? t('console.stat.callsUnavailable') : t('console.syncing') }) })) : stat.total === 0 ? (_jsxs("div", { className: ui.empty, children: [_jsx("strong", { children: t('console.calls.emptyTitle') }), _jsx("p", { children: t('console.calls.emptyBody') })] })) : filteredMetrics.length === 0 ? (_jsx("div", { className: ui.empty, children: _jsx("p", { children: t('console.calls.noMatch') }) })) : _jsxs(_Fragment, { children: [_jsx("ol", { className: ui.callList, children: visibleMetrics.map((row, index) => {
                                            const tone = callTone(row.status);
                                            return (_jsxs("li", { className: ui.call, "data-tone": tone, children: [_jsxs("div", { className: ui.callHead, children: [_jsx("span", { className: ui.statusDot, "data-tone": tone, "aria-hidden": true }), _jsxs("strong", { children: [row.engine, " \u00B7 ", row.model] }), _jsx("span", { className: ui.badge, "data-tone": tone, children: callLabel(row.status) }), _jsx("span", { className: ui.callTime, children: formatClock(row.started) })] }), _jsxs("div", { className: ui.callMetrics, children: [_jsx("span", { children: t('console.calls.duration', { value: formatDuration(row.durationMs) }) }), _jsx("span", { children: t('console.calls.firstToken', { value: formatDuration(row.firstMs) }) }), _jsx("span", { children: t('console.calls.tokens', { input: formatCount(row.input), output: formatCount(row.output) }) }), _jsx("span", { children: t('console.calls.cost', { cost: formatCost(row.costUsd) }) })] })] }, row.started + '\u0000' + row.sessionId + '\u0000' + index));
                                        }) }), metricRemaining > 0 && _jsx("div", { className: ui.moreRow, children: _jsx("button", { type: "button", className: ui.btn, onClick: () => setMetricLimit(value => value + Math.min(10, metricRemaining)), children: t('console.calls.more', { n: Math.min(10, metricRemaining) }) }) })] })] })] })), _jsxs("div", { id: "console-panel-engines", className: `${ui.tabPanel} ${ui.enginesPanel}`, hidden: tab !== 'engines', children: [_jsxs("header", { className: ui.sectionHead, children: [_jsx("h2", { children: t('console.engines.title') }), _jsx("p", { children: t('console.engines.subtitle') })] }), doc && _jsx("section", { className: `${ui.card} ${ui.defaultsCard}`, "aria-labelledby": "console-defaults-title", children: _jsx(SessionDefaultsEditor, { defaults: doc.sessionDefaults ?? {}, engines: doc.engines, nativeModels: nativeRows, writable: doc.revision !== null, pending: pending, blocked: dirtySource === 'engine', onEdit: dirty => {
                                setDirtySource(source => dirty ? 'defaults' : source === 'defaults' ? null : source);
                                setNotice(undefined);
                                if (error !== 'settings.conflict')
                                    setError(undefined);
                            }, onSave: saveDefaults, t: t }, 'defaults/' + String(doc.revision) + '/' + String(docVersion)) }), doc && error && _jsx("p", { role: "alert", className: ui.error, children: t(error) }), doc && notice && _jsx("p", { role: "status", className: ui.notice, children: t(notice) }), !doc ? (_jsx("div", { className: `${ui.card} ${ui.placeholder}`, children: _jsx("p", { children: docPending ? t('settings.loading') : t('console.engines.unavailable') }) })) : current ? (_jsxs("div", { className: ui.enginesLayout, children: [_jsx("div", { className: ui.roster, role: "group", "aria-label": t('console.engines.listAria'), children: _jsx("ul", { className: ui.rosterList, children: doc.engines.map(engine => {
                                        const selected = engine.id === current.id;
                                        const native = engine.id === NATIVE_ENGINE_ID;
                                        const preferred = engine.preferences.preferred;
                                        const route = preferred
                                            ? preferred.provider + ' / ' + preferred.model
                                            : engine.provider ? engine.provider + ' / ' + engine.model : t('console.engines.nativeRoute');
                                        return (_jsx("li", { children: _jsxs("button", { type: "button", className: ui.rosterItem, "aria-pressed": selected, disabled: (editing && !selected) || pending || docPending, onClick: () => {
                                                    if (selected)
                                                        return;
                                                    setFocus(engine.id);
                                                    setNotice(undefined);
                                                    setError(undefined);
                                                }, children: [_jsxs("span", { className: ui.rosterTop, children: [_jsx("strong", { children: engine.name }), selected && _jsx("span", { className: ui.currentMark, "aria-hidden": true, children: _jsx(IconCheckOutlineRegular, { size: 15 }) })] }), _jsx("span", { className: ui.rosterRoute, children: route }), _jsxs("span", { className: ui.rosterMeta, children: [_jsx("span", { children: native ? t('console.engines.kindNative') : t('console.engines.kindExternal') }), _jsx("span", { children: t('console.engines.modelCount', { n: engineModelTotal(engine) }) })] })] }) }, engine.id));
                                    }) }) }), _jsxs("article", { className: ui.detailPanel, "aria-label": current.name, children: [_jsxs("header", { className: ui.detailHead, children: [_jsx("h2", { children: current.name }), _jsx("span", { className: ui.badge, "data-tone": "neutral", children: current.id === NATIVE_ENGINE_ID ? t('console.engines.kindNative') : t('console.engines.kindExternal') })] }), doc.revision === null && _jsx("p", { className: ui.readonly, children: t('settings.readonly') }), _jsx(EngineEditor, { engine: current, models: current.id === NATIVE_ENGINE_ID ? nativeRows : current.models, writable: doc.revision !== null, pending: pending, blocked: dirtySource === 'defaults', onSave: save, onEdit: dirty => {
                                            if (dirty)
                                                setFocus(current.id);
                                            setDirtySource(source => dirty ? 'engine' : source === 'engine' ? null : source);
                                            setNotice(undefined);
                                            if (error !== 'settings.conflict')
                                                setError(undefined);
                                        }, t: t }, current.id + '/' + String(doc.revision) + '/' + String(docVersion)), (providers.length > 0 || doc.canOpenSwitch) && _jsxs("section", { className: ui.switchCard, "aria-label": "CC Switch", children: [_jsxs("div", { className: ui.switchHead, children: [_jsx("h3", { children: "CC Switch" }), doc.canOpenSwitch && _jsx("button", { type: "button", className: ui.btn, disabled: pending || editing, onClick: () => { void openSwitch(); }, children: t('settings.open') })] }), providers.length > 0 && _jsxs(_Fragment, { children: [_jsx("ul", { className: ui.providers, children: providers.map(row => (_jsxs("li", { "data-active": row.current, children: [row.current && _jsx(IconCheckOutlineRegular, { size: 14, "aria-hidden": true }), _jsx("span", { children: row.name }), row.current && _jsx("span", { className: ui.providerCurrent, children: t('settings.current') })] }, row.id))) }), _jsx("p", { className: ui.hint, children: t('settings.providers') })] })] })] })] })) : _jsx("div", { className: `${ui.card} ${ui.placeholder}`, children: _jsx("p", { children: t('console.advanced.noEngines') }) })] }), tab === 'advanced' && (_jsxs("div", { id: "console-panel-advanced", className: ui.tabPanel, children: [_jsxs("header", { className: ui.sectionHead, children: [_jsx("h2", { children: t('console.advanced.title') }), _jsx("p", { children: t('console.advanced.subtitle') })] }), !doc ? (_jsx("div", { className: `${ui.card} ${ui.placeholder}`, children: _jsx("p", { children: docPending ? t('settings.loading') : t('console.engines.unavailable') }) })) : !current ? (_jsx("div", { className: `${ui.card} ${ui.placeholder}`, children: _jsx("p", { children: t('console.advanced.noEngines') }) })) : (_jsxs("div", { className: `${ui.card} ${ui.advancedCard}`, children: [_jsxs("div", { className: ui.targets, children: [_jsxs("label", { children: [_jsx("span", { children: t('console.advanced.targetEngine') }), _jsx("select", { value: current.id, disabled: editing || pending || docPending, onChange: event => {
                                                    setFocus(event.target.value);
                                                    setNotice(undefined);
                                                    setError(undefined);
                                                }, children: doc.engines.map(engine => _jsx("option", { value: engine.id, children: engine.name }, engine.id)) })] }), _jsxs("label", { children: [_jsx("span", { children: t('console.advanced.targetSession') }), _jsxs("select", { value: targetSessionId, disabled: editing, onChange: event => {
                                                    setTargetSessionId(event.target.value);
                                                    setTaskMessage(undefined);
                                                }, children: [_jsx("option", { value: "", children: t('console.advanced.noSessionOption') }), sortedTasks.map(task => (_jsx("option", { value: task.sessionId, children: `${engineNames.get(task.engine) ?? task.engine} · ${task.model || '—'} · ${shortId(task.sessionId)}` }, task.sessionId)))] })] })] }), !sortedTasks.length && _jsx("p", { className: ui.hint, children: t('console.advanced.noTasksOption') }), !targetSessionId && _jsx("p", { className: ui.hint, children: t('console.advanced.needSession') }), overviewRequest ? (_jsx(Operations, { request: overviewRequest, sessionId: targetSessionId || undefined, current: current, engines: operationEngines, providers: providers, snapshot: operationSnapshot, editing: editing || pending || docPending, refresh: () => {
                                    setOverviewNonce(value => value + 1);
                                    void loadDocument();
                                } })) : _jsx("p", { className: ui.hint, children: t('console.advanced.unsupported') })] }))] }))] }));
}
export function EnginePanelIcon({ size }) {
    return _jsx(IconHubOutlineRegular, { size: size });
}
//# sourceMappingURL=EnginePanel.js.map