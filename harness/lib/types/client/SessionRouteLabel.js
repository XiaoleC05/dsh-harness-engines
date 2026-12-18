import { jsx as _jsx } from "react/jsx-runtime";
/** 会话标题仅保留路由，活动由原生面板管理。 */
import { useEffect } from 'react';
import { routeDetails } from "./route.js";
import css from './SessionRouteLabel.module.css';
import { Tooltip } from "./Tooltip.js";
/** A fresh identity on every plugin reload forces the lock effect to clean up stale DOM state. */
const MODEL_SEAT_LOCK_EPOCH = Symbol('harness model seat lock');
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
    const engines = route.engines ?? roster?.engines;
    const details = routeDetails({ ...route, engines });
    useLockedModelSeat(route.locked);
    if (details === undefined)
        return null;
    const parts = [details.engine, details.model, details.effort].filter((part) => part !== undefined);
    const summary = parts.join('，');
    const segments = [details.engine, details.model, details.effort];
    return (_jsx(Tooltip, { label: route.locked ? `${summary}（${props.t('panel.locked')}）` : summary, side: "bottom", delayMs: 250, maxWidth: 360, children: _jsx("span", { className: css.label, "aria-label": props.t('header.aria', { summary }), children: segments.map((part, index) => part === undefined ? null : (_jsx("span", { className: css.part, "data-route-detail": ['engine', 'model', 'effort'][index], children: part }, index))) }) }));
}
/** Keep the locked host model seat at its normal tone while removing its click target and hover chrome. */
function useLockedModelSeat(locked) {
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
        };
        const seal = () => {
            for (const button of document.querySelectorAll('button[aria-haspopup="menu"]')) {
                if (button.querySelector('[data-model-id]') === null)
                    continue;
                if (!owned.has(button)) {
                    owned.set(button, {
                        tabIndex: button.tabIndex,
                        ariaDisabled: button.getAttribute('aria-disabled'),
                        pointerEvents: button.style.pointerEvents,
                        onBlock: block,
                    });
                    button.addEventListener('click', block, true);
                    button.addEventListener('keydown', block, true);
                }
                if (button.style.pointerEvents !== 'none')
                    button.style.pointerEvents = 'none';
                if (button.getAttribute('aria-disabled') !== 'true')
                    button.setAttribute('aria-disabled', 'true');
                if (button.tabIndex !== -1)
                    button.tabIndex = -1;
                if (!button.hasAttribute('data-harness-model-locked'))
                    button.setAttribute('data-harness-model-locked', '');
                if (document.activeElement === button)
                    button.blur();
            }
        };
        const release = () => {
            for (const [button, saved] of owned) {
                button.removeEventListener('click', saved.onBlock, true);
                button.removeEventListener('keydown', saved.onBlock, true);
                button.style.pointerEvents = saved.pointerEvents;
                if (saved.ariaDisabled === null)
                    button.removeAttribute('aria-disabled');
                else
                    button.setAttribute('aria-disabled', saved.ariaDisabled);
                button.tabIndex = saved.tabIndex;
                button.removeAttribute('data-harness-model-locked');
            }
            owned.clear();
        };
        seal();
        if (typeof MutationObserver === 'undefined')
            return release;
        const observer = new MutationObserver(seal);
        observer.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['style', 'aria-disabled', 'tabindex', 'data-harness-model-locked'] });
        return () => { observer.disconnect(); release(); };
    }, [locked, MODEL_SEAT_LOCK_EPOCH]);
}
//# sourceMappingURL=SessionRouteLabel.js.map