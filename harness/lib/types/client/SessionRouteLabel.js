import { jsx as _jsx } from "react/jsx-runtime";
/** 会话标题仅保留路由，活动由原生面板管理。 */
import { useEffect } from 'react';
import { routeDetails } from "./route.js";
import css from './SessionRouteLabel.module.css';
import { Tooltip } from "./Tooltip.js";
/** An unbound subagent does not inherit the main session's default model. */
function useSessionRoute({ sessionId, useProjection, useSession, useSessions, useCatalog, }) {
    const lock = useProjection('modelSelectionLock');
    const recorded = useProjection('modelSelection')?.next ?? null;
    const catalog = useCatalog(value => value);
    const addressed = useSession(snapshot => snapshot.subagent !== null);
    const listed = useSessions(state => state.byId[sessionId]?.origin === 'subagent');
    const selection = lock?.selection ?? recorded ?? (addressed || listed ? null : catalog?.default ?? null);
    return { selection, groups: catalog?.groups ?? [], engines: catalog?.engines, locked: !!lock?.selection };
}
export function SessionRouteLabel(props) {
    const roster = props.useProjection('harnessEngines');
    const route = useSessionRoute(props);
    const engines = route.engines ?? roster?.engines;
    const details = routeDetails({ ...route, engines });
    useLockedModelSeat(route.locked);
    if (details === undefined)
        return null;
    const parts = [details.engine, details.model, details.effort].filter((part) => part !== undefined);
    const summary = parts.join('，');
    const segments = [details.engine, details.model, details.effort];
    return (_jsx(Tooltip, { label: route.locked ? `${summary}（${props.t('panel.locked')}）` : summary, side: "bottom", delayMs: 250, maxWidth: 360, children: _jsx("span", { className: css.label, "aria-label": props.t('header.aria', { summary }), children: segments.map((part, index) => part === undefined ? null : (_jsx("span", { className: css.part, "data-route-detail": ['engine', 'model', 'effort'][index], children: part }, index))) }) }));
}
/** The host model seat stays interactive when this plugin locks a Session; mirror that lock onto its trigger. */
function useLockedModelSeat(locked) {
    useEffect(() => {
        if (!locked || typeof document === 'undefined')
            return;
        const owned = new Set();
        const seal = () => {
            for (const button of document.querySelectorAll('button[aria-haspopup="menu"]')) {
                if (button.querySelector('[data-model-id]') === null || button.disabled)
                    continue;
                button.disabled = true;
                owned.add(button);
            }
        };
        seal();
        if (typeof MutationObserver === 'undefined')
            return () => { for (const button of owned)
                button.disabled = false; };
        const observer = new MutationObserver(seal);
        observer.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['disabled'] });
        return () => {
            observer.disconnect();
            for (const button of owned)
                if (button.isConnected)
                    button.disabled = false;
        };
    }, [locked]);
}
//# sourceMappingURL=SessionRouteLabel.js.map