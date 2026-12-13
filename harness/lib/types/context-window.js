/** Preserve exact capacities in the selector badge, including non-round context limits. */
export function formatContextWindow(tokens) {
    if (tokens >= 1_000_000 && tokens % 1_000_000 === 0)
        return `${tokens / 1_000_000}M`;
    if (tokens >= 1_000 && tokens % 1_000 === 0)
        return `${tokens / 1_000}K`;
    return `${tokens} tokens`;
}
//# sourceMappingURL=context-window.js.map