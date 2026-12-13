/**
 * The model route of one registered engine: an LLM adapter whose every conversation step runs one turn of the
 * Session's external engine conversation, plus the per-Session conversation pool behind it.
 * @module
 */
import { createHash } from 'node:crypto';
import { brandString } from '@deepseek-ai/dsh-brand';
import { resolveCredentialValue } from "./host.js";
import { renderPrompt } from '@deepseek-ai/dsh-system-prompt';
import { LlmAdapter, LlmError, resolveRetryPolicy } from '@deepseek-ai/dsh-llm';
import { stepFailure } from "./error.js";
import { formatContextWindow } from "./context-window.js";
/** A repeated engine request would resend input the engine may already have acted on, so engine routes never retry. */
const NO_RETRY = resolveRetryPolicy({ mode: 'normal', maxRetries: 0 }, 'harness engine route retryPolicy');
/**
 * Trailing note of the rendered Session prompt: an engine runs its own toolset, so the note names
 * either the mounted plugin tools or the ones this engine cannot reach.
 * @param displayName - engine name shown in the Session header.
 * @param mcpMounted - whether the Host mounted its plugin tools as an MCP server for this conversation.
 * @returns the adapter note.
 */
function engineNotice(displayName, mcpMounted) {
    const tools = mcpMounted
        ? 'DeepSeek Harness plugin tools are mounted as the MCP server `dsh` (some clients prefix their names, such as `mcp__dsh__memory_search`): memory, confluence, skill, web, github_workflow and todo_write run inside this very Session, so call them like any other tool.'
        : 'DeepSeek Harness plugin tools such as github_workflow, memory_*, confluence_*, subagent, todo_write, ask_user_question, and schedule_* are not mounted in this engine: when a step needs one, say so and continue instead of pretending to call it.';
    return [
        '## Execution environment',
        '',
        `This Session runs on the ${displayName} engine. The rules, stages, and acceptance standards above still govern your work and take precedence over your harness defaults.`,
        tools,
    ].join('\n');
}
/** Chunks produced by engine callbacks, drained by the adapter stream in order. */
class ChunkQueue {
    items = [];
    wake;
    ended = false;
    failure;
    push(chunk) {
        if (this.ended)
            return;
        this.items.push(chunk);
        this.notify();
    }
    close() {
        this.ended = true;
        this.notify();
    }
    fail(error) {
        if (this.ended)
            return;
        this.failure = { error };
        this.ended = true;
        this.notify();
    }
    async *drain() {
        while (true) {
            const next = this.items.shift();
            if (next !== undefined) {
                yield next;
                continue;
            }
            if (this.ended) {
                if (this.failure !== undefined)
                    throw this.failure.error;
                return;
            }
            this.wake = Promise.withResolvers();
            await this.wake.promise;
        }
    }
    notify() {
        const wake = this.wake;
        this.wake = undefined;
        wake?.resolve();
    }
}
/**
 * Assemble engine events into the block protocol: consecutive text or reasoning fragments share one block, and each
 * engine tool call contributes a start line and a result line to a reasoning block.
 */
