/** Preserve exact capacities in the selector badge, including non-round context limits. */
export function formatContextWindow(tokens) {
    if (tokens >= 1_000_000 && tokens % 1_000_000 === 0)
        return `${tokens / 1_000_000}M`;
    if (tokens >= 1_000 && tokens % 1_000 === 0)
        return `${tokens / 1_000}K`;
    return `${tokens} tokens`;
}
/** Compact display for people: K below a million, M from there, at most one decimal. */
export function formatTokenCount(tokens) {
    if (tokens < 1_000)
        return String(tokens);
    if (tokens < 1_000_000) {
        const kilo = Math.round(tokens / 100) / 10;
        return kilo >= 1_000 ? '1M' : `${kilo}K`;
    }
    return `${Math.round(tokens / 100_000) / 10}M`;
}
//# sourceMappingURL=context-window.js.map