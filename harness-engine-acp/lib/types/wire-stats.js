/**
 * Per-step usage and timing for Kimi Code sessions, read from the CLI's own `wire.jsonl` event log.
 * Kimi Code's ACP server omits `usage` on `session/prompt` and never sends `usage_update`; its local
 * wire log still records every internal model request (`step.begin` / `step.end` loop events) with
 * disjoint token buckets and first-token latency.
 * @module
 */
import { closeSync, existsSync, openSync, readSync, readdirSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
function record(value) {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}
function count(value) {
    return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}
function promptSide(usage) {
    return usage.inputTokens + (usage.cacheReadTokens ?? 0) + (usage.cacheWriteTokens ?? 0);
}
function sameUsage(left, right) {
    return left.inputTokens === right.inputTokens && left.outputTokens === right.outputTokens
        && (left.cacheReadTokens ?? 0) === (right.cacheReadTokens ?? 0)
        && (left.cacheWriteTokens ?? 0) === (right.cacheWriteTokens ?? 0)
        && left.totalTokens === right.totalTokens;
}
/**
 * Convert Kimi's wire usage buckets (`inputOther` = uncached input, `inputCacheRead`,
 * `inputCacheCreation`, `output`) into the host's disjoint `TokenUsage` shape.
 * @param raw - raw `usage` object from a `step.end` event.
 * @returns normalized usage, or undefined when required counters are absent or invalid.
 */
export function wireStepUsage(raw) {
    if (!record(raw))
        return undefined;
    const read = raw.inputCacheRead ?? 0;
    const write = raw.inputCacheCreation ?? 0;
    if (!count(raw.inputOther) || !count(raw.output) || !count(read) || !count(write))
        return undefined;
    const totalTokens = raw.inputOther + read + write + raw.output;
    if (!count(totalTokens))
        return undefined;
    return {
        inputTokens: raw.inputOther,
        outputTokens: raw.output,
        cacheReadTokens: read,
        cacheWriteTokens: write,
        totalTokens,
    };
}
/**
 * Reads one Kimi session's `wire.jsonl` incrementally per engine turn. Only steps whose `step.begin`
 * appears after `beginTurn()`'s byte baseline are attributed to that turn; `drain()` waits for the
 * trailing `step.end` lines that Kimi flushes after `session/prompt` has already answered.
 */
export class KimiWireStats {
    homeDir;
    sessionId;
    file;
    readOffset = 0;
    pending = Buffer.alloc(0);
    begins = new Map();
    order = [];
    steps = new Map();
    completed = [];
    pendingUsage = new Map();
    emitted = new Set();
    measuredContext = false;
    deliveredCount = 0;
    contextTokensValue;
    initialized = false;
    turnOpen = false;
    turnDelivered = false;
    validSession;
    constructor(homeDir, sessionId) {
        this.homeDir = homeDir;
        this.sessionId = sessionId;
        this.validSession = sessionId.length > 0 && sessionId !== '.' && sessionId !== '..' && !/[/\\]/u.test(sessionId);
    }
    /** Resolve the Kimi data home the same way the CLI does. */
    static defaultHomeDir() {
        const configured = process.env.KIMI_CODE_HOME?.trim();
        return configured ? configured : join(homedir(), '.kimi');
    }
    /**
     * Start a DSH turn. The first turn snapshots the current end of the wire log so pre-existing history is excluded.
     * Later turns first absorb any Kimi-initiated background notification cycles written after the previous DSH turn;
     * their settled steps are carried into this turn so their usage is not skipped by a new EOF baseline.
     */
    beginTurn() {
        if (!this.initialized) {
            this.initialized = true;
            this.resetTurn();
            this.pending = Buffer.alloc(0);
            const file = this.resolveFile();
            this.readOffset = file === undefined ? 0 : safeSize(file);
            this.readNew();
            return;
        }
        // Without an explicit end-of-turn marker (direct callers that only inspected summary), steps from the previous
        // turn are not background work; deliver them before reading rows appended after the marker.
        if (!this.turnDelivered)
            this.deliveredCount = this.completed.length;
        this.turnDelivered = false;
        const previousContext = this.contextTokensValue;
        const previousMeasured = this.measuredContext;
        this.readNew();
        this.emitPendingUsage();
        this.finalizeUnusedSteps();
        const carried = this.completed.slice(this.deliveredCount);
        const nextContext = this.contextTokensValue;
        const nextMeasured = this.measuredContext;
        const contextChanged = nextContext !== previousContext || nextMeasured !== previousMeasured;
        this.resetTurn();
        this.completed = [...carried];
        this.deliveredCount = 0;
        if (carried.length > 0 || contextChanged) {
            this.contextTokensValue = nextContext;
            this.measuredContext = nextMeasured;
        }
    }
    /** Mark the end of a DSH turn so later wire rows belong to Kimi background cycles, not this turn. */
    endTurn() {
        this.deliveredCount = this.completed.length;
        this.turnDelivered = true;
    }
    /** Clear per-turn bookkeeping while keeping the continuous wire read offset and partial line. */
    resetTurn() {
        this.begins = new Map();
        this.order = [];
        this.steps = new Map();
        this.completed = [];
        this.pendingUsage = new Map();
        this.emitted = new Set();
        this.measuredContext = false;
        this.deliveredCount = 0;
        this.contextTokensValue = undefined;
    }
    /** Kimi's latest measured context size from `token_counting.*` rows since `beginTurn` (or `drainNew`), cached in memory. */
    get contextTokens() {
        return this.contextTokensValue;
    }
    /**
     * Wait until Kimi has no open wire turn, absorbing background notification cycles that started after the previous
     * ACP prompt settled. Returns false on timeout or cancellation; the caller decides how to report that state.
     */
    async waitForIdle(options = {}) {
        if (!this.validSession || !this.initialized)
            return true;
        const timeoutMs = options.timeoutMs ?? 30 * 60_000;
        const intervalMs = options.intervalMs ?? 100;
        const deadline = Date.now() + timeoutMs;
        for (;;) {
            this.readNew();
            this.emitPendingUsage();
            if (!this.turnOpen)
                return true;
            if (options.signal?.aborted)
                return false;
            const remaining = deadline - Date.now();
            if (remaining <= 0)
                return false;
            await new Promise(resolve => setTimeout(resolve, Math.min(intervalMs, remaining)));
        }
    }
    /** Read newly appended wire rows and return settled steps not yet returned by an earlier call. */
    drainNew() {
        if (!this.validSession)
            return [];
        this.readNew();
        this.emitPendingUsage();
        const fresh = this.completed.slice(this.deliveredCount);
        this.deliveredCount = this.completed.length;
        return fresh;
    }
    /**
     * Poll until every `step.begin` observed in this turn has its `step.end` and no partial line is
     * buffered, or the bounded timeout expires. Never rejects; partial results stay available.
     */
    async drain(options = {}) {
        if (!this.validSession)
            return;
        const timeoutMs = options.timeoutMs ?? 2000;
        const intervalMs = options.intervalMs ?? 40;
        const deadline = Date.now() + timeoutMs;
        for (;;) {
            this.readNew();
            if (this.settled() || options.signal?.aborted)
                return;
            const remaining = deadline - Date.now();
            if (remaining <= 0)
                return;
            await new Promise(resolve => setTimeout(resolve, Math.min(intervalMs, remaining)));
        }
    }
    /** Current turn's settled steps in completion order plus their exact turn totals when complete. */
    summary() {
        this.emitPendingUsage();
        this.finalizeUnusedSteps();
        const steps = [...this.completed];
        if (steps.length === 0)
            return { steps, complete: false };
        let lastUsage;
        for (let index = steps.length - 1; index >= 0; index--) {
            if (steps[index].usage !== undefined) {
                lastUsage = steps[index].usage;
                break;
            }
        }
        const complete = steps.every(step => step.usage !== undefined);
        if (!complete)
            return { steps, complete: false, ...(lastUsage === undefined ? {} : { lastUsage }) };
        let inputTokens = 0;
        let outputTokens = 0;
        let cacheReadTokens = 0;
        let cacheWriteTokens = 0;
        for (const usage of steps) {
            const u = usage.usage;
            inputTokens += u.inputTokens;
            outputTokens += u.outputTokens;
            cacheReadTokens += u.cacheReadTokens ?? 0;
            cacheWriteTokens += u.cacheWriteTokens ?? 0;
        }
        return {
            steps,
            complete: true,
            turnUsage: { inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens, totalTokens: inputTokens + outputTokens + cacheReadTokens + cacheWriteTokens },
            ...(lastUsage === undefined ? {} : { lastUsage }),
        };
    }
    settled() {
        return this.order.length > 0 && this.pending.length === 0 && this.order.every(uuid => this.steps.has(uuid));
    }
    /**
     * Kimi writes `usage.record` as soon as the model request settles, while `step.end` is delayed until its tools
     * finish. Publish the settled request now so long tool/subagent calls do not hide usage and context; a later
     * `step.end` only closes the step and never bills it twice.
     */
    emitPendingUsage() {
        for (const uuid of this.order) {
            if (this.steps.has(uuid) || this.emitted.has(uuid))
                continue;
            const pending = this.pendingUsage.get(uuid);
            const startedAt = this.begins.get(uuid);
            if (pending === undefined || startedAt === undefined)
                continue;
            const step = {
                startedAt,
                completedAt: Math.max(startedAt, pending.completedAt),
                usage: pending.usage,
            };
            this.pendingUsage.delete(uuid);
            this.emitted.add(uuid);
            this.completed.push(step);
        }
    }
    /** Emit steps whose `step.end` carried no usage and had no later `usage.record` by the time the turn settles. */
    finalizeUnusedSteps() {
        for (const uuid of this.order) {
            if (this.emitted.has(uuid))
                continue;
            const step = this.steps.get(uuid);
            if (step === undefined)
                continue;
            this.emitted.add(uuid);
            this.pendingUsage.delete(uuid);
            this.completed.push(step);
        }
    }
    resolveFile() {
        if (!this.validSession)
            return undefined;
        if (this.file !== undefined && existsSync(this.file))
            return this.file;
        this.file = undefined;
        const sessionsRoot = join(this.homeDir, 'sessions');
        let entries = [];
        try {
            entries = readdirSync(sessionsRoot);
        }
        catch {
            return undefined;
        }
        for (const entry of entries) {
            const candidate = join(sessionsRoot, entry, this.sessionId, 'agents', 'main', 'wire.jsonl');
            if (existsSync(candidate)) {
                this.file = candidate;
                return candidate;
            }
        }
        return undefined;
    }
    readNew() {
        const file = this.resolveFile();
        if (file === undefined)
            return;
        let size;
        try {
            size = statSync(file).size;
        }
        catch {
            return;
        }
        if (size < this.readOffset) {
            this.readOffset = 0;
            this.pending = Buffer.alloc(0);
        }
        if (size === this.readOffset)
            return;
        const length = size - this.readOffset;
        let chunk;
        try {
            const fd = openSync(file, 'r');
            try {
                const buf = Buffer.allocUnsafe(length);
                const bytes = readSync(fd, buf, 0, length, this.readOffset);
                chunk = buf.subarray(0, bytes);
            }
            finally {
                closeSync(fd);
            }
        }
        catch {
            return;
        }
        this.readOffset += chunk.length;
        const combined = this.pending.length === 0 ? chunk : Buffer.concat([this.pending, chunk]);
        let lastNewline = -1;
        for (let index = combined.length - 1; index >= 0; index--) {
            if (combined[index] === 0x0a) {
                lastNewline = index;
                break;
            }
        }
        if (lastNewline < 0) {
            this.pending = Buffer.from(combined);
            return;
        }
        this.pending = Buffer.from(combined.subarray(lastNewline + 1));
        for (const line of combined.subarray(0, lastNewline + 1).toString('utf8').split('\n')) {
            if (line.trim().length > 0)
                this.consume(line);
        }
    }
    consume(line) {
        let parsed;
        try {
            parsed = JSON.parse(line);
        }
        catch {
            return;
        }
        if (!record(parsed))
            return;
        if (parsed.type === 'turn.prompt') {
            this.turnOpen = true;
            return;
        }
        if (parsed.type === 'turn.ended' || parsed.type === 'prompt.completed') {
            this.turnOpen = false;
            return;
        }
        if (parsed.type === 'token_counting.measured' || parsed.type === 'token_counting.turn_recorded' || parsed.type === 'token_counting.rebased') {
            if (count(parsed.tokens)) {
                this.measuredContext = true;
                this.contextTokensValue = parsed.tokens;
            }
            return;
        }
        if (parsed.type === 'usage.record') {
            const usage = wireStepUsage(parsed.usage);
            if (usage === undefined)
                return;
            const at = count(parsed.time) ? parsed.time : Date.now();
            const recentUsed = this.completed.at(-1);
            // Some CLI versions append the same reading after its step already settled with usage: never bill it again
            // or bind it to the next open step.
            if (recentUsed?.usage !== undefined && sameUsage(recentUsed.usage, usage)
                && Math.abs(at - recentUsed.completedAt) <= 100)
                return;
            const endedMissing = [...this.order].reverse().find(uuid => !this.emitted.has(uuid) && this.steps.get(uuid)?.usage === undefined
                && this.steps.has(uuid) && (this.begins.get(uuid) ?? Number.POSITIVE_INFINITY) <= at);
            if (endedMissing !== undefined) {
                const previous = this.steps.get(endedMissing);
                const updated = { ...previous, usage };
                this.steps.set(endedMissing, updated);
                this.emitted.add(endedMissing);
                this.completed.push(updated);
                if (!this.measuredContext)
                    this.contextTokensValue = promptSide(usage);
                return;
            }
            const open = this.order.find(uuid => !this.steps.has(uuid) && !this.emitted.has(uuid) && !this.pendingUsage.has(uuid)
                && (this.begins.get(uuid) ?? Number.POSITIVE_INFINITY) <= at);
            if (open === undefined)
                return;
            this.pendingUsage.set(open, { usage, completedAt: at });
            if (!this.measuredContext)
                this.contextTokensValue = promptSide(usage);
            return;
        }
        if (parsed.type !== 'context.append_loop_event' || !record(parsed.event))
            return;
        const event = parsed.event;
        if (typeof event.uuid !== 'string' || event.uuid.length === 0)
            return;
        const uuid = event.uuid;
        const time = count(parsed.time) ? parsed.time : undefined;
        if (event.type === 'step.begin') {
            if (time === undefined || this.begins.has(uuid) || this.steps.has(uuid))
                return;
            this.begins.set(uuid, time);
            this.order.push(uuid);
            return;
        }
        if (event.type !== 'step.end')
            return;
        const startedAt = this.begins.get(uuid);
        if (startedAt === undefined)
            return;
        const completedAt = time !== undefined && time >= startedAt ? time : startedAt;
        const pending = this.pendingUsage.get(uuid);
        const usage = wireStepUsage(event.usage) ?? pending?.usage;
        this.pendingUsage.delete(uuid);
        const latency = event.llmFirstTokenLatencyMs;
        const firstTokenAt = typeof latency === 'number' && Number.isFinite(latency) && latency >= 0
            ? Math.min(completedAt, startedAt + Math.round(latency))
            : undefined;
        const step = {
            startedAt,
            ...(firstTokenAt === undefined ? {} : { firstTokenAt }),
            completedAt,
            ...(usage === undefined ? {} : { usage }),
        };
        if (this.steps.has(uuid))
            return;
        this.steps.set(uuid, step);
        if (usage !== undefined && !this.measuredContext)
            this.contextTokensValue = promptSide(usage);
        if (usage !== undefined && !this.emitted.has(uuid)) {
            this.completed.push(step);
            this.emitted.add(uuid);
        }
    }
}
function safeSize(file) {
    try {
        return statSync(file).size;
    }
    catch {
        return 0;
    }
}
//# sourceMappingURL=wire-stats.js.map