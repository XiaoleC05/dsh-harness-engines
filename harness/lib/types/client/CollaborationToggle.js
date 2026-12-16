import { jsx as _jsx, jsxs as _jsxs } from "react/jsx-runtime";
/** Composer-row Agent teamwork switch beside the model seat. */
import { useState } from 'react';
import css from './CollaborationToggle.module.css';
/** Show and toggle the Session-owned Agent teamwork mode without opening the model menu. */
export function CollaborationToggle({ sessionId, useProjection, useSession, useSessions, setTeamMode, t, }) {
    const readProjection = useProjection;
    const team = readProjection('agentTeam');
    const lock = readProjection('modelSelectionLock');
    const addressed = useSession(snapshot => snapshot.subagent !== null);
    const listed = useSessions(state => state.byId[sessionId]?.origin === 'subagent');
    const [pending, setPending] = useState(false);
    const [failure, setFailure] = useState();
    if (team === undefined || addressed || listed)
        return null;
    const locked = lock?.selection != null;
    const state = team.enabled ? t('team.on') : t('team.off');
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
    return (_jsxs("span", { className: css.root, children: [_jsxs("button", { type: "button", role: "switch", className: css.toggle, "aria-checked": team.enabled, "aria-label": t('team.toggle', { state }), "aria-busy": pending || undefined, disabled: locked || pending, title: locked ? t('team.locked') : t('team.description'), onClick: toggle, children: [_jsx("span", { className: css.label, children: t('team.label') }), _jsx("span", { className: css.state, children: state })] }), failure !== undefined && _jsx("span", { className: css.error, role: "alert", title: t('team.failed', { message: failure }), children: t('team.failedShort') })] }));
}
//# sourceMappingURL=CollaborationToggle.js.map