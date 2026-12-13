import { jsx as _jsx, jsxs as _jsxs } from "react/jsx-runtime";
import { IconBranchOutlineRegular, IconTerminalOutlineRegular } from '@deepseek-ai/dsh-client-ui-primitives/client';
import { ContextLength } from "./ContextLength.js";
import { routeSummary } from "./route.js";
import css from './SessionRouteLabel.module.css';
/** An unbound subagent does not inherit the main session's default model. */
function useSessionRoute({ sessionId, useProjection, useSession, useSessions, useCatalog, }) {
    const lock = useProjection('modelSelectionLock');
    const recorded = useProjection('modelSelection')?.next ?? null;
    const catalog = useCatalog(value => value);
    const addressed = useSession(snapshot => snapshot.subagent !== null);
    const listed = useSessions(state => state.byId[sessionId]?.origin === 'subagent');
    const selection = lock?.selection ?? recorded ?? (addressed || listed ? null : catalog?.default ?? null);
    return { selection, groups: catalog?.groups ?? [] };
}
/** Context readings sit beside the composer's session statistics. */
export function ComposerContext(props) {
    const route = useSessionRoute(props);
    const engine = props.useProcesses(value => value.engine);
    return _jsx(ContextLength, { ...route, useProjection: props.useProjection, t: props.t, liveWindow: engine?.contextWindow, liveUsed: engine?.contextUsed });
}
/** Render the route and process counts beside the session title. */
export function SessionRouteLabel(props) {
    const { useProjection, useProcesses, t } = props;
    const roster = useProjection('harnessEngines');
    const route = useSessionRoute(props);
    const processes = useProcesses(value => value);
    const summary = routeSummary({ engines: roster?.engines, ...route });
    return (_jsxs("span", { className: css.readout, children: [summary === undefined ? null : (_jsx("span", { className: css.label, title: summary, "aria-label": t('header.aria', { summary }), children: summary })), _jsx(ProcessCounts, { ...processes, t: t })] }));
}
/** One long-lived engine plus the session's active host jobs. Children exclude that engine. */
function ProcessCounts({ engine, jobs, t }) {
    if (engine === null && jobs === 0)
        return null;
    const background = jobs + (engine === null ? 0 : 1);
    const title = [
        engine === null ? null : t(engine.busy ? 'process.busy' : 'process.idle', { engine: engine.engine }),
        jobs > 0 ? t('process.jobs', { count: jobs }) : null,
        engine === null ? null : t('process.commands', { count: engine.children }),
    ].filter(Boolean).join(' · ');
    return (_jsxs("span", { className: css.processes, title: title, children: [_jsxs("span", { className: css.counter, "aria-label": `${t('process.background')} ${background}`, children: [_jsx("span", { className: css.icon, "aria-hidden": "true", children: _jsx(IconTerminalOutlineRegular, { size: 14 }) }), _jsx("span", { className: css.caption, children: t('process.background') }), background] }), engine === null ? null : (_jsxs("span", { className: css.counter, "aria-label": `${t('process.children')} ${engine.children}`, children: [_jsx("span", { className: css.icon, "aria-hidden": "true", children: _jsx(IconBranchOutlineRegular, { size: 14 }) }), _jsx("span", { className: css.caption, children: t('process.children') }), engine.children] }))] }));
}
//# sourceMappingURL=SessionRouteLabel.js.map