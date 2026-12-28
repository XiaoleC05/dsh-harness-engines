/** Settled dispatches kept beyond the active rows, matching the native engines' recent window. */
const RECENT_LIMIT = 8;
/** Longest child prompt or report text carried into the read-only child log. */
const CHILD_TEXT_CLIP = 64_000;
/** A `lody.task` epoch-seconds reading below this cannot be a real timestamp (before 2001-09). */
const MIN_EPOCH_SECONDS = 1_000_000_000;
/** Safe short engine-supplied names: letters, numbers, spaces, and a little punctuation. */
const SAFE_LABEL = /^[\p{L}\p{N}_.: -]{1,64}$/u;
function recordOf(value) {
    return typeof value === 'object' && value !== null && !Array.isArray(value)
        ? value
        : undefined;
}
function text(value) {
    return typeof value === 'string' && value.trim().length > 0 ? value : undefined;
}
function count(value) {
    return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}
/** Wire epoch-seconds (the adapter normalizes ISO and millisecond sources) onto epoch milliseconds. */
function epochMs(value) {
    if (typeof value !== 'number' || !Number.isFinite(value) || value < MIN_EPOCH_SECONDS)
        return undefined;
    return Math.floor(value * 1000);
}
function label(value) {
    const candidate = text(value)?.trim();
    return candidate !== undefined && SAFE_LABEL.test(candidate) ? candidate : undefined;
}
/** First non-blank line of a bounded text, for name candidates taken from prompts or titles. */
function firstLine(value) {
    const line = text(value)?.split(/\r?\n/u).map(part => part.trim()).find(Boolean);
    return line === undefined ? undefined : line;
}
function clipped(textValue) {
    return textValue.length <= CHILD_TEXT_CLIP ? textValue : `${textValue.slice(0, CHILD_TEXT_CLIP)}…[已截断 ${textValue.length - CHILD_TEXT_CLIP} 字符]`;
}
function finished(status) {
    return status === 'completed' || status === 'failed' || status === 'stopped';
}
/** The adapter's own dispatch badge: a result metadata record needs one recognized field. */
function isDispatchResult(value) {
    const record = recordOf(value);
    return record?.agentId !== undefined || record?.tokens !== undefined;
}
/** The real brief handed to the child, from the dispatch input's own fields in adapter order. */
function childPromptOf(input) {
    const record = recordOf(input);
    const candidate = record === undefined ? undefined
        : text(record.prompt) ?? text(record.task) ?? text(record.description);
    return candidate === undefined ? undefined : clipped(candidate);
}
/** Strip the adapter's dispatch footer markers (`agentId:` line, `<usage>` blocks) from a result text. */
function cleanResultText(value) {
    const withoutUsage = value.replace(/<usage>[\s\S]*?<\/usage>/gu, '');
    const lines = withoutUsage.split(/\r?\n/u).filter(line => !/^\s*agentId:\s*agent_[A-Za-z0-9-]+/u.test(line));
    return lines.join('\n').trim();
}
/** The child's final report, from the terminal update's raw output or text content blocks. */
function resultTextOf(update) {
    const raw = update.rawOutput;
    if (typeof raw === 'string')
        return cleanResultText(raw);
    const rawRecord = recordOf(raw);
    if (typeof rawRecord?.content === 'string')
        return cleanResultText(rawRecord.content);
    const content = update.content;
    if (!Array.isArray(content))
        return undefined;
    const parts = [];
    for (const item of content) {
        const entry = recordOf(item);
        const block = recordOf(entry?.content);
        if (block?.type === 'text' && typeof block.text === 'string' && block.text.length > 0)
            parts.push(block.text);
    }
    return parts.length > 0 ? cleanResultText(parts.join('\n')) : undefined;
}
/**
 * Read-only subagent tracking for one ACP conversation. Feed every tool-call session update to
 * {@link observe}; read the parent rows from {@link snapshot} and forward {@link subscribe} events
 * to the host's subagent-session channel. Unknown update shapes, unmarked ordinary tools, and late
 * updates of a settled dispatch are ignored, so tracking never breaks the turn stream.
 */
