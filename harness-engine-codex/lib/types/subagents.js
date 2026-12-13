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
function pathName(value) {
    return typeof value === 'string' ? label(value.split('/').at(-1)) : undefined;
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
/** Multiple tool calls and thread events can report the same child. Key by its thread, never by a tool id. */
export class CodexSubagents {
    agents = new Map();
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
    update(id, status, name = this.agents.get(id)?.name) {
        const previous = this.agents.get(id);
        if (previous?.status === status && previous.name === name)
            return;
        if (finished(status))
            this.agents.delete(id);
        this.agents.set(id, { id, status, ...name && { name } });
        if (finished(status) && this.agents.size > RECENT_LIMIT) {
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
            switch (item.kind) {
                case 'started':
                case 'interacted':
                    this.update(id, 'running', name);
                    break;
                case 'completed':
                    this.update(id, 'completed', name);
                    break;
                case 'interrupted':
                    this.update(id, 'stopped', name);
                    break;
            }
            return;
        }
        if (late || item?.type !== 'collabAgentToolCall' || item.senderThreadId !== parent)
            return;
        const states = record(item.agentsStates) ?? {};
        for (const [id, state] of Object.entries(states)) {
            const status = collabStatus(record(state)?.status);
            if (id && id !== parent && status !== undefined)
                this.update(id, status);
        }
        if (item.status !== 'completed' || !Array.isArray(item.receiverThreadIds))
            return;
        for (const id of item.receiverThreadIds) {
            if (typeof id !== 'string' || !id || id === parent)
                continue;
            if (item.tool === 'closeAgent' || item.tool === 'interruptAgent') {
                this.update(id, 'stopped');
            }
            else if (!Object.hasOwn(states, id) && (item.tool === 'spawnAgent' || item.tool === 'resumeAgent'
                || item.tool === 'sendInput' || item.tool === 'followupTask')) {
                this.update(id, 'running');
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
            // A newly created thread can be idle before its first turn starts.
            const initial = threadStatus(thread.status);
            this.update(id, initial === 'completed' || !initial ? previous?.status ?? 'starting' : initial, name);
            return;
        }
        const id = params.threadId;
        if (typeof id !== 'string')
            return;
        const agent = this.agents.get(id);
        if (!agent)
            return;
        if (method === 'turn/started')
            this.update(id, 'running');
        if (method === 'turn/completed') {
            const status = record(params.turn)?.status;
            if (status === 'completed')
                this.update(id, 'completed');
            if (status === 'failed')
                this.update(id, 'failed');
            if (status === 'interrupted')
                this.update(id, 'stopped');
        }
        if (method === 'thread/closed' && !finished(agent.status))
            this.update(id, 'stopped');
        if (method !== 'thread/status/changed')
            return;
        const status = threadStatus(params.status);
        if (status === undefined || (finished(agent.status) && (status === 'completed' || status === 'stopped')))
            return;
        this.update(id, status);
    }
}
//# sourceMappingURL=subagents.js.map