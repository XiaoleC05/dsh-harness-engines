const RECENT_LIMIT = 8;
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
function sameAgent(previous, next) {
    const keys = new Set([...Object.keys(previous), ...Object.keys(next)]);
    for (const key of keys) {
        if (Reflect.get(previous, key) !== Reflect.get(next, key))
            return false;
    }
    return true;
}
/** Multiple tool calls and thread events can report the same child. Key by its thread, never by a tool id. */
export class CodexSubagents {
    now;
    agents = new Map();
    constructor(now = Date.now) {
        this.now = now;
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
    update(id, status, name, meta = {}) {
        const previous = this.agents.get(id);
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
            const meta = { parentId: label(parent) };
            switch (item.kind) {
                case 'started':
                case 'interacted':
                    this.update(id, 'running', name, meta);
                    break;
                case 'completed':
                    this.update(id, 'completed', name, meta);
                    break;
                case 'interrupted':
                    this.update(id, 'stopped', name, meta);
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
        if (item.status !== 'completed' || !Array.isArray(item.receiverThreadIds))
            return;
        for (const id of item.receiverThreadIds) {
            if (typeof id !== 'string' || !id || id === parent)
                continue;
            if (item.tool === 'closeAgent' || item.tool === 'interruptAgent') {
                this.update(id, 'stopped', undefined, meta);
            }
            else if (!Object.hasOwn(states, id) && (item.tool === 'spawnAgent' || item.tool === 'resumeAgent'
                || item.tool === 'sendInput' || item.tool === 'followupTask')) {
                this.update(id, 'running', undefined, meta);
            }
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
        if (method === 'turn/started')
            this.update(id, 'running', agent.name, { lastActivity: null });
        if (method === 'turn/completed') {
            const status = record(params.turn)?.status;
            if (status === 'completed')
                this.update(id, 'completed', agent.name, { lastActivity: null });
            if (status === 'failed')
                this.update(id, 'failed', agent.name, { lastActivity: null });
            if (status === 'interrupted')
                this.update(id, 'stopped', agent.name, { lastActivity: null });
        }
        if (method === 'thread/closed' && !finished(agent.status))
            this.update(id, 'stopped', agent.name, { lastActivity: null });
        if (method !== 'thread/status/changed')
            return;
        const status = threadStatus(params.status);
        if (status === undefined || (finished(agent.status) && (status === 'completed' || status === 'stopped')))
            return;
        const lastActivity = status === 'waiting' ? waitingLabel(params.status) ?? null : null;
        this.update(id, status, agent.name, { lastActivity });
    }
}
//# sourceMappingURL=subagents.js.map