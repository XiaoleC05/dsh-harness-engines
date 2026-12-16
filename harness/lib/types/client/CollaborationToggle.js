import { jsx as _jsx, jsxs as _jsxs, Fragment as _Fragment } from "react/jsx-runtime";
/** Ambient composer-dock Agent teamwork control. */
import { useId, useState } from 'react';
import css from './CollaborationToggle.module.css';
function TeamIcon() {
    return (_jsxs("svg", { className: css.icon, viewBox: "0 0 16 16", fill: "none", stroke: "currentColor", strokeWidth: "1.3", strokeLinecap: "round", strokeLinejoin: "round", "aria-hidden": "true", children: [_jsx("circle", { cx: "6", cy: "5", r: "2.1" }), _jsx("path", { d: "M2.5 13v-1.1a3.5 3.5 0 0 1 7 0V13" }), _jsx("circle", { cx: "11", cy: "5.4", r: "1.6" }), _jsx("path", { d: "M10 8.7a2.7 2.7 0 0 1 3.5 2.6V13" })] }));
}
function LockIcon() {
    return (_jsxs("svg", { className: css.lock, viewBox: "0 0 16 16", fill: "none", stroke: "currentColor", strokeWidth: "1.4", strokeLinecap: "round", "aria-hidden": "true", children: [_jsx("rect", { x: "3.5", y: "7", width: "9", height: "6.5", rx: "1.6" }), _jsx("path", { d: "M5.5 7V5.1a2.5 2.5 0 0 1 5 0V7" })] }));
}
/** Toggle the Session's Agent teamwork below the composer without crowding its tool row. */
export function CollaborationToggle({ sessionId, useProjection, useSession, useSessions, setTeamMode, t, }) {
    const readProjection = useProjection;
    const team = readProjection('agentTeam');
    const lock = readProjection('modelSelectionLock');
    const addressed = useSession(snapshot => snapshot.subagent !== null);
    const listed = useSessions(state => state.byId[sessionId]?.origin === 'subagent');
    const [pending, setPending] = useState(false);
    const [failure, setFailure] = useState();
    const lockDescriptionId = useId();
    if (team === undefined || addressed || listed)
        return null;
    const locked = lock?.selection != null;
    if (!team.enabled && locked)
        return null;
    const toggle = () => {
        if (pending || locked)
            return;
        setPending(true);
        setFailure(undefined);
        void setTeamMode(sessionId, !team.enabled).then((error) => {
            if (error !== null)
                setFailure(error);
        }, (reason) => {
            setFailure(reason instanceof Error ? reason.message : String(reason));
        }).finally(() => { setPending(false); });
    };
    const content = team.enabled ? (_jsxs(_Fragment, { children: [_jsx(TeamIcon, {}), _jsx("span", { className: css.label, children: t('team.label') }), _jsx("span", { className: css.state, children: t('team.stateOn') })] })) : _jsx(TeamIcon, {});
    const control = team.enabled && locked ? (_jsxs("span", { className: css.badge, role: "status", "aria-label": t('team.toggleLocked', { state: t('team.on') }), "aria-describedby": lockDescriptionId, title: t('team.locked'), children: [content, _jsx(LockIcon, {})] })) : (_jsx("button", { type: "button", role: "switch", className: css.toggle + (team.enabled ? '' : ' ' + css.iconOnly), "aria-checked": team.enabled, "aria-busy": pending || undefined, "aria-label": t('team.toggle', { state: team.enabled ? t('team.on') : t('team.off') }), disabled: pending, title: team.enabled ? t('team.turnOff') : t('team.turnOn'), onClick: toggle, children: content }));
    return (_jsxs("span", { className: css.root, children: [control, team.enabled && locked && _jsx("span", { id: lockDescriptionId, className: css.srOnly, children: t('team.locked') }), failure !== undefined && _jsx("span", { className: css.error, role: "alert", title: t('team.failed', { message: failure }), children: t('team.failed', { message: failure }) })] }));
}
//# sourceMappingURL=CollaborationToggle.js.map