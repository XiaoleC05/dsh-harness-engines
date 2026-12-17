import { jsx as _jsx, jsxs as _jsxs, Fragment as _Fragment } from "react/jsx-runtime";
/** Engine row and engine list inside the composer model menu. */
import { useState } from 'react';
import { IconCheckOutlineRegular, IconChevronRightOutlineRegular } from '@deepseek-ai/dsh-client-ui-primitives/client';
import { ENGINE_PANE_KEY, activeEngine, pickEngine, routeDetails } from "./route.js";
import css from './EngineMenu.module.css';
function LockMark() {
    return (_jsxs("svg", { className: css.lock, viewBox: "0 0 16 16", fill: "none", stroke: "currentColor", strokeWidth: "1.4", strokeLinecap: "round", "aria-hidden": "true", children: [_jsx("rect", { x: "3.5", y: "7", width: "9", height: "6.5", rx: "1.6" }), _jsx("path", { d: "M5.5 7V5.1a2.5 2.5 0 0 1 5 0V7" })] }));
}
/**
 * Show the current engine and its selection state, then open its list.
 * A Session-locked row stays reachable so its read-only engine list remains available.
 * @param props - roster, pane navigation, and locale.
 * @returns the row when the host published an engine roster.
 */
export function EngineRow({ useProjection, useCatalog, locked: hostLocked, openPane, t }) {
    const roster = useProjection('harnessEngines');
    const recorded = useProjection('modelSelection')?.next ?? null;
    const lock = useProjection('modelSelectionLock');
    const catalog = useCatalog(value => value);
    const engines = catalog?.engines ?? roster?.engines ?? [];
    const lockPending = lock === undefined;
    const sessionLocked = lock?.selection != null;
    // A blank Session inherits the Host default without a model/selection record.
    const selection = lock?.selection ?? recorded ?? catalog?.default ?? null;
    const active = activeEngine(engines, selection?.provider);
    if (engines.length === 0 || active === undefined)
        return null;
    const state = lockPending ? 'pending' : sessionLocked ? 'locked' : selection !== null ? 'selected' : 'unselected';
    const aria = lockPending
        ? t('engine.ariaPending', { engine: active.name })
        : sessionLocked
            ? t('engine.ariaLocked', { engine: active.name })
            : selection !== null
                ? t('engine.ariaSelected', { engine: active.name })
                : t('engine.ariaUnselected', { engine: active.name });
    return (_jsxs("button", { type: "button", role: "menuitem", className: css.summary, "data-model-menu-pane": ENGINE_PANE_KEY, "data-engine-state": state, disabled: hostLocked || lockPending, title: lockPending ? t('engine.lockPending') : sessionLocked ? t('panel.locked') : t('engine.lockHint'), "aria-label": aria, onClick: () => { openPane({ key: ENGINE_PANE_KEY, title: t('engine.menu') }); }, children: [_jsx("span", { className: css.label, children: t('engine.menu') }), _jsx("span", { className: css.value, children: active.name }), lockPending ? (_jsx("span", { className: css.state, "aria-busy": "true", children: t('engine.lockPending') })) : sessionLocked ? (_jsxs("span", { className: css.locked, children: [_jsx(LockMark, {}), t('engine.locked')] })) : (_jsxs(_Fragment, { children: [_jsx("span", { className: css.state, children: selection !== null ? t('engine.selected') : t('engine.unselected') }), _jsx(IconChevronRightOutlineRegular, { className: css.chevron, "aria-hidden": "true" })] }))] }));
}
/**
 * List engines, record the chosen engine's model, and explicitly lock the displayed route.
 * Once the Session is locked, the same pane lists every engine as read-only.
 * @param props - roster, catalog, selection, lock action, and locale.
 * @returns the pane when the host published an engine roster or a locked selection.
 */
