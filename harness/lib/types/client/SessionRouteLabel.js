import { jsx as _jsx, Fragment as _Fragment, jsxs as _jsxs } from "react/jsx-runtime";
/** 会话标题仅保留路由，活动由原生面板管理。 */
import { useEffect, useRef, useState } from 'react';
import { IconWarningOutlineRegular, Toast } from '@deepseek-ai/dsh-client-ui-primitives/client';
import { mergeEngineChoices, routeDetails } from "./route.js";
import css from './SessionRouteLabel.module.css';
import { Tooltip } from "./Tooltip.js";
/** A fresh identity on every plugin reload forces the lock effect to clean up stale DOM state. */
const MODEL_SEAT_LOCK_EPOCH = Symbol('harness model seat lock');
/** An unbound subagent does not inherit the main session's default model. */
function useSessionRoute({ sessionId, useProjection, useSession, useSessions, useCatalog, useHostRoute, }) {
    const lock = useProjection('modelSelectionLock');
    const recorded = useProjection('modelSelection')?.next ?? null;
    const catalog = useCatalog(value => value);
    const hostCurrent = useHostRoute?.(state => state.current);
    const addressed = useSession(snapshot => snapshot.subagent !== null);
    const listed = useSessions(state => state.byId[sessionId]?.origin === 'subagent');
    const selection = hostCurrent !== undefined
        ? hostCurrent
        : lock?.selection ?? recorded ?? (addressed || listed ? null : catalog?.default ?? null);
    return { selection, groups: catalog?.groups ?? [], engines: catalog?.engines, locked: !!lock?.selection };
}
export function SessionRouteLabel(props) {
    const roster = props.useProjection('harnessEngines');
    const route = useSessionRoute(props);
    const engines = mergeEngineChoices(route.engines, roster?.engines);
    const details = routeDetails({ ...route, engines });
    const noticeSeq = useRef(0);
    const [lockNotice, setLockNotice] = useState(null);
    useLockedModelSeat(route.locked, button => {
        noticeSeq.current += 1;
        setLockNotice({ seq: noticeSeq.current, anchor: button.closest('[data-composer-card]') });
    });
    useEffect(() => { if (!route.locked)
        setLockNotice(null); }, [route.locked]);
    if (details === undefined)
        return null;
    const parts = [details.engine, details.model, details.effort].filter((part) => part !== undefined);
    const summary = parts.join('，');
    const segments = [details.engine, details.model, details.effort];
    return (_jsxs(_Fragment, { children: [_jsx(Tooltip, { label: route.locked ? `${summary}（${props.t('panel.locked')}）` : summary, side: "bottom", delayMs: 250, maxWidth: 360, children: _jsx("span", { className: css.label, "aria-label": props.t('header.aria', { summary }), children: segments.map((part, index) => part === undefined ? null : (_jsx("span", { className: css.part, "data-route-detail": ['engine', 'model', 'effort'][index], children: part }, index))) }) }), lockNotice === null ? null : (_jsx(Toast, { text: props.t('panel.locked'), icon: _jsx(IconWarningOutlineRegular, {}), anchor: lockNotice.anchor, holdMs: 4000, onDone: () => setLockNotice(current => current?.seq === lockNotice.seq ? null : current) }, lockNotice.seq))] }));
}
/** Keep the locked host model seat in its native tone and hover frame; activation shows the lock notice. */
function useLockedModelSeat(locked, showLocked) {
    const showLockedRef = useRef(showLocked);
    showLockedRef.current = showLocked;
    useEffect(() => {
        if (!locked || typeof document === 'undefined')
            return;
        const owned = new Map();
        const block = (event) => {
            if (event.type === 'keydown') {
                const key = event.key;
                if (key !== 'Enter' && key !== ' ')
                    return;
            }
            event.preventDefault();
            event.stopImmediatePropagation();
            showLockedRef.current(event.currentTarget);
        };
        const seal = () => {
            for (const button of document.querySelectorAll('button[aria-haspopup="menu"]')) {
                if (button.querySelector('[data-model-id]') === null)
                    continue;
                if (!owned.has(button)) {
                    owned.set(button, { ariaDisabled: button.getAttribute('aria-disabled'), onBlock: block });
                    button.addEventListener('click', block, true);
                    button.addEventListener('keydown', block, true);
                }
                // alpha.23 wrote these legacy lock styles; clear them on hot reload so hover works again.
                if (button.style.pointerEvents === 'none')
                    button.style.pointerEvents = '';
                if (button.tabIndex === -1)
                    button.removeAttribute('tabindex');
                if (button.getAttribute('aria-disabled') !== 'true')
                    button.setAttribute('aria-disabled', 'true');
                if (!button.hasAttribute('data-harness-model-locked'))
                    button.setAttribute('data-harness-model-locked', '');
            }
        };
        const release = () => {
            for (const [button, saved] of owned) {
                button.removeEventListener('click', saved.onBlock, true);
                button.removeEventListener('keydown', saved.onBlock, true);
                if (saved.ariaDisabled === null)
                    button.removeAttribute('aria-disabled');
                else
                    button.setAttribute('aria-disabled', saved.ariaDisabled);
                button.removeAttribute('data-harness-model-locked');
            }
            owned.clear();
        };
        seal();
        if (typeof MutationObserver === 'undefined')
            return release;
        const observer = new MutationObserver(seal);
        observer.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['aria-disabled', 'data-harness-model-locked'] });
        return () => { observer.disconnect(); release(); };
    }, [locked, MODEL_SEAT_LOCK_EPOCH]);
}
//# sourceMappingURL=SessionRouteLabel.js.map