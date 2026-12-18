function sameSessionStats(a, b) {
    if (a === b)
        return true;
    if (a === undefined || b === undefined)
        return false;
    return a.turns === b.turns && a.steps === b.steps && a.llmMs === b.llmMs && a.toolMs === b.toolMs
        && a.ttftMs === b.ttftMs && a.ttftSteps === b.ttftSteps && a.decodeMs === b.decodeMs && a.decodeTokens === b.decodeTokens;
}
function sameTokenUsage(a, b) {
    if (a === b)
        return true;
    if (a === undefined || b === undefined)
        return false;
    return a.uncachedInputTokens === b.uncachedInputTokens && a.outputTokens === b.outputTokens
        && a.cacheReadTokens === b.cacheReadTokens && a.cacheWriteTokens === b.cacheWriteTokens;
}
/** Use harness turn/step/timing data for an external session; otherwise keep the host reading untouched. */
export function effectiveSessionStats(harness, native) {
    if (!harness || harness.steps <= 0)
        return native;
    return {
        turns: harness.turns,
        steps: harness.steps,
        llmMs: harness.llmMs,
        toolMs: native?.toolMs ?? 0,
        ttftMs: harness.ttftMs,
        ttftSteps: harness.ttftSteps,
        decodeMs: harness.decodeMs,
        decodeTokens: harness.decodeTokens,
    };
}
/** Use harness billing buckets once it has usage evidence; otherwise keep the host reading. */
export function effectiveTokenUsage(harness, native) {
    if (!harness || harness.steps <= 0)
        return native;
    const observed = harness.uncachedInputTokens + harness.outputTokens + harness.cacheReadTokens + harness.cacheWriteTokens;
    if (observed === 0 && !harness.usageComplete)
        return native;
    return {
        uncachedInputTokens: harness.uncachedInputTokens,
        outputTokens: harness.outputTokens,
        cacheReadTokens: harness.cacheReadTokens,
        cacheWriteTokens: harness.cacheWriteTokens,
    };
}
function combined(sources, read, same) {
    let ready = false;
    let snapshot;
    return {
        getSnapshot() {
            const next = read();
            if (!ready || !same(snapshot, next)) {
                snapshot = next;
                ready = true;
            }
            return snapshot;
        },
        subscribe(listener) {
            const offs = sources.map(source => source.subscribe(listener));
            return () => { for (const off of offs)
                off(); };
        },
    };
}
/**
 * Build the two effective projection faces for one Session store.
 * `read` must be the store's original faceOf. The wrappers stay reference-stable
 * and notify only when the effective readout changes.
 */
export function harnessStatsReadings(read) {
    const absent = { getSnapshot: () => undefined, subscribe: () => () => { } };
    const harness = (read('harnessStats') ?? absent);
    const nativeStats = (read('sessionStats') ?? absent);
    const nativeUsage = (read('tokenUsage') ?? absent);
    return {
        sessionStats: combined([harness, nativeStats], () => effectiveSessionStats(harness.getSnapshot(), nativeStats.getSnapshot()), sameSessionStats),
        tokenUsage: combined([harness, nativeUsage], () => effectiveTokenUsage(harness.getSnapshot(), nativeUsage.getSnapshot()), sameTokenUsage),
    };
}
//# sourceMappingURL=stats.js.map