class TurnWriter {
    push;
    index = -1;
    open;
    blocks = 0;
    usage;
    /** Title and category of each call seen so far; later states may omit either. */
    tools = new Map();
    constructor(push) {
        this.push = push;
    }
    write(event) {
        switch (event.kind) {
            case 'text':
                this.append('text', event.text);
                return;
            case 'reasoning':
                this.append('reasoning', event.text);
                return;
            case 'tool': {
                const known = this.tools.get(event.callId);
                const title = event.title.length > 0 ? event.title : known?.title ?? event.callId;
                const kind = event.toolKind ?? known?.kind;
                const label = kind === undefined ? title : `[${kind}] ${title}`;
                if (event.status === 'completed' || event.status === 'failed') {
                    this.line(`${event.status === 'completed' ? '✓' : '✗'} ${label}`);
                }
                else if (known === undefined) {
                    this.line(`▶ ${label}`);
                }
                this.tools.set(event.callId, { title, kind });
                return;
            }
            case 'usage':
                this.usage = event.usage;
                return;
            default: {
                const unknown = event;
                throw new Error(`harness: unknown engine event ${JSON.stringify(unknown)}`);
            }
        }
    }
    finish(outcome, engineName) {
        this.closeBlock();
        if (this.usage !== undefined)
            this.push({ type: 'usage', usage: this.usage });
        switch (outcome.kind) {
            case 'completed':
                this.push(this.blocks === 0
                    ? { type: 'finish', reason: { kind: 'error', failure: { message: `${engineName} ended the turn without output`, code: 'EMPTY_RESPONSE' } } }
                    : { type: 'finish', reason: { kind: 'stop' } });
                return;
            case 'max-tokens':
                this.push({ type: 'finish', reason: { kind: 'max-tokens' } });
                return;
            case 'cancelled':
                this.push({ type: 'finish', reason: { kind: 'aborted', failure: { message: `${engineName} turn cancelled`, code: 'ABORTED' } } });
                return;
            case 'failed':
                this.push({ type: 'finish', reason: { kind: 'error', failure: { message: outcome.message, code: outcome.code } } });
                return;
            default: {
                const unknown = outcome;
                throw new Error(`harness: unknown engine turn outcome ${JSON.stringify(unknown)}`);
            }
        }
    }
    line(text) {
        const open = this.open;
        const separator = open?.type === 'reasoning' && open.text.length > 0 && !open.text.endsWith('\n') ? '\n' : '';
        this.append('reasoning', `${separator}${text}\n`);
    }
    append(type, text) {
        if (text.length === 0)
            return;
        if (this.open?.type !== type) {
            this.closeBlock();
            this.index += 1;
            this.open = { type, text: '' };
            this.push({ type: 'block-start', index: this.index, blockType: type });
        }
        this.open.text += text;
        this.push(type === 'text'
            ? { type: 'text-delta', index: this.index, text }
            : { type: 'reasoning-delta', index: this.index, text });
    }
    closeBlock() {
        const open = this.open;
        if (open === undefined)
            return;
        this.open = undefined;
        this.blocks += 1;
        this.push({ type: 'block-end', index: this.index, block: { type: open.type, text: open.text } });
    }
}
/** Modalities a route's model advertises; an undeclared model accepts text only. */
function modalitiesOf(model) {
    return model.inputModalities ?? ['text'];
}
/** Text an engine receives in place of an image it cannot take. */
function imagePlaceholder(ref) {
    const digest = String(ref.attachmentId).slice('sha256:'.length, 'sha256:'.length + 8);
    return `[image omitted because this engine accepts text only; attachment sha256:${digest}]`;
}
/** Text an engine receives in place of an image the Session already offloaded. */
function offloadedPlaceholder(ref, path) {
    const identity = `image omitted to fit request image limits; ${ref.name === undefined ? String(ref.attachmentId) : `${JSON.stringify(ref.name)} (${ref.attachmentId})`}.`;
    return path === undefined
        ? `[${identity} No local image path is available; ask the user to attach it again if needed.]`
        : `[${identity} Read-only copy at ${JSON.stringify(path)}.]`;
}
/** One registered engine's provider routes, conversation pool, and turn execution. */
export class EngineRoute {
    ctx;
    engine;
    records;
    bridge;
    /** The adapter registered on `ctx.llm` for every route of the engine. */
    adapter;
    entries = new Map();
    pending = new Map();
    active = new Map();
    closing = false;
    /**
     * @param ctx - harness service context providing Agents, LLM, credentials, and the optional policy services.
     * @param engine - validated engine registration.
     * @param records - binding and conversation records owned by the harness service.
     * @param bridge - loopback MCP endpoint handed to each conversation, when the Host offers one.
     */
    constructor(ctx, engine, records, bridge = undefined) {
        this.ctx = ctx;
        this.engine = engine;
        this.records = records;
        this.bridge = bridge;
        this.adapter = new EngineRouteAdapter(this);
    }
    /** Observe only the live engine for this Session. This never opens or wakes a conversation. */
    processStatus(sessionId) {
        const entry = this.entries.get(brandString(sessionId));
        if (entry === undefined)
            return null;
        const { childCount, subagents, contextWindow, contextUsed } = entry.conversation;
        return {
            engine: this.engine.displayName,
            busy: this.active.has(entry.agent),
            children: childCount ?? 0,
            ...subagents === undefined ? {} : {
                subagents: subagents.map(({ id, name, status }) => ({ id, status, ...name ? { name } : {} })),
            },
            ...contextUsed === undefined ? {} : { contextUsed },
            ...contextWindow === undefined ? {} : { contextWindow },
        };
    }
    /**
     * Resolve one route of this engine.
     * @param provider - route name.
     * @returns the route.
     * @throws LlmError `NO_ADAPTER` when the engine does not serve the route.
     */
    route(provider) {
        const route = Object.hasOwn(this.engine.routes, provider) ? this.engine.routes[provider] : undefined;
        if (route === undefined)
            throw new LlmError(`${this.engine.displayName} serves no route "${provider}"`, 'NO_ADAPTER');
        return route;
    }
    /**
     * Run one model call: a conversation step becomes one engine turn; an auxiliary request goes to the auxiliary route.
     * @param options - the request the Agent loop or an auxiliary caller assembled.
     * @returns the turn's chunks.
     */
    async *stream(options) {
        if (options.purpose !== undefined) {
            yield* this.auxiliary(options);
            return;
        }
        const name = this.engine.displayName;
        const agent = options.sessionId === undefined ? undefined : this.ctx.agents.get(options.sessionId);
        if (agent === undefined) {
            throw stepFailure('HARNESS_ENGINE_UNAVAILABLE', `${name} answers the conversation steps of a live Session only.`);
        }
        const queue = new ChunkQueue();
        const controller = new AbortController();
        const signal = options.signal === undefined
            ? controller.signal
            : AbortSignal.any([options.signal, controller.signal]);
        // One process can serve only one turn at a time. Read its delivery cursor after the preceding turn settles.
        const prior = this.pending.get(agent.id) ?? Promise.resolve();
        const work = prior.then(async () => {
            signal.throwIfAborted();
            if (this.closing || this.ctx.agents.get(agent.id) !== agent) {
                throw stepFailure('HARNESS_ENGINE_UNAVAILABLE', `${name} is no longer available for this session.`);
            }
            this.active.set(agent, controller);
            try {
                await this.runTurn(agent, options, queue, signal);
            }
            finally {
                this.active.delete(agent);
            }
        }).then(() => queue.close(), (error) => queue.fail(error));
        this.pending.set(agent.id, work);
        void work.then(() => {
            if (this.pending.get(agent.id) === work)
                this.pending.delete(agent.id);
        });
        // A queued request can be cancelled without interrupting the preceding turn.
        const onAbort = () => {
            if (this.active.get(agent) !== controller)
                queue.fail(signal.reason);
        };
        signal.addEventListener('abort', onAbort, { once: true });
        if (signal.aborted)
            onAbort();
        try {
            yield* queue.drain();
        }
        finally {
            signal.removeEventListener('abort', onAbort);
            queue.close();
            if (this.active.get(agent) === controller || this.pending.get(agent.id) === work)
                controller.abort();
        }
    }
    async runTurn(agent, options, queue, signal) {
        const name = this.engine.displayName;
        const binding = this.records.bindingOf(agent.session);
        if (binding !== null && (binding.engine !== this.engine.id || binding.provider !== options.provider
            || binding.model !== options.model || (binding.reasoningEffort !== undefined && binding.reasoningEffort !== options.reasoningEffort))) {
            throw stepFailure('HARNESS_MODEL_LOCKED', `This session is bound to ${binding.provider}/${binding.model}; start a new session to use ${name}.`);
        }
        const previous = this.records.conversationOf(agent.session, this.engine.id);
        if (previous?.inherited === true) {
            throw stepFailure('HARNESS_ENGINE_FORK_UNSUPPORTED', `A forked session cannot continue the ${name} conversation of its source; start a new session.`);
        }
        const input = await this.newInput(options.messages, previous?.deliveredThrough ?? null, options, signal);
        if (input === undefined) {
            throw stepFailure('HARNESS_ENGINE_NO_INPUT', `${name} already received every message of this session; send a new message to continue.`);
        }
        signal.throwIfAborted();
        const entry = await this.conversationFor(agent, options, previous, signal);
        try {
            signal.throwIfAborted();
            const conversation = entry.conversation;
            const writer = new TurnWriter((chunk) => { queue.push(chunk); });
            const outcome = await conversation.turn({
                content: input.content,
                text: input.content.filter(part => typeof part === 'string'),
                images: input.content.filter(part => typeof part !== 'string'),
                ...options.reasoningEffort === undefined ? {} : { reasoningEffort: options.reasoningEffort },
                signal,
                delivered: () => {
                    const externalSessionId = conversation.externalSessionId;
                    this.rememberConversation(agent, externalSessionId, entry.cwd);
                    if (externalSessionId.length === 0)
                        return;
                    this.records.recordDelivered(agent.session, {
                        engine: this.engine.id,
                        externalSessionId,
                        throughMessageId: input.throughMessageId,
                    });
                },
                emit: (event) => { writer.write(event); },
                decide: request => this.decide(agent, request, signal),
            });
            writer.finish(outcome, name);
        }
        finally {
            this.scheduleIdle(agent);
        }
    }
    /**
     * Close the conversation of one Session, when this engine holds one.
     * @param agent - Agent whose conversation is released; a later replacement under the same id is untouched.
     * @returns after the conversation process is released.
     */
    async release(agent) {
        this.active.get(agent)?.abort();
        const entry = this.entries.get(agent.id);
        if (entry === undefined || entry.agent !== agent)
            return;
        await this.drop(entry);
    }
    /**
     * Close every conversation; later steps of this engine fail until it registers again.
     * @returns after every conversation process is released.
     */
    async close() {
        this.closing = true;
        for (const controller of this.active.values())
            controller.abort();
        await Promise.all([...this.pending.values(), ...[...this.entries.values()].map(entry => this.drop(entry))]);
    }
    async drop(entry) {
        if (this.entries.get(entry.agent.id) === entry)
            this.entries.delete(entry.agent.id);
        if (entry.idle !== undefined)
            clearTimeout(entry.idle);
        await entry.conversation.close();
    }
    scheduleIdle(agent) {
        const entry = this.entries.get(agent.id);
        if (entry === undefined || entry.agent !== agent)
            return;
        if (entry.idle !== undefined)
            clearTimeout(entry.idle);
        entry.idle = setTimeout(() => {
            entry.idle = undefined;
            this.drop(entry).catch((error) => {
                this.ctx.logger.warn(`harness ${this.engine.id}: idle release failed: %o`, error);
            });
        }, this.engine.idleTimeoutMs);
        entry.idle.unref();
    }
    /**
     * Render the prompt the Session's preset assembled, so an engine model runs the same mode as the
     * native loop. Several engines keep their own system prompt: the rendered text is appended there.
     * @param agent - Agent whose Session and preset the prompt describes.
     * @param mcpMounted - whether this conversation also mounts the Host's plugin tools.
     * @returns the rendered prompt with the adapter note, or undefined when the host assembles none.
     */
    async instructionsOf(agent, mcpMounted) {
        const systemPrompt = this.ctx.get('systemPrompt');
        if (systemPrompt === undefined)
            return undefined;
        try {
            const text = renderPrompt(await systemPrompt.assemble({ agent, session: agent.session })).trim();
            return text.length === 0 ? undefined : `${text}\n\n${engineNotice(this.engine.displayName, mcpMounted)}`;
        }
        catch (error) {
            // A malformed section must not take the engine conversation down with it.
            this.ctx.logger.warn(`harness ${this.engine.id}: system prompt assembly failed: %o`, error);
            return undefined;
        }
    }
    async conversationFor(agent, options, previous, signal) {
        if (this.closing)
            throw stepFailure('HARNESS_ENGINE_UNAVAILABLE', `${this.engine.displayName} is unloading.`);
        const existing = this.entries.get(agent.id);
        if (existing !== undefined && existing.agent === agent) {
            if (existing.idle !== undefined)
                clearTimeout(existing.idle);
            existing.idle = undefined;
            return existing;
        }
        if (existing !== undefined)
            await this.drop(existing);
        const route = this.route(options.provider);
        const cwd = previous?.cwd ?? this.directoryOf(agent);
        const env = await this.environment(route);
        const endpoint = await this.bridge?.endpointFor(agent);
        const instructions = await this.instructionsOf(agent, endpoint !== undefined);
        signal.throwIfAborted();
        const conversation = await this.engine.open({
            agent,
            provider: options.provider,
            model: options.model,
            ...options.reasoningEffort === undefined ? {} : { reasoningEffort: options.reasoningEffort },
            cwd,
            env,
            ...instructions === undefined ? {} : { instructions },
            ...endpoint === undefined ? {} : { mcpServers: [{ name: 'dsh', url: endpoint.url, headers: endpoint.headers }] },
            ...previous === undefined ? {} : { resume: { externalSessionId: previous.externalSessionId } },
            signal,
        });
        if (endpoint !== undefined)
            void conversation.closed.then(() => { void endpoint.close(); });
        try {
            signal.throwIfAborted();
            if (this.closing || this.ctx.agents.get(agent.id) !== agent) {
                throw stepFailure('HARNESS_ENGINE_UNAVAILABLE', `The session left before ${this.engine.displayName} finished starting.`);
            }
            this.rememberConversation(agent, conversation.externalSessionId, cwd);
        }
        catch (error) {
            await conversation.close();
            await endpoint?.close();
            throw error;
        }
        const entry = { agent, conversation, cwd, idle: undefined };
        this.entries.set(agent.id, entry);
        void conversation.closed.then(() => {
            if (this.entries.get(agent.id) !== entry)
                return;
            this.entries.delete(agent.id);
            if (entry.idle !== undefined)
                clearTimeout(entry.idle);
        });
        return entry;
    }
    /** Record an engine conversation id once the process has reported one. */
    rememberConversation(agent, externalSessionId, cwd) {
        if (externalSessionId.length === 0)
            return;
        const current = this.records.conversationOf(agent.session, this.engine.id);
        if (current?.externalSessionId === externalSessionId)
            return;
        this.records.recordConversation(agent.session, {
            engine: this.engine.id,
            externalSessionId,
            cwd,
        });
    }
    directoryOf(agent) {
        const directory = this.ctx.get('workingDirectory')?.get(agent.session) ?? agent.session.header.cwd;
        if (directory === undefined) {
            throw stepFailure('HARNESS_ENGINE_START_FAILED', `${this.engine.displayName} needs a session directory; this session records none.`);
        }
        return directory;
    }
    async environment(route) {
        const env = { ...route.env };
        for (const [name, reference] of Object.entries(route.credentialEnv)) {
            const value = await resolveCredentialValue(this.ctx, reference);
            if (value === undefined) {
                throw stepFailure('HARNESS_ENGINE_START_FAILED', `Credential ${reference} for ${this.engine.displayName} (${name}) is not configured.`);
            }
            env[name] = value;
        }
        return env;
    }
    async newInput(messages, deliveredThrough, options, signal) {
        let start = deliveredThrough === null ? -1 : messages.findIndex(message => message.id === deliveredThrough);
        if (start === -1)
            start = messages.findLastIndex(message => message.role === 'assistant');
        const content = [];
        let through;
        for (const message of messages.slice(start + 1)) {
            if (message.role !== 'user' || message.source === undefined)
                continue;
            // Context the harness adds for its own loop (runtime snapshots, notices, catalogs) is not engine input.
            if ('form' in message.source && message.source.form !== undefined)
                continue;
            const before = content.length;
            await this.collect(message.content, options, signal, content);
            if (content.length === before)
                continue;
            through = message.id;
        }
        return through === undefined ? undefined : { content, throughMessageId: through };
    }
    /**
     * Append one Session message's content to the turn input. An image the route's model does not
     * accept, and an image the Session already offloaded, become text the engine can still read.
     * @param content - blocks of one user message.
     * @param options - the request, naming the route and model the turn runs on.
     * @param signal - cancellation of the image reads.
     * @param parts - text and images in message order.
     */
    async collect(content, options, signal, parts) {
        const acceptsImages = this.acceptsImages(options);
        for (const block of content) {
            switch (block.type) {
                case 'text':
                    if (block.text.trim().length > 0)
                        parts.push(block.text);
                    break;
                case 'file':
                    parts.push(this.ctx.llm.fileRequestText(block.attachment));
                    break;
                case 'image':
                    if (block.offloaded === true) {
                        parts.push(offloadedPlaceholder(block.attachment, this.imageHostPath(block.attachment)));
                        break;
                    }
                    if (!acceptsImages) {
                        parts.push(imagePlaceholder(block.attachment));
                        break;
                    }
                    parts.push(await this.imageOf(block.attachment, options, signal));
                    break;
                default:
                    throw stepFailure('HARNESS_ENGINE_UNSUPPORTED_CONTENT', `${this.engine.displayName} accepts text, file references, and images only; remove the ${block.type} content and send again.`);
            }
        }
    }
    /** Whether the route's model declares image input. */
    acceptsImages(options) {
        const entry = this.route(options.provider).models.find(model => model.id === options.model);
        return entry !== undefined && modalitiesOf(entry).includes('image');
    }
    /** Absolute host path of one stored image, when the attachment backend is host-file-backed. */
    imageHostPath(ref) {
        const attachments = this.ctx.get('attachments');
        if (attachments === undefined || typeof attachments.imageHostPath !== 'function')
            return undefined;
        try {
            const path = attachments.imageHostPath(ref);
            return typeof path === 'string' && path.length > 0 ? path : undefined;
        }
        catch (error) {
            this.ctx.logger.warn(`harness ${this.engine.id}: image path lookup failed: %o`, error);
            return undefined;
        }
    }
    /**
     * Read one image from the host's attachment store in the request version the route asks for.
     * @param ref - durable normalized attachment reference.
     * @param options - the request, naming the route and model the turn runs on.
     * @param signal - cancellation of the read.
     * @returns the bytes and metadata the engine turn carries.
     */
    async imageOf(ref, options, signal) {
        const attachments = this.ctx.get('attachments');
        if (attachments === undefined || typeof attachments.readImageRequest !== 'function') {
            throw stepFailure('HARNESS_ENGINE_UNSUPPORTED_CONTENT', `${this.engine.displayName} cannot read image attachments: this host mounts no attachment service.`);
        }
        const target = this.ctx.llm.imageRequestTarget(options.provider, options.model, ref);
        const request = await attachments.readImageRequest(ref, target, signal);
        // A resized or re-encoded variant must not be replaced by the original file.
        const stored = this.imageHostPath(ref);
        const path = stored !== undefined && `sha256:${createHash('sha256').update(request.data).digest('hex')}` === ref.attachmentId
            ? stored
            : undefined;
        return {
            mediaType: request.mediaType,
            data: request.data,
            width: request.width,
            height: request.height,
            ...ref.name === undefined ? {} : { name: ref.name },
            ...path === undefined ? {} : { path },
        };
    }
    async decide(agent, request, signal) {
        const preset = this.ctx.get('permissionPresets')?.current(agent.session);
        const mode = (preset === undefined ? undefined : this.engine.permission.presets[preset]) ?? this.engine.permission.fallback;
        if (mode === 'allow')
            return 'allow';
        if (mode === 'reject')
            return 'deny';
        const approval = this.ctx.get('approval');
        if (approval === undefined)
            return 'deny';
        const timeout = this.engine.approvalTimeoutMs;
        const bounded = timeout === undefined ? signal : AbortSignal.any([signal, AbortSignal.timeout(timeout)]);
        try {
            const outcome = await approval.request({
                agent,
                toolName: `${this.engine.displayName}: ${request.toolName}`,
                reason: request.title,
                signal: bounded,
            });
            return outcome === 'allowed-once' ? 'allow' : 'deny';
        }
        catch (error) {
            // An approval that cannot be asked or audited fails closed.
            this.ctx.logger.warn(`harness ${this.engine.id}: permission request failed closed: %o`, error);
            return 'deny';
        }
    }
    auxiliary(options) {
        const route = this.engine.auxiliaryRoute;
        if (route === undefined) {
            throw stepFailure('HARNESS_AUXILIARY_UNAVAILABLE', `${this.engine.displayName} does not answer "${String(options.purpose)}" requests; configure its auxiliaryRoute.`);
        }
        const request = { ...options, provider: route.provider, model: route.model };
        delete request.reasoningEffort;
        return this.ctx.llm.stream(request);
    }
}
/** The `ctx.llm` adapter of one engine: catalog facts from configuration, requests answered by the engine route. */
class EngineRouteAdapter extends LlmAdapter {
    owner;
    constructor(owner) {
        super();
        this.owner = owner;
    }
    providerInfo(provider) {
        return { id: provider, name: this.owner.route(provider).displayName };
    }
    providerRetryPolicy() {
        return NO_RETRY;
    }
    listModels(provider) {
        return Promise.resolve(this.owner.route(provider).models.map((model) => ({
            provider, id: model.id, name: model.name, inputModalities: [...modalitiesOf(model)],
            ...model.contextWindow === undefined || !Number.isSafeInteger(model.contextWindow) || model.contextWindow <= 0
                ? {}
                : { badge: { text: formatContextWindow(model.contextWindow), tone: 'neutral' } },
        })));
    }
    resolveModel(provider, model) {
        const entry = this.owner.route(provider).models.find(candidate => candidate.id === model);
        if (entry === undefined) {
            return Promise.reject(new LlmError(`${this.owner.engine.displayName} route "${provider}" lists no model "${model}"`, 'UNKNOWN_MODEL'));
        }
        const efforts = entry.efforts ?? [];
        return Promise.resolve({
            provider,
            id: entry.id,
            name: entry.name,
            inputModalities: [...modalitiesOf(entry)],
            ...entry.contextWindow === undefined ? {} : { context: { contextWindow: entry.contextWindow } },
            ...efforts.length === 0 ? {} : {
                reasoning: {
                    efforts: efforts.map(effort => ({ id: brandString(effort), name: effort })),
                    ...entry.defaultEffort === undefined ? {} : { defaultEffort: brandString(entry.defaultEffort) },
                },
            },
        });
    }
    stream(options) {
        return this.owner.stream(options);
    }
}
//# sourceMappingURL=engine.js.map