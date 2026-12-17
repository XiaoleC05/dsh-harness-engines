import { jsx as _jsx, jsxs as _jsxs } from "react/jsx-runtime";
/** Ambient composer-dock Agent teamwork control. */
import { useRef, useState } from 'react';
import css from './CollaborationToggle.module.css';
function TeamIcon() {
    return (_jsxs("svg", { className: css.icon, viewBox: "0 0 16 16", fill: "none", stroke: "currentColor", strokeWidth: "1.3", strokeLinecap: "round", strokeLinejoin: "round", "aria-hidden": "true", children: [_jsx("circle", { cx: "6", cy: "5", r: "2.1" }), _jsx("path", { d: "M2.5 13v-1.1a3.5 3.5 0 0 1 7 0V13" }), _jsx("circle", { cx: "11", cy: "5.4", r: "1.6" }), _jsx("path", { d: "M10 8.7a2.7 2.7 0 0 1 3.5 2.6V13" })] }));
}
/** Switch Agent teamwork directly in the composer dock; locked Sessions stay read-only. */
export function CollaborationToggle({ sessionId, useProjection, useSession, useSessions, setTeamMode, t, }) {
    const readProjection = useProjection;
    const team = readProjection('agentTeam');
    const lock = readProjection('modelSelectionLock');
    const addressed = useSession(snapshot => snapshot.subagent !== null);
    const listed = useSessions(state => state.byId[sessionId]?.origin === 'subagent');
    const [pending, setPending] = useState(false);
    const [failure, setFailure] = useState();
    // 缺协作投影时保留上一次有效状态；锁投影未知时只能等待，不能当作未锁定。
    const lastValid = useRef(undefined);
    if (team !== undefined && lock !== undefined)
        lastValid.current = { enabled: team.enabled === true, locked: lock?.selection != null };
    const stale = team === undefined && lock !== undefined && lastValid.current !== undefined;
    const current = lock === undefined
        ? undefined
        : team === undefined ? lastValid.current : { enabled: team.enabled === true, locked: lock?.selection != null };
    if (addressed || listed)
        return null;
    if (current === undefined) {
        return (_jsx("span", { className: css.root, "data-team-state": "loading", children: _jsx("span", { className: css.placeholder, role: "status", "aria-label": t('team.loading'), children: _jsx("span", { className: css.skeleton, "aria-hidden": "true" }) }) }));
    }
    const { enabled, locked } = current;
    const toggle = () => {
        if (pending || stale || locked)
            return;
        setPending(true);
        setFailure(undefined);
        void setTeamMode(sessionId, !enabled).then((error) => {
            if (error !== null)
                setFailure(error);
        }, (reason) => {
            setFailure(reason instanceof Error ? reason.message : String(reason));
        }).finally(() => { setPending(false); });
    };
    return (_jsxs("span", { className: css.root, "data-team-state": locked ? 'locked' : enabled ? 'on' : 'off', children: [_jsx("button", { type: "button", role: "switch", className: css.toggle + (enabled ? ' ' + css.on : ''), "aria-checked": enabled, "aria-busy": pending || stale || undefined, "aria-label": t('team.toggle', { state: enabled ? t('team.on') : t('team.off') }), disabled: pending || stale || locked, title: locked ? t('team.locked') : stale ? t('team.loading') : enabled ? t('team.turnOff') : t('team.turnOn'), onClick: toggle, children: _jsx(TeamIcon, {}) }), failure !== undefined && _jsx("span", { className: css.error, role: "alert", title: t('team.failed', { message: failure }), children: t('team.failed', { message: failure }) })] }));
}
//# sourceMappingURL=CollaborationToggle.js.map