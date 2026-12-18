import { jsx as _jsx, jsxs as _jsxs } from "react/jsx-runtime";
/** Collaboration-mode row inside the model-selection menu. */
import { useState } from 'react';
import { Switch } from '@deepseek-ai/dsh-client-ui-primitives/client';
import css from './CollaborationToggle.module.css';
import { Tooltip } from "./Tooltip.js";
/** The '协作模式' row in the model/engine list, using the host's native Switch control. */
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
    const toggle = (next) => {
        if (disabled)
            return;
        setPending(true);
        void setTeamMode(next).then((error) => {
            if (error !== null)
                reportFailure(t('team.failed', { message: error }));
        }, (reason) => {
            reportFailure(t('team.failed', { message: reason instanceof Error ? reason.message : String(reason) }));
        }).finally(() => { setPending(false); });
    };
    const tip = sessionLocked ? t('team.locked') : loading ? t('team.loading') : enabled ? t('team.turnOff') : t('team.turnOn');
    return (_jsx(Tooltip, { label: tip, side: "right", delayMs: 250, maxWidth: 300, children: _jsxs("div", { className: css.row, "data-team-state": sessionLocked ? 'locked' : loading ? 'loading' : enabled ? 'on' : 'off', "aria-busy": pending || loading || undefined, children: [_jsx("span", { className: css.label, children: t('team.modeLabel') }), _jsx(Switch, { className: css.toggle, checked: enabled, disabled: disabled, label: t('team.toggle', { state: enabled ? t('team.on') : t('team.off') }), onChange: toggle })] }) }));
}
//# sourceMappingURL=CollaborationToggle.js.map