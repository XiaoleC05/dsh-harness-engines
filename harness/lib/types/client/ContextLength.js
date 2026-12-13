import { jsx as _jsx, jsxs as _jsxs } from "react/jsx-runtime";
import { contextWindowOf, formatContextWindow } from "./route.js";
import css from './ContextLength.module.css';
function tokens(value) {
    return value !== undefined && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}
/** Show the current window independently of cumulative session usage. */
export function ContextLength({ useProjection, selection, groups, liveWindow, liveUsed, t }) {
    const pressure = useProjection('contextPressure');
    if (selection === null)
        return null;
    const model = groups.find(group => group.id === selection.provider)?.models.find(row => row.id === selection.model);
    const catalogLimit = contextWindowOf(model);
    const limit = tokens(liveWindow) || catalogLimit || tokens(pressure?.contextWindow);
    const used = tokens(liveUsed) ?? tokens(pressure?.projectedTokens) ?? tokens(pressure?.pressureTokens);
    if (!limit && used === undefined)
        return null;
    const percent = limit && used !== undefined ? Math.min(100, used / limit * 100) : undefined;
    const reading = percent === undefined ? undefined
        : percent > 0 && percent < 0.1 ? '<0.1%'
            : percent < 100 && percent > 99.9 ? '>99.9%' : `${Math.round(percent * 10) / 10}%`;
    const title = used === undefined
        ? t('context.pending', { limit: limit.toLocaleString() })
        : !limit ? t('context.used', { used: used.toLocaleString() })
            : t('context.usage', {
                used: used.toLocaleString(), limit: limit.toLocaleString(),
                percent: reading, remaining: Math.max(0, limit - used).toLocaleString(),
            });
    return (_jsxs("span", { className: css.context, title: title, "aria-label": title, "data-window-badge": limit && model?.badge?.tone === 'neutral' && model.badge.text === formatContextWindow(limit) ? '' : undefined, ...percent === undefined ? {} : {
            role: 'meter', 'aria-valuenow': percent, 'aria-valuemin': 0, 'aria-valuemax': 100, 'aria-valuetext': title,
        }, children: [percent === undefined && _jsx("span", { className: css.caption, children: t('context.label') }), percent !== undefined && _jsxs("span", { className: css.reading, "data-high": percent >= 90, children: [_jsxs("svg", { width: "14", height: "14", viewBox: "0 0 16 16", "aria-hidden": "true", children: [_jsx("circle", { cx: "8", cy: "8", r: "6", fill: "none", stroke: "currentColor", strokeWidth: "2", opacity: ".18" }), _jsx("circle", { cx: "8", cy: "8", r: "6", fill: "none", stroke: "currentColor", strokeWidth: "2", pathLength: "100", strokeDasharray: `${percent} 100`, transform: "rotate(-90 8 8)" })] }), reading] }), _jsxs("span", { className: percent === undefined ? undefined : css.counts, children: [used === undefined ? '—' : `~${compactEstimate(used)}`, " / ", limit ? formatContextWindow(limit) : '—'] })] }));
}
function compactEstimate(tokens) {
    if (tokens < 1_000)
        return String(tokens);
    if (tokens < 1_000_000)
        return `${Math.round(tokens / 100) / 10}K`;
    return `${Math.round(tokens / 100_000) / 10}M`;
}
//# sourceMappingURL=ContextLength.js.map