export class AcpSubagents {
    now;
    onListenerError;
    dispatches = new Map();
    listeners = new Set();
    /**
     * @param now - clock for snapshot timestamps.
     * @param onListenerError - receives an observer failure; tracking continues regardless.
     */
    constructor(now = Date.now, onListenerError) {
        this.now = now;
        this.onListenerError = onListenerError;
    }
    /** Active dispatches first, then the most recent settled ones, both in observation order. */
    snapshot() {
        const active = [];
        const recent = [];
        for (const [id, dispatch] of this.dispatches) {
            const row = {
                id,
                status: dispatch.status,
                ...dispatch.name === undefined ? {} : { name: dispatch.name },
                ...dispatch.role === undefined ? {} : { role: dispatch.role },
                ...dispatch.startedAt === undefined ? {} : { startedAt: dispatch.startedAt },
                ...dispatch.finishedAt === undefined ? {} : { finishedAt: dispatch.finishedAt },
                ...dispatch.durationMs === undefined ? {} : { durationMs: dispatch.durationMs },
                ...dispatch.tokens === undefined ? {} : { tokens: dispatch.tokens },
                ...dispatch.background === undefined ? {} : { background: dispatch.background },
            };
            (finished(dispatch.status) ? recent : active).push(row);
        }
        return [...active, ...recent];
    }
    /**
     * Subscribe to read-only child transcript events, delivered synchronously in protocol order.
     * @param listener - called for each child start, prompt, report text, and terminal event.
     * @returns an unsubscribe function; a released listener receives nothing further.
     */
    subscribe(listener) {
        this.listeners.add(listener);
        return () => { this.listeners.delete(listener); };
    }
    publish(event) {
        for (const listener of [...this.listeners]) {
            try {
                listener(event);
            }
            catch (error) {
                this.onListenerError?.(error);
            }
        }
    }
    /** Announce a dispatch before its first content, carrying only coarse metadata. */
    announce(id, dispatch) {
        if (dispatch.announced)
            return;
        dispatch.announced = true;
        this.publish({
            kind: 'start', subagentId: id,
            ...dispatch.name === undefined ? {} : { name: dispatch.name },
            ...dispatch.role === undefined ? {} : { role: dispatch.role },
            ...dispatch.startedAt === undefined ? {} : { startedAt: dispatch.startedAt },
        });
    }
    /** Emit one observed prompt ahead of the dispatch's content; it never repeats within a flight. */
    emitPrompt(id, dispatch) {
        if (dispatch.promptSent || dispatch.prompt === undefined)
            return;
        dispatch.promptSent = true;
        this.publish({ kind: 'prompt', subagentId: id, text: dispatch.prompt });
    }
    /**
     * Feed one session update from the conversation's notification stream. Only `tool_call` and
     * `tool_call_update` notifications carrying a real dispatch marker are tracked; every other
     * update kind and every unmarked ordinary tool call is ignored.
     */
    observe(update) {
        const record = recordOf(update);
        if (record === undefined)
            return;
        const kind = record.sessionUpdate;
        if (kind !== 'tool_call' && kind !== 'tool_call_update')
            return;
        const id = text(record.toolCallId);
        if (id === undefined)
            return;
        const meta = recordOf(record._meta);
        const lody = recordOf(meta?.lody);
        const task = recordOf(lody?.task);
        const badge = meta?.subagent;
        if (task?.kind !== 'subagent' && badge !== true && !isDispatchResult(badge))
            return;
        const known = this.dispatches.get(id);
        const created = known === undefined;
        const dispatch = known ?? { status: kind === 'tool_call' ? 'starting' : 'running', announced: false, promptSent: false, answered: false, sealed: false };
        // A settled dispatch never reopens: late or repeated updates cannot revive the row or its transcript.
        if (dispatch.sealed)
            return;
        const input = recordOf(record.rawInput);
        if (dispatch.name === undefined) {
            dispatch.name = label(input?.description) ?? label(input?.name) ?? label(task?.description) ?? label(firstLine(record.title));
        }
        if (dispatch.role === undefined) {
            dispatch.role = label(input?.subagent_type) ?? label(input?.agent_type) ?? label(input?.subagentType);
        }
        if (dispatch.prompt === undefined)
            dispatch.prompt = childPromptOf(input);
        if (recordOf(meta?.backgroundTask) !== undefined)
            dispatch.background = true;
        if (recordOf(badge)?.background === true)
            dispatch.background = true;
        const usage = recordOf(task?.usage);
        const tokens = count(recordOf(badge)?.tokens) ?? count(usage?.totalTokens);
        if (tokens !== undefined)
            dispatch.tokens = tokens;
        const reportedDuration = count(recordOf(badge)?.durationMs) ?? count(usage?.durationMs);
        if (reportedDuration !== undefined && reportedDuration >= 0)
            dispatch.durationMs = reportedDuration;
        const status = dispatchStatus(meta, record.status, kind);
        if (status !== undefined)
            dispatch.status = status;
        if (dispatch.startedAt === undefined) {
            const started = epochMs(task?.startedAtEpochSeconds);
            dispatch.startedAt = started ?? (created ? this.now() : undefined);
        }
        const terminal = finished(dispatch.status);
        this.dispatches.delete(id);
        this.dispatches.set(id, dispatch);
        this.announce(id, dispatch);
        this.emitPrompt(id, dispatch);
        if (!terminal)
            return;
        // Protocol causality: the report text precedes the terminal event of the same settled update.
        if (!dispatch.answered) {
            const report = resultTextOf(record) ?? text(task?.summary);
            if (report !== undefined && report.length > 0) {
                dispatch.answered = true;
                this.publish({ kind: 'text', subagentId: id, text: clipped(report), phase: 'answer' });
            }
        }
        if (dispatch.finishedAt === undefined) {
            dispatch.finishedAt = epochMs(task?.endedAtEpochSeconds) ?? this.now();
        }
        if (dispatch.durationMs === undefined && dispatch.startedAt !== undefined) {
            dispatch.durationMs = Math.max(0, dispatch.finishedAt - dispatch.startedAt);
        }
        dispatch.sealed = true;
        this.publish({
            kind: 'end', subagentId: id,
            status: dispatch.status === 'completed' ? 'completed' : dispatch.status === 'failed' ? 'failed' : 'stopped',
            finishedAt: dispatch.finishedAt,
            ...dispatch.durationMs === undefined ? {} : { durationMs: dispatch.durationMs },
            ...dispatch.tokens === undefined ? {} : { tokens: dispatch.tokens },
        });
        this.trim();
    }
    /**
     * The conversation's process or connection ended: every still-running dispatch is stopped and its
     * transcript is sealed. Settled dispatches keep their status.
     */
    settle() {
        for (const [id, dispatch] of [...this.dispatches]) {
            if (finished(dispatch.status))
                continue;
            dispatch.status = 'stopped';
            dispatch.finishedAt = dispatch.finishedAt ?? this.now();
            if (dispatch.durationMs === undefined && dispatch.startedAt !== undefined) {
                dispatch.durationMs = Math.max(0, dispatch.finishedAt - dispatch.startedAt);
            }
            this.announce(id, dispatch);
            this.emitPrompt(id, dispatch);
            dispatch.sealed = true;
            this.publish({ kind: 'end', subagentId: id, status: 'stopped', finishedAt: dispatch.finishedAt, ...dispatch.durationMs === undefined ? {} : { durationMs: dispatch.durationMs } });
        }
    }
    /** Keep the recent window bounded; the oldest settled dispatch row drops out of the snapshot. */
    trim() {
        if (this.dispatches.size <= RECENT_LIMIT)
            return;
        const settled = [...this.dispatches].filter(([, dispatch]) => finished(dispatch.status));
        if (settled.length > RECENT_LIMIT)
            this.dispatches.delete(settled[0][0]);
    }
}
/** Map one dispatch update's status spellings onto the snapshot status; unknown spellings change nothing. */
function dispatchStatus(meta, wire, kind) {
    if (recordOf(meta?.backgroundTask)?.cancelled === true)
        return 'stopped';
    const lodyStatus = recordOf(recordOf(meta?.lody)?.task)?.status;
    const fromTask = taskStatus(lodyStatus);
    if (fromTask !== undefined)
        return fromTask;
    if (typeof wire === 'string') {
        switch (wire) {
            case 'pending': return 'starting';
            case 'in_progress': return 'running';
            case 'completed': return 'completed';
            case 'failed': return 'failed';
        }
    }
    return kind === 'tool_call' ? 'starting' : undefined;
}
function taskStatus(value) {
    switch (value) {
        case 'pending': return 'starting';
        case 'in_progress': return 'running';
        case 'completed': return 'completed';
        case 'failed': return 'failed';
        default: return undefined;
    }
}
//# sourceMappingURL=subagent-tracker.js.map