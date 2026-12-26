import { codexTextPhase } from "./narrative.js";
import { trackCodexTool } from "./tool-details.js";
const RECENT_LIMIT = 8;
/** Parent collaboration tools whose `prompt` is user-visible input delivered to each receiver. */
const PROMPT_TOOLS = new Set(['spawnAgent', 'resumeAgent', 'sendInput', 'followupTask', 'sendMessage']);
const RECEIVER_RUNNING_TOOLS = new Set(['spawnAgent', 'resumeAgent', 'sendInput', 'followupTask']);
function record(value) {
    if (typeof value === 'object' && value !== null && !Array.isArray(value))
        return value;
    return undefined;
}
function label(value) {
    const name = typeof value === 'string' ? value.trim() : '';
    return /^[\p{L}\p{N}_.: -]{1,64}$/u.test(name) ? name : undefined;
}
function modelName(value) {
    const name = typeof value === 'string' ? value.trim() : '';
    return /^[\p{L}\p{N}_.:@+/-]{1,80}$/u.test(name) ? name : undefined;
}
function pathName(value) {
    return typeof value === 'string' ? label(value.split('/').at(-1)) : undefined;
}
function count(value) {
    return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}
function collabStatus(status) {
    switch (status) {
        case 'pendingInit': return 'starting';
        case 'running': return 'running';
        case 'completed': return 'completed';
        case 'errored': return 'failed';
        case 'interrupted':
        case 'notFound':
        case 'shutdown': return 'stopped';
        default: return undefined;
    }
}
function finished(status) {
    return status === 'completed' || status === 'stopped' || status === 'failed';
}
function threadStatus(value) {
    const status = record(value);
    switch (status?.type) {
        case 'active': {
            const flags = status.activeFlags;
            const waiting = Array.isArray(flags) && (flags.includes('waitingOnApproval') || flags.includes('waitingOnUserInput'));
            return waiting ? 'waiting' : 'running';
        }
        case 'systemError': return 'failed';
        case 'notLoaded': return 'stopped';
        case 'idle': return 'completed';
        default: return undefined;
    }
}
/** A waiting activity label comes only from Codex active flags, never from messages or prompts. */
function waitingLabel(value) {
    const flags = record(value)?.activeFlags;
    if (!Array.isArray(flags))
        return undefined;
    if (flags.includes('waitingOnApproval'))
        return '等待审批';
    if (flags.includes('waitingOnUserInput'))
        return '等待用户输入';
    return undefined;
}
/**
 * A fixed coarse activity label for one child item. The parent snapshot and process status are
 * visible outside the child's read-only session, so nothing from the child's payload (command,
 * query, path, tool arguments, server name, output, error, message or reasoning) is copied into
 * a label: only the kind of visible work is reported.
 */
