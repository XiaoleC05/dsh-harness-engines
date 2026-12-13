import { jsx as _jsx, jsxs as _jsxs, Fragment as _Fragment } from "react/jsx-runtime";
/** Session-local child activity in the right side of the conversation header. */
import { useEffect, useId, useRef, useState } from 'react';
import { IconAgentsOutlineRegular, MenuSurface, useDismissOnOutsidePointer } from '@deepseek-ai/dsh-client-ui-primitives/client';
import { activeSubagent } from "./processes.js";
import css from './SubagentBar.module.css';
/** Follow only catalogs reachable from this session. Reading them never opens a child. */
function hostActivities(sessionId, catalog, { byId, projectionsBySession }, live) {
    const agents = [];
    const seen = new Set([sessionId]);
    const queue = [...(catalog ?? [])];
    for (const child of queue) {
        if (seen.has(child.id))
            continue;
        seen.add(child.id);
        const external = child.mode === 'external';
        const summary = byId[child.id];
        const current = live?.get(child.id);
        const completed = summary?.projectionValues?.subagentTiming?.lastTurnCompleted;
        const name = ('name' in child && child.name) || child.label || summary?.title;
        const status = external ? 'idle'
            : current?.pendingInteraction ? 'waiting'
                : (current?.running ?? summary?.running) ? 'running'
                    : current?.completionFailed ? 'failed'
                        : completed === true ? 'completed' : completed === false ? 'stopped' : 'idle';
        agents.push({ id: child.id, status, ...name ? { name } : {} });
        if (!external)
            queue.push(...(projectionsBySession[child.id]?.values.subagentCatalog ?? []));
    }
    return agents;
}
/** Show the current session's known agents even if its engine has no active commands. */
export function SubagentBar(props) {
    const { sessionId, useProjection, useSessions, useProcesses, useSessionStatus, useDocumentPortal, t } = props;
    const catalog = useProjection('subagentCatalog');
    const sessions = useSessions(value => catalog?.length ? value : undefined);
    const live = useSessionStatus?.(value => catalog?.length ? value : undefined);
    const external = useProcesses(value => value.engine?.subagents);
    const agents = new Map();
    if (sessions) {
        for (const row of hostActivities(sessionId, catalog, sessions, live))
            agents.set(row.id, row);
    }
    for (const row of external ?? []) {
        const known = agents.get(row.id);
        agents.set(row.id, known ? { ...known, ...row } : row);
    }
    const rows = Array.from(agents.values(), (row, index) => ({
        ...row, name: row.name || t('agents.unnamed', { index: index + 1 }),
    }));
    const active = rows.filter(activeSubagent);
    const first = active.find(row => row.status === 'waiting') ?? active[0];
    const summary = t('agents.summary', { active: active.length, total: rows.length });
    const label = t('agents.label');
    const trigger = useRef(null);
    const panel = useRef(null);
    const anchorName = `--harness-agents-${useId().replace(/[^\w-]/g, '')}`;
    const [open, setOpen] = useState(false);
    useEffect(() => { setOpen(false); }, [sessionId]);
    const Portal = useDocumentPortal();
    useDismissOnOutsidePointer(trigger, open, setOpen, panel);
    return _jsxs(_Fragment, { children: [_jsxs("button", { type: "button", ref: trigger, className: css.bar, style: { anchorName }, "aria-label": `${label} · ${summary}`, "aria-expanded": open, "aria-haspopup": "dialog", title: rows.length ? `${label} · ${summary}` : t('agents.empty'), "data-status": first?.status, onClick: () => setOpen(!open), children: [_jsx(IconAgentsOutlineRegular, { size: 15, "aria-hidden": "true" }), _jsx("span", { className: css.caption, children: label }), _jsxs("span", { className: css.count, children: [active.length, rows.length > 0 && `/${rows.length}`] }), first && _jsxs("span", { className: css.preview, children: [_jsx("bdi", { children: first.name }), _jsx("span", { className: css.status, children: t(`agents.${first.status}`) })] })] }), open && _jsx(Portal, { onKeyDown: event => {
                    if (event.key === 'Escape') {
                        setOpen(false);
                        trigger.current?.focus();
                    }
                }, children: _jsxs(MenuSurface, { ref: panel, className: css.panel, role: "dialog", "aria-label": label, style: { positionAnchor: anchorName }, tabIndex: -1, autoFocus: true, children: [_jsxs("div", { className: css.heading, children: [_jsx("strong", { children: label }), rows.length > 0 && _jsx("span", { children: summary })] }), rows.length === 0 ? _jsx("div", { className: css.empty, children: t('agents.empty') }) :
                            _jsx("ul", { className: css.list, children: [...active, ...rows.filter(row => !activeSubagent(row))].map(row => _jsxs("li", { "data-status": row.status, children: [_jsx("bdi", { title: row.name, children: row.name }), _jsx("span", { className: css.status, children: t(`agents.${row.status}`) })] }, row.id)) })] }) })] });
}
//# sourceMappingURL=SubagentBar.js.map