export function EnginePane({ useProjection, useCatalog, locked: hostLocked, dismiss, reportFailure, selectEngine, lockSelection, t, }) {
    const roster = useProjection('harnessEngines');
    const recorded = useProjection('modelSelection')?.next ?? null;
    const lock = useProjection('modelSelectionLock');
    const catalog = useCatalog(value => value);
    const lockPending = lock === undefined;
    const sessionLocked = lock?.selection != null;
    const selection = lockPending ? null : lock?.selection ?? recorded ?? catalog?.default ?? null;
    const engines = catalog?.engines ?? roster?.engines ?? [];
    const groups = catalog?.groups ?? [];
    const details = routeDetails({ engines, selection, groups });
    const active = activeEngine(engines, selection?.provider);
    const [pending, setPending] = useState(null);
    if (engines.length === 0 && selection === null)
        return null;
    if (lockPending) {
        return (_jsxs("div", { className: css.pane, "data-engine-state": "pending", children: [_jsxs("div", { className: css.paneHead, children: [_jsx("span", { className: css.currentLabel, children: t('engine.current') }), _jsx("span", { className: css.state, role: "status", "aria-busy": "true", children: t('engine.lockPending') })] }), engines.length > 0 ? (_jsx("div", { className: css.list, role: "menu", "aria-label": t('engine.menu'), children: engines.map(engine => (_jsx("button", { type: "button", role: "menuitemradio", "aria-checked": false, className: css.option, disabled: true, children: _jsx("span", { className: css.name, children: engine.name }) }, engine.id))) })) : null] }));
    }
    const engineName = details?.engine ?? selection?.provider;
    const modelName = details?.model ?? selection?.model;
    const effortName = details?.effort ?? t('engine.effortDefault');
    const choose = (id) => {
        const engine = engines.find(entry => entry.id === id);
        if (engine === undefined || pending !== null || hostLocked || lockPending || sessionLocked)
            return;
        const pick = pickEngine(engine, engines, selection, groups);
        if (pick.action === 'close') {
            dismiss();
            return;
        }
        if (pick.action === 'none')
            return;
        setPending('select');
        void selectEngine(pick.selection).then((failure) => {
            if (failure !== null)
                reportFailure(t('error.action', { message: failure }));
            // 保持面板打开，显式锁定只需再点一次。
        }, (error) => {
            reportFailure(t('error.action', { message: error instanceof Error ? error.message : String(error) }));
        }).finally(() => { setPending(null); });
    };
    const lockNow = () => {
        if (pending !== null || hostLocked || lockPending || sessionLocked || selection === null)
            return;
        setPending('lock');
        void lockSelection(selection).then((failure) => {
            if (failure !== null)
                reportFailure(t('error.lock', { message: failure }));
        }, (error) => {
            reportFailure(t('error.lock', { message: error instanceof Error ? error.message : String(error) }));
        }).finally(() => { setPending(null); });
    };
    const summary = selection === null ? null : (_jsxs("dl", { className: css.details, children: [_jsxs("div", { className: css.detailRow, children: [_jsx("dt", { children: t('engine.field.engine') }), _jsx("dd", { "data-engine-detail": "engine", children: engineName })] }), _jsxs("div", { className: css.detailRow, children: [_jsx("dt", { children: t('engine.field.model') }), _jsx("dd", { "data-engine-detail": "model", children: modelName })] }), _jsxs("div", { className: css.detailRow, children: [_jsx("dt", { children: t('engine.field.effort') }), _jsx("dd", { "data-engine-detail": "effort", children: effortName })] })] }));
    if (sessionLocked) {
        return (_jsx("div", { className: css.pane, "data-engine-state": "locked", children: engines.length > 0 ? (_jsx("div", { className: css.list, role: "menu", "aria-label": t('engine.menu'), children: engines.map(engine => (_jsxs("button", { type: "button", role: "menuitemradio", "aria-checked": engine.id === active?.id, className: css.option, disabled: true, children: [_jsx("span", { className: css.name, children: engine.name }), _jsxs("span", { className: css.locked, children: [_jsx(LockMark, {}), t('engine.locked')] })] }, engine.id))) })) : summary }));
    }
    return (_jsxs("div", { className: css.pane, "data-engine-state": selection === null ? 'unselected' : 'selected', children: [_jsxs("div", { className: css.paneHead, children: [_jsx("span", { className: css.currentLabel, children: t('engine.current') }), _jsx("span", { className: css.state, role: "status", children: selection === null ? t('engine.unselected') : t('engine.selected') })] }), summary ?? _jsx("p", { className: css.none, children: t('engine.none') }), engines.length > 0 && (_jsx("div", { className: css.list, role: "menu", "aria-label": t('engine.menu'), children: engines.map(engine => {
                    const selected = engine.id === active?.id;
                    return (_jsxs("button", { type: "button", role: "menuitemradio", "aria-checked": selected, className: css.option, disabled: hostLocked || pending !== null, autoFocus: selected, onClick: () => { choose(engine.id); }, children: [_jsx("span", { className: css.name, children: engine.name }), _jsx("span", { className: css.check, children: selected ? _jsx(IconCheckOutlineRegular, {}) : null })] }, engine.id));
                }) })), _jsx("div", { className: css.actions, children: _jsxs("button", { type: "button", className: css.primary, disabled: hostLocked || selection === null || pending !== null, "aria-busy": pending === 'lock' || undefined, title: selection === null ? t('engine.lockNeedSelection') : t('engine.lockHint'), onClick: lockNow, children: [_jsx(LockMark, {}), pending === 'lock' ? t('engine.locking') : t('engine.lock')] }) }), _jsx("p", { className: css.hint, children: selection === null ? t('engine.lockNeedSelection') : t('engine.lockHint') })] }));
}
//# sourceMappingURL=EngineMenu.js.map