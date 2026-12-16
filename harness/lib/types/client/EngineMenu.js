import { jsx as _jsx, jsxs as _jsxs } from "react/jsx-runtime";
/** Engine row and engine list inside the composer model menu. */
import { useState } from 'react';
import { IconCheckOutlineRegular, IconChevronRightOutlineRegular } from '@deepseek-ai/dsh-client-ui-primitives/client';
import { ENGINE_PANE_KEY, activeEngine, pickEngine } from "./route.js";
import css from './EngineMenu.module.css';
function LockMark() {
    return (_jsxs("svg", { className: css.lock, viewBox: "0 0 16 16", fill: "none", stroke: "currentColor", strokeWidth: "1.4", strokeLinecap: "round", "aria-hidden": "true", children: [_jsx("rect", { x: "3.5", y: "7", width: "9", height: "6.5", rx: "1.6" }), _jsx("path", { d: "M5.5 7V5.1a2.5 2.5 0 0 1 5 0V7" })] }));
}
/**
 * Show the current engine and open its list.
 * @param props - roster, pane navigation, and locale.
 * @returns the row when the host published an engine roster.
 */
export function EngineRow({ useProjection, useCatalog, locked, openPane, t }) {
    const roster = useProjection('harnessEngines');
    const selection = useProjection('modelSelection');
    const lock = useProjection('modelSelectionLock');
    const catalog = useCatalog(value => value);
    const engines = catalog?.engines ?? roster?.engines ?? [];
    // A blank Session inherits the Host default without a model/selection record.
    const active = activeEngine(engines, lock?.selection?.provider ?? selection?.next?.provider ?? catalog?.default?.provider);
    if (engines.length === 0 || active === undefined)
        return null;
    return (_jsxs("button", { type: "button", role: "menuitem", className: css.summary, "data-model-menu-pane": ENGINE_PANE_KEY, disabled: locked || !!lock?.selection, title: lock?.selection ? t('panel.locked') : undefined, "aria-label": t(lock?.selection ? 'engine.ariaLocked' : 'engine.aria', { engine: active.name }), onClick: () => { openPane({ key: ENGINE_PANE_KEY, title: t('engine.menu') }); }, children: [_jsx("span", { className: css.label, children: t('engine.menu') }), _jsx("span", { className: css.value, children: active.name }), lock?.selection ? _jsxs("span", { className: css.locked, children: [_jsx(LockMark, {}), t('engine.locked')] })
                : _jsx(IconChevronRightOutlineRegular, { className: css.chevron, "aria-hidden": "true" })] }));
}
/**
 * List engines and record the chosen engine's model.
 * @param props - roster, catalog, selection, and locale.
 * @returns the list when the host published an engine roster.
 */
export function EnginePane({ useProjection, useCatalog, locked, dismiss, reportFailure, selectEngine, t, }) {
    const roster = useProjection('harnessEngines');
    const recorded = useProjection('modelSelection')?.next;
    const lock = useProjection('modelSelectionLock');
    const catalog = useCatalog(value => value);
    const selection = lock?.selection ?? recorded ?? catalog?.default ?? null;
    const engines = catalog?.engines ?? roster?.engines ?? [];
    const active = activeEngine(engines, selection?.provider);
    const [pending, setPending] = useState(false);
    if (engines.length === 0)
        return null;
    const choose = (id) => {
        const engine = engines.find(entry => entry.id === id);
        if (engine === undefined || pending || locked || lock?.selection)
            return;
        const pick = pickEngine(engine, engines, selection, catalog?.groups ?? []);
        if (pick.action === 'close') {
            dismiss();
            return;
        }
        if (pick.action === 'none')
            return;
        setPending(true);
        void selectEngine(pick.selection).then((failure) => {
            if (failure !== null)
                reportFailure(t('error.action', { message: failure }));
            else
                dismiss();
        }, (error) => {
            reportFailure(t('error.action', { message: error instanceof Error ? error.message : String(error) }));
        }).finally(() => { setPending(false); });
    };
    return (_jsx("div", { className: css.list, role: "menu", "aria-label": t('engine.menu'), children: engines.map(engine => {
            const selected = engine.id === active?.id;
            return (_jsxs("button", { type: "button", role: "menuitemradio", "aria-checked": selected, className: css.option, disabled: locked || !!lock?.selection || pending, title: lock?.selection ? t('panel.locked') : undefined, autoFocus: selected, onClick: () => { choose(engine.id); }, children: [_jsx("span", { className: css.name, children: engine.name }), _jsx("span", { className: css.check, children: selected ? _jsx(IconCheckOutlineRegular, {}) : null })] }, engine.id));
        }) }));
}
//# sourceMappingURL=EngineMenu.js.map