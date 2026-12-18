import { jsx as _jsx, jsxs as _jsxs } from "react/jsx-runtime";
/** Collaboration-mode row inside the model-selection menu. */
import { useState } from 'react';
import css from './CollaborationToggle.module.css';
import { Tooltip } from "./Tooltip.js";
/** One visible '协作模式' button in the model/engine list. It toggles directly; locked Sessions stay read-only. */
export function CollaborationToggle({ sessionId, useProjection, useSession, useSessions, locked, reportFailure, setTeamMode, t, }) {
    // The harness package has no compile-time dependency on the host team plugin; read its projection structurally.
    const readProjection = useProjection;
    const team = readProjection('agentTeam');
    const lock = readProjection('modelSelectionLock');
    const addressed = useSession(snapshot => snapshot.subagent !== null);
    const listed = useSessions(state => state.byId[sessionId]?.origin === 'subagent');
    const [pending, setPending] = useState(false);
    if (addressed || listed)
        return null;
    const sessionLocked = lock !== undefined && lock !== null && lock.selection != null;
    const loading = team === undefined || lock === undefined;
    const disabled = locked || pending || loading || sessionLocked;
    const enabled = team?.enabled === true;
    const stateText = sessionLocked ? t('team.lockedShort') : loading ? t('team.loadingShort') : pending ? t('team.saving') : enabled ? t('team.on') : t('team.off');
    const toggle = () => {
        if (disabled)
            return;
        setPending(true);
        void setTeamMode(!enabled).then((error) => {
            if (error !== null)
                reportFailure(t('team.failed', { message: error }));
        }, (reason) => {
            reportFailure(t('team.failed', { message: reason instanceof Error ? reason.message : String(reason) }));
        }).finally(() => { setPending(false); });
    };
    const tip = sessionLocked ? t('team.locked') : loading ? t('team.loading') : enabled ? t('team.turnOff') : t('team.turnOn');
    return (_jsx(Tooltip, { label: tip, side: "right", delayMs: 250, maxWidth: 300, children: _jsx("span", { className: css.tipWrap, role: "none", children: _jsxs("button", { type: "button", role: "menuitem", className: css.row, "data-team-state": sessionLocked ? 'locked' : loading ? 'loading' : enabled ? 'on' : 'off', disabled: disabled, "aria-busy": pending || loading || undefined, onClick: toggle, children: [_jsx("span", { className: css.label, children: t('team.modeLabel') }), _jsx("span", { className: css.state, children: stateText })] }) }) }));
}
//# sourceMappingURL=CollaborationToggle.js.map