import { jsx as _jsx, jsxs as _jsxs } from "react/jsx-runtime";
import { IconCheckOutlineRegular, IconHubOutlineRegular } from '@deepseek-ai/dsh-client-ui-primitives/client';
import { activeEngine, routeSummary } from "./route.js";
import css from './EnginePanel.module.css';
/** Panel id shared by the `main` occupant and the sidebar launcher. */
export const PANEL_ID = 'harness-engines';
/**
 * Render the panel body slot inside the main column.
 * @param props - the declared body slot.
 * @returns the body, or nothing while no registration exists.
 */
export function EnginePanelFrame({ renderSlot }) {
    return _jsx("div", { className: css.frame, children: renderSlot('harness.panel', {}) });
}
/**
 * Show the engine roster of the main Session and which one it is bound to.
 * @param props - projections, catalog, and locale.
 * @returns the roster, or the reason there is nothing to show.
 */
export function EnginePanelBody({ sessionId, useProjection, useCatalog, t }) {
    const roster = useProjection('harnessEngines');
    const recorded = useProjection('modelSelection')?.next ?? null;
    const lock = useProjection('modelSelectionLock');
    const catalog = useCatalog(value => value);
    if (sessionId === undefined)
        return _jsx("p", { className: css.empty, children: t('panel.noSession') });
    const engines = roster?.engines ?? [];
    if (engines.length === 0)
        return _jsx("p", { className: css.empty, children: t('panel.empty') });
    const selection = lock?.selection ?? recorded;
    const active = selection === null ? undefined : activeEngine(engines, selection.provider);
    const summary = routeSummary({ engines, selection, groups: catalog?.groups ?? [] });
    const locked = lock !== null && lock !== undefined;
    return (_jsxs("section", { className: css.panel, "aria-label": t('panel.title'), children: [_jsxs("header", { className: css.head, children: [_jsx("h2", { className: css.title, children: t('panel.title') }), _jsx("p", { className: css.summary, children: summary ?? t('panel.unbound') })] }), _jsx("ul", { className: css.list, children: engines.map((engine) => {
                    const selected = engine.id === active?.id;
                    return (_jsxs("li", { className: css.option, "aria-current": selected ? 'true' : undefined, children: [_jsx("span", { className: css.name, children: engine.name }), _jsx("span", { className: css.detail, children: selected && selection !== null
                                    ? `${selection.provider}/${selection.model}`
                                    : engine.provider === '' ? t('panel.native') : `${engine.provider}/${engine.model}` }), _jsx("span", { className: css.check, "aria-hidden": "true", children: selected ? _jsx(IconCheckOutlineRegular, { size: 14 }) : null })] }, engine.id));
                }) }), _jsx("p", { className: css.hint, children: locked ? t('panel.locked') : t('panel.hint') })] }));
}
/**
 * Sidebar launcher icon of the engine panel.
 * @param props - requested square edge.
 * @returns the hub glyph.
 */
export function EnginePanelIcon({ size }) {
    return _jsx(IconHubOutlineRegular, { size: size });
}
//# sourceMappingURL=EnginePanel.js.map