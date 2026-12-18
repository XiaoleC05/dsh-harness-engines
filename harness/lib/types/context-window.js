/** Compact context badge: whole K or M units, no decimal places. */
export function formatContextWindow(tokens) {
    if (!Number.isFinite(tokens) || tokens < 0)
        return '0';
    if (tokens >= 1_000_000)
        return `${Math.round(tokens / 1_000_000)}M`;
    if (tokens >= 1_000) {
        const kilo = Math.round(tokens / 1_000);
        return kilo >= 1_000 ? '1M' : `${kilo}K`;
    }
    return `${Math.round(tokens)} tokens`;
}
/** Compact display for people: whole K below a million, whole M from there. */
export function formatTokenCount(tokens) {
    if (!Number.isFinite(tokens) || tokens < 0)
        return '0';
    if (tokens >= 1_000_000)
        return `${Math.round(tokens / 1_000_000)}M`;
    if (tokens >= 1_000) {
        const kilo = Math.round(tokens / 1_000);
        return kilo >= 1_000 ? '1M' : `${kilo}K`;
    }
    return `${Math.round(tokens)}`;
}
//# sourceMappingURL=context-window.js.map