function activityLabel(item) {
    if (item === undefined)
        return undefined;
    switch (item.type) {
        case 'commandExecution': return '执行命令';
        case 'fileChange': return '修改文件';
        case 'mcpToolCall': return '调用 MCP 工具';
        case 'dynamicToolCall': return '调用工具';
        case 'webSearch': return '搜索网页';
        case 'imageView': return '查看图片';
        case 'agentMessage': return '回复中';
        case 'reasoning': return '思考中';
        case 'plan': return '更新计划';
        default: return undefined;
    }
}
function sameAgent(previous, next) {
    const keys = new Set([...Object.keys(previous), ...Object.keys(next)]);
    for (const key of keys) {
        if (Reflect.get(previous, key) !== Reflect.get(next, key))
            return false;
    }
    return true;
}
/** Text of one protocol user message (text input parts only; attachments carry no inline text). */
function userMessageText(item) {
    const content = item.content;
    if (!Array.isArray(content))
        return '';
    const parts = [];
    for (const raw of content) {
        const part = record(raw);
        if (part?.type === 'text' && typeof part.text === 'string' && part.text.length > 0)
            parts.push(part.text);
    }
    return parts.join('\n');
}
/** User-facing summary of a settled reasoning item; raw content is only a fallback when no summary exists. */
function reasoningText(item) {
    const summary = Array.isArray(item.summary) ? item.summary.filter((part) => typeof part === 'string' && part.length > 0) : [];
    const content = summary.length > 0 ? summary
        : Array.isArray(item.content) ? item.content.filter((part) => typeof part === 'string' && part.length > 0) : [];
    return content.join('\n\n');
}
function emptyTranscript() {
    return {
        started: false, active: false, terminal: false, staleTurnIds: new Set(), activeTurnId: undefined,
        prompts: [], itemPhases: new Map(), streamedText: new Set(), streamedReasoning: new Set(), toolDetails: new Map(),
    };
}
/** Multiple tool calls and thread events can report the same child. Key by its thread, never by a tool id. */
export class CodexSubagents {
    now;
    onListenerError;
    agents = new Map();
    transcripts = new Map();
    listeners = new Set();
    /**
     * @param now - clock for snapshot timestamps.
     * @param onListenerError - receives an observer failure; tracking and the parent stream continue regardless.
     */
    constructor(now = Date.now, onListenerError) {
        this.now = now;
        this.onListenerError = onListenerError;
    }
    snapshot() {
        const active = [];
        const recent = [];
        for (const agent of this.agents.values()) {
            if (finished(agent.status))
                recent.push(agent);
            else
                active.push(agent);
        }
        return [...active, ...recent];
    }
    /**
     * Subscribe to read-only child transcript events. Events are delivered synchronously in protocol order.
     * @param listener - called for each child prompt, reasoning, text, tool and terminal event.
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
    transcript(id) {
        let state = this.transcripts.get(id);
        if (state === undefined) {
            state = emptyTranscript();
            this.transcripts.set(id, state);
        }
        return state;
    }
    /** Reset everything scoped to one flight; earlier turns become stale so late notifications cannot mix in. */
    resetFlight(state) {
        if (state.activeTurnId !== undefined)
            state.staleTurnIds.add(state.activeTurnId);
        state.activeTurnId = undefined;
        state.prompts.length = 0;
        state.itemPhases.clear();
        state.streamedText.clear();
        state.streamedReasoning.clear();
        state.toolDetails.clear();
    }
    publishStart(id, agent, state) {
        state.started = true;
        state.active = true;
        this.publish({
            kind: 'start', subagentId: id,
            ...agent.name === undefined ? {} : { name: agent.name },
            ...agent.role === undefined ? {} : { role: agent.role },
            ...agent.model === undefined ? {} : { model: agent.model },
            ...agent.startedAt === undefined ? {} : { startedAt: agent.startedAt },
        });
    }
    /** A finished child became active again: open another flight under the same subagent id. */
    reopenFlight(id, agent) {
        const state = this.transcript(id);
        if (state.terminal)
            return;
        this.resetFlight(state);
        this.publishStart(id, agent, state);
    }
    /**
     * Open the child's transcript channel on real activity, emitting `start` with coarse metadata only
     * at the beginning of each flight. Permanently closed transcripts never reopen.
     */
    openSession(id) {
        const agent = this.agents.get(id);
        if (agent === undefined)
            return undefined;
        const state = this.transcript(id);
        if (state.terminal)
            return undefined;
        if (!state.active) {
            this.resetFlight(state);
            this.publishStart(id, agent, state);
        }
        return { agent, state };
    }
    /** Publish the end of the open flight; completed flights stay reusable, permanent closure seals the transcript. */
    publishEnd(id, agent, state) {
        state.active = false;
        if (state.activeTurnId !== undefined)
            state.staleTurnIds.add(state.activeTurnId);
        state.activeTurnId = undefined;
        this.publish({
            kind: 'end', subagentId: id,
            status: agent.status === 'completed' ? 'completed' : agent.status === 'failed' ? 'failed' : 'stopped',
            ...agent.finishedAt === undefined ? {} : { finishedAt: agent.finishedAt },
            ...agent.durationMs === undefined ? {} : { durationMs: agent.durationMs },
            ...agent.tokens === undefined ? {} : { tokens: agent.tokens },
        });
    }
    /**
     * End the current flight once the snapshot row is settled. `completed` is a reusable flight end;
     * `failed`/`stopped` and `seal` (thread closed/archived/deleted, process exit) permanently retire
     * the transcript. An already-ended flight is not ended twice; a new active flight always ends.
     */
    endSession(id, seal = false) {
        const agent = this.agents.get(id);
        if (agent === undefined || !finished(agent.status))
            return;
        const state = this.transcript(id);
        if (state.terminal)
            return;
        const permanent = seal || agent.status === 'failed' || agent.status === 'stopped';
        if (!state.active) {
            if (!state.started)
                this.openSession(id);
            else {
                if (permanent)
                    state.terminal = true;
                return;
            }
        }
        this.publishEnd(id, agent, state);
        if (permanent)
            state.terminal = true;
    }
    /**
     * Emit one delivered user prompt. The thread preview is the initial user message; an exact or
     * fuller copy of the same message (collab prompt, userMessage item) is not a second user turn.
     */
    emitPrompt(id, text, source) {
        if (text.trim().length === 0)
            return;
        const live = this.openSession(id);
        if (live === undefined)
            return;
        for (const previous of live.state.prompts) {
            if (previous.text === text)
                return;
            if ((previous.source === 'preview' || source === 'preview')
                && (previous.text.startsWith(text) || text.startsWith(previous.text)))
                return;
        }
        live.state.prompts.push({ text, source });
        this.publish({ kind: 'prompt', subagentId: id, text });
    }
    /** The app-server process exited: settle every still-open child transcript (active flights stop). */
    settle() {
        for (const [id, agent] of [...this.agents]) {
            const state = this.transcripts.get(id);
            if (state?.terminal)
                continue;
            if (finished(agent.status)) {
                this.endSession(id, true);
            }
            else {
                this.update(id, 'stopped', agent.name, { lastActivity: null });
                this.endSession(id, true);
            }
        }
    }
    update(id, status, name, meta = {}) {
        const previous = this.agents.get(id);
        // A permanently retired child never returns to a running/waiting snapshot row; late resume or
        // activity reports must not make the parent status disagree with the sealed transcript.
        if (!finished(status) && this.transcripts.get(id)?.terminal === true)
            return;
        const timestamp = this.now();
        const nextName = name ?? previous?.name;
        const role = meta.role ?? previous?.role;
        const model = meta.model ?? previous?.model;
        const parentId = meta.parentId ?? previous?.parentId;
        const background = meta.background ?? previous?.background;
        const tokens = meta.tokens ?? previous?.tokens;
        const nowFinished = finished(status);
        const wasFinished = previous !== undefined && finished(previous.status);
        // A settled activity label is stale; only an in-flight child can be waiting on approval or input.
        const lastActivity = nowFinished ? undefined
            : meta.lastActivity === undefined ? previous?.lastActivity
                : meta.lastActivity === null ? undefined : meta.lastActivity;
        let startedAt;
        let finishedAt;
        let durationMs;
        if (nowFinished) {
            if (wasFinished && previous !== undefined && previous.finishedAt !== undefined) {
                startedAt = previous.startedAt;
                finishedAt = previous.finishedAt;
                durationMs = previous.durationMs;
            }
            else {
                startedAt = previous?.startedAt;
                finishedAt = timestamp;
                durationMs = startedAt === undefined ? undefined : Math.max(0, finishedAt - startedAt);
            }
        }
        else {
            // A finished child that runs again starts a new flight; ordinary in-flight updates keep the first observation.
            startedAt = wasFinished ? timestamp : previous?.startedAt ?? timestamp;
        }
        const next = {
            id,
            status,
            ...nextName === undefined ? {} : { name: nextName },
            ...role === undefined ? {} : { role },
            ...model === undefined ? {} : { model },
            ...parentId === undefined ? {} : { parentId },
            ...startedAt === undefined ? {} : { startedAt },
            ...finishedAt === undefined ? {} : { finishedAt },
            ...durationMs === undefined ? {} : { durationMs },
            ...tokens === undefined ? {} : { tokens },
            ...lastActivity === undefined ? {} : { lastActivity },
            ...background === undefined ? {} : { background },
        };
        if (previous !== undefined && sameAgent(previous, next))
            return;
        // Existing ordering: a call that just settled moves to the end of the recent list, keeping snapshot order stable.
        const reorder = nowFinished && (!wasFinished || previous?.status !== status || previous?.name !== nextName);
        if (reorder)
            this.agents.delete(id);
        this.agents.set(id, next);
        // A completed child becoming active again starts a fresh flight under the same subagent id.
        if (previous?.status === 'completed' && !nowFinished)
            this.reopenFlight(id, next);
        if (nowFinished && this.agents.size > RECENT_LIMIT) {
            const recent = [...this.agents.values()].filter(agent => finished(agent.status));
            if (recent.length > RECENT_LIMIT)
                this.agents.delete(recent[0].id);
        }
    }
    /** The parent tool's status describes the request. Child outcomes are in agentsStates. */
    item(parent, value, late = false) {
        const item = record(value);
        if (item?.type === 'subAgentActivity') {
            const id = item.agentThreadId;
            if (typeof id !== 'string' || !id || id === parent)
                return;
            if (late && (!this.agents.has(id) || (item.kind !== 'completed' && item.kind !== 'interrupted')))
                return;
            const name = pathName(item.agentPath);
            // The activity item records the model resolved at sub-agent creation.
            const meta = { parentId: label(parent), model: modelName(item.model) };
            switch (item.kind) {
                case 'started':
                case 'interacted':
                    this.update(id, 'running', name, meta);
                    this.openSession(id);
                    break;
                case 'completed':
                    this.update(id, 'completed', name, meta);
                    this.endSession(id);
                    break;
                case 'interrupted':
                    this.update(id, 'stopped', name, meta);
                    this.endSession(id);
                    break;
            }
            return;
        }
        if (late || item?.type !== 'collabAgentToolCall' || item.senderThreadId !== parent)
            return;
        const meta = {
            model: modelName(item.model),
            parentId: label(item.senderThreadId),
            background: typeof item.background === 'boolean' ? item.background : undefined,
        };
        const states = record(item.agentsStates) ?? {};
        for (const [id, state] of Object.entries(states)) {
            const status = collabStatus(record(state)?.status);
            if (id && id !== parent && status !== undefined)
                this.update(id, status, undefined, meta);
        }
        const completed = item.status === 'completed';
        // The wire payload is untrusted: accept only a real list of non-empty child ids other than the parent.
        const receivers = Array.isArray(item.receiverThreadIds) && completed
            ? item.receiverThreadIds.filter((id) => typeof id === 'string' && id.length > 0 && id !== parent)
            : [];
        if (completed) {
            for (const id of receivers) {
                if (item.tool === 'closeAgent' || item.tool === 'interruptAgent') {
                    this.update(id, 'stopped', undefined, meta);
                }
                else if (!Object.hasOwn(states, id) && typeof item.tool === 'string' && RECEIVER_RUNNING_TOOLS.has(item.tool)) {
                    this.update(id, 'running', undefined, meta);
                }
            }
        }
        // Snapshot rows settle first; transcript events then follow protocol causality: the delivered
        // prompt precedes the child's resulting content and its terminal state.
        if (completed && typeof item.prompt === 'string' && typeof item.tool === 'string' && PROMPT_TOOLS.has(item.tool)) {
            for (const id of receivers)
                this.emitPrompt(id, item.prompt, 'collab');
        }
        for (const [id, state] of Object.entries(states)) {
            if (!id || id === parent || !this.agents.has(id) || collabStatus(record(state)?.status) === undefined)
                continue;
            const agent = this.agents.get(id);
            if (finished(agent.status))
                this.endSession(id);
            else
                this.openSession(id);
        }
        if (completed) {
            for (const id of receivers) {
                const current = this.agents.get(id);
                if (current === undefined)
                    continue;
                if (finished(current.status))
                    this.endSession(id);
                else if (typeof item.tool === 'string' && RECEIVER_RUNNING_TOOLS.has(item.tool))
                    this.openSession(id);
            }
        }
    }
    /** Whether a child notification belongs to the flight's current turn rather than an earlier completed one. */
    acceptsTurn(state, params) {
        const turnId = typeof params.turnId === 'string' && params.turnId !== '' ? params.turnId : undefined;
        if (turnId === undefined)
            return true;
        if (state.activeTurnId !== undefined)
            return state.activeTurnId === turnId;
        return !state.staleTurnIds.has(turnId);
    }
    /** Emit one child delta (agent-message text or reasoning summary) to its own transcript. */
    emitChildDelta(threadId, method, params) {
        const live = this.openSession(threadId);
        if (live === undefined)
            return;
        const delta = typeof params.delta === 'string' ? params.delta : '';
        if (delta.length === 0)
            return;
        const { state } = live;
        const id = typeof params.itemId === 'string' ? params.itemId : '';
        if (method === 'item/agentMessage/delta') {
            state.streamedText.add(id);
            const phase = state.itemPhases.get(id);
            this.publish({ kind: 'text', subagentId: threadId, text: delta, ...phase === undefined ? {} : { phase } });
            return;
        }
        if (method === 'item/reasoning/summaryTextDelta') {
            state.streamedReasoning.add(id);
            this.publish({ kind: 'reasoning', subagentId: threadId, text: delta });
        }
    }
    /** Map one child item lifecycle to transcript events; deltas already streamed are never repeated. */
    emitChildItem(threadId, item, completed) {
        const live = this.openSession(threadId);
        if (live === undefined)
            return;
        const { state } = live;
        const id = typeof item.id === 'string' ? item.id : '';
        if (item.type === 'userMessage') {
            const text = userMessageText(item);
            if (text.length > 0)
                this.emitPrompt(threadId, text, 'user');
            return;
        }
        if (item.type === 'agentMessage') {
            if (!completed) {
                if (id !== '') {
                    const phase = codexTextPhase(item.phase);
                    if (phase === undefined)
                        state.itemPhases.delete(id);
                    else
                        state.itemPhases.set(id, phase);
                }
                return;
            }
            const phase = codexTextPhase(item.phase);
            state.itemPhases.delete(id);
            const streamed = state.streamedText.delete(id) || state.streamedText.delete('');
            if (streamed)
                return;
            if (typeof item.text === 'string' && item.text.length > 0) {
                this.publish({ kind: 'text', subagentId: threadId, text: item.text, ...phase === undefined ? {} : { phase } });
            }
            return;
        }
        if (item.type === 'reasoning') {
            if (!completed)
                return;
            const streamed = state.streamedReasoning.delete(id) || state.streamedReasoning.delete('');
            if (streamed)
                return;
            const text = reasoningText(item);
            if (text.length > 0)
                this.publish({ kind: 'reasoning', subagentId: threadId, text });
            return;
        }
        // Visible tool kinds share the parent's structured projection, including its redaction.
        const tracked = trackCodexTool(state.toolDetails, item, completed);
        if (tracked === undefined)
            return;
        const { callId, description } = tracked;
        this.publish({
            kind: 'tool', subagentId: threadId, callId,
            title: description.title, toolKind: description.toolKind, status: description.status, detail: description.detail,
        });
    }
    /**
     * Route one live child-thread item or delta notification. The parent snapshot only updates a fixed
     * coarse activity category while the child is in flight; the child's own transcript receives its
     * content. Unknown children, other conversations' threads, permanently retired children and stale
     * notifications from an earlier turn are ignored. A completed child may open another flight.
     */
    childEvent(threadId, method, params) {
        if (typeof threadId !== 'string')
            return;
        const agent = this.agents.get(threadId);
        if (agent === undefined || finished(agent.status))
            return;
        const transcript = this.transcript(threadId);
        if (transcript.terminal || !this.acceptsTurn(transcript, params))
            return;
        if (method === 'item/started' || method === 'item/completed') {
            const item = record(params.item);
            if (item === undefined)
                return;
            const next = activityLabel(item);
            if (next !== undefined)
                this.update(threadId, agent.status, agent.name, { lastActivity: next });
            this.emitChildItem(threadId, item, method === 'item/completed');
            return;
        }
        if (method === 'item/agentMessage/delta') {
            this.update(threadId, agent.status, agent.name, { lastActivity: '回复中' });
            this.emitChildDelta(threadId, method, params);
            return;
        }
        if (method === 'item/reasoning/summaryTextDelta') {
            this.update(threadId, agent.status, agent.name, { lastActivity: '思考中' });
            this.emitChildDelta(threadId, method, params);
        }
    }
    /** Child notifications have their own turn ids and can arrive while the parent is idle. */
    thread(parent, method, params) {
        if (method === 'thread/started') {
            const thread = record(params.thread);
            const id = thread?.id;
            if (!thread || typeof id !== 'string' || !id || id === parent)
                return;
            const spawn = record(record(record(thread.source)?.subAgent)?.thread_spawn);
            if ((thread.parentThreadId ?? spawn?.parent_thread_id) !== parent)
                return;
            const previous = this.agents.get(id);
            const name = pathName(spawn?.agent_path) ?? previous?.name ?? label(thread.agentNickname)
                ?? label(spawn?.agent_nickname) ?? label(thread.agentRole) ?? label(spawn?.agent_role);
            const role = label(thread.agentRole) ?? label(thread.agentType) ?? label(spawn?.agent_role) ?? label(spawn?.agent_type);
            const model = modelName(thread.model) ?? modelName(spawn?.model);
            const parentId = label(thread.parentThreadId) ?? label(spawn?.parent_thread_id);
            const background = typeof thread.background === 'boolean' ? thread.background
                : typeof spawn?.background === 'boolean' ? spawn.background : undefined;
            const meta = { role, model, parentId, background };
            // A newly created thread can be idle before its first turn starts.
            const initial = threadStatus(thread.status);
            const status = initial === 'completed' || !initial ? previous?.status ?? 'starting' : initial;
            this.update(id, status, name, { ...meta, ...status === 'waiting' ? { lastActivity: waitingLabel(thread.status) ?? null } : {} });
            // Only a direct child of this parent conversation opens a transcript channel.
            if (this.agents.get(id)?.parentId !== parent)
                return;
            if (this.transcript(id).terminal)
                return;
            this.openSession(id);
            if (typeof thread.preview === 'string')
                this.emitPrompt(id, thread.preview, 'preview');
            return;
        }
        const id = params.threadId;
        if (typeof id !== 'string')
            return;
        const agent = this.agents.get(id);
        if (!agent)
            return;
        if (method === 'thread/tokenUsage/updated') {
            const total = record(record(params.tokenUsage)?.total);
            const reported = total?.totalTokens;
            const input = total?.inputTokens;
            const output = total?.outputTokens;
            const tokens = count(reported) ? reported : count(input) && count(output) ? input + output : undefined;
            if (tokens !== undefined)
                this.update(id, agent.status, agent.name, { tokens });
            return;
        }
        if (method === 'turn/started') {
            const state = this.transcript(id);
            if (state.terminal)
                return;
            const turn = record(params.turn);
            const turnId = typeof turn?.id === 'string' && turn.id !== '' ? turn.id
                : typeof params.turnId === 'string' && params.turnId !== '' ? params.turnId : undefined;
            // A late start notification from an earlier flight's turn never reopens the child.
            if (turnId !== undefined && state.staleTurnIds.has(turnId) && state.activeTurnId !== turnId)
                return;
            // A completed child becoming active starts a new flight (and publishes its fresh start) here.
            this.update(id, 'running', agent.name, { lastActivity: null });
            if (turnId !== undefined) {
                if (state.activeTurnId !== undefined && state.activeTurnId !== turnId)
                    state.staleTurnIds.add(state.activeTurnId);
                state.staleTurnIds.delete(turnId);
                state.activeTurnId = turnId;
            }
            this.openSession(id);
            return;
        }
        if (method === 'turn/completed') {
            const state = this.transcript(id);
            if (state.terminal)
                return;
            const turn = record(params.turn);
            const turnId = typeof turn?.id === 'string' && turn.id !== '' ? turn.id
                : typeof params.turnId === 'string' && params.turnId !== '' ? params.turnId : undefined;
            // Only the live turn of the current flight may move the snapshot or end its transcript.
            if (turnId !== undefined && state.staleTurnIds.has(turnId) && state.activeTurnId !== turnId)
                return;
            const status = turn?.status;
            if (turnId !== undefined && (state.activeTurnId === turnId || state.activeTurnId === undefined)) {
                state.staleTurnIds.add(turnId);
                state.activeTurnId = undefined;
            }
            if (status === 'completed') {
                // A completed turn is an intermediate result: the thread stays reusable and emits no end.
                this.update(id, 'completed', agent.name, { lastActivity: null });
                // A turn that completed without any content still opens the transcript once for this child.
                if (!state.started)
                    this.openSession(id);
            }
            if (status === 'failed') {
                this.update(id, 'failed', agent.name, { lastActivity: null });
                this.endSession(id);
            }
            if (status === 'interrupted') {
                this.update(id, 'stopped', agent.name, { lastActivity: null });
                this.endSession(id);
            }
            return;
        }
        if (method === 'thread/closed' || method === 'thread/archived' || method === 'thread/deleted') {
            const current = this.agents.get(id);
            if (current !== undefined && !finished(current.status))
                this.update(id, 'stopped', current.name, { lastActivity: null });
            // Closing, archiving or deleting a thread is permanent: no later flight may reopen it.
            this.endSession(id, true);
            return;
        }
        if (method !== 'thread/status/changed')
            return;
        const status = threadStatus(params.status);
        if (status === undefined || (finished(agent.status) && (status === 'completed' || status === 'stopped')))
            return;
        const lastActivity = status === 'waiting' ? waitingLabel(params.status) ?? null : null;
        this.update(id, status, agent.name, { lastActivity });
        if (status === 'failed' || status === 'stopped')
            this.endSession(id);
        else if (!finished(status))
            this.openSession(id);
    }
}
//# sourceMappingURL=subagents.js.map