import { jsx as _jsx } from "react/jsx-runtime";
import { routeSummary } from "./route.js";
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
    const summary = routeSummary({ ...route, engines: route.engines ?? roster?.engines });
    if (!summary)
        return null;
    return (_jsx(Tooltip, { label: route.locked ? summary + ' · ' + props.t('panel.locked') : summary, side: "bottom", delayMs: 250, maxWidth: 360, children: _jsx("span", { className: css.label, "aria-label": props.t('header.aria', { summary }), children: summary }) }));
}
//# sourceMappingURL=SessionRouteLabel.js.map