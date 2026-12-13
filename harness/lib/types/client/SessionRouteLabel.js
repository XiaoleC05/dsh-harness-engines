import { jsx as _jsx } from "react/jsx-runtime";
import { routeSummary } from "./route.js";
import css from './SessionRouteLabel.module.css';
/**
 * Render the current engine, model, and reasoning effort beside the session title.
 * @param props - projections, catalog, and locale.
 * @returns the chip, or null before a selection exists.
 */
export function SessionRouteLabel({ sessionId, useProjection, useSession, useSessions, useCatalog, t, }) {
    const roster = useProjection('harnessEngines');
    const lock = useProjection('modelSelectionLock');
    const recorded = useProjection('modelSelection')?.next ?? null;
    const catalog = useCatalog(value => value);
    const addressed = useSession(snapshot => snapshot.subagent !== null);
    const listed = useSessions(state => state.byId[sessionId]?.origin === 'subagent');
    const selection = lock?.selection ?? recorded ?? (addressed || listed ? null : catalog?.default ?? null);
    const summary = routeSummary({
        engines: roster?.engines,
        selection,
        groups: catalog?.groups ?? [],
    });
    if (summary === undefined)
        return null;
    return (_jsx("span", { className: css.label, title: summary, "aria-label": t('header.aria', { summary }), children: summary }));
}
//# sourceMappingURL=SessionRouteLabel.js.map