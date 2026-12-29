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
    deliveredCount = 0;
    contextTokensValue;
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
    /** Snapshot the current end of the wire log so earlier turns and pre-existing history are excluded. */
    beginTurn() {
        this.begins = new Map();
        this.order = [];
        this.steps = new Map();
        this.completed = [];
        this.deliveredCount = 0;
        this.contextTokensValue = undefined;
        this.pending = Buffer.alloc(0);
        const file = this.resolveFile();
        this.readOffset = file === undefined ? 0 : safeSize(file);
        this.readNew();
    }
    /** Kimi's latest measured context size from `token_counting.*` rows since `beginTurn` (or `drainNew`), cached in memory. */
    get contextTokens() {
        return this.contextTokensValue;
    }
    /** Read newly appended wire rows and return settled steps not yet returned by an earlier call. */
    drainNew() {
        if (!this.validSession)
            return [];
        this.readNew();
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
        if (parsed.type === 'token_counting.measured' || parsed.type === 'token_counting.turn_recorded' || parsed.type === 'token_counting.rebased') {
            if (count(parsed.tokens))
                this.contextTokensValue = parsed.tokens;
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
        if (startedAt === undefined || this.steps.has(uuid))
            return;
        const completedAt = time !== undefined && time >= startedAt ? time : startedAt;
        const usage = wireStepUsage(event.usage);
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
        this.steps.set(uuid, step);
        this.completed.push(step);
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