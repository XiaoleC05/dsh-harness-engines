/**
 * One Session's Codex conversation: a long-lived `codex app-server --stdio` process.
 * Each model step is one `turn/start` on a thread created with `thread/start` or reopened with `thread/resume`.
 * @module
 */
import { randomUUID } from 'node:crypto';
import { rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { HarnessError } from '@deepseek-ai/dsh-error';
import { JsonRpcLineTransport, JsonRpcResponseError } from '@deepseek-ai/dsh-sdk-protocol';
import { CodexTurnNarrative, codexTextPhase } from "./narrative.js";
import { CodexSubagents } from "./subagents.js";
import { trackCodexTool } from "./tool-details.js";
/** Failure raised by the Codex app-server process. */
class CodexEngineError extends HarnessError {
    /**
     * @param message - names the failed stage and the safe next step.
     * @param code - `HARNESS_*` failure code.
     * @param options - standard `cause` chaining.
     */
    constructor(message, code, options) {
        super(message, code, options);
        this.name = 'CodexEngineError';
    }
}
const THREAD_POLICY = {
    approvalPolicy: 'on-request',
    approvalsReviewer: 'user',
    sandbox: 'workspace-write',
};
/** Child-thread notifications the adapter consumes for read-only sub-session tracking. */
function childTracked(method) {
    return method === 'thread/started' || method === 'thread/status/changed' || method === 'thread/closed'
        || method === 'thread/archived' || method === 'thread/deleted'
        || method === 'turn/started' || method === 'turn/completed' || method === 'thread/tokenUsage/updated'
        || method === 'item/started' || method === 'item/completed'
        || method === 'item/agentMessage/delta' || method === 'item/reasoning/summaryTextDelta';
}
/** Child item notifications carry live content; they only contribute the bounded activity label. */
function childItemEvent(method) {
    return method === 'item/started' || method === 'item/completed'
        || method === 'item/agentMessage/delta' || method === 'item/reasoning/summaryTextDelta';
}
function mcpOverrides(servers, env) {
    const args = [];
    for (const server of servers ?? []) {
        const url = new URL(server.url);
        const token = server.headers?.authorization?.match(/^Bearer (.+)$/iu)?.[1] ?? url.searchParams.get('token');
        if (token) {
            const key = 'DSH_MCP_TOKEN_' + args.length;
            env[key] = token;
            url.searchParams.delete('token');
            args.push('-c', `mcp_servers.${server.name}.bearer_token_env_var=${JSON.stringify(key)}`);
        }
        args.push('-c', `mcp_servers.${server.name}.url=${JSON.stringify(url.href)}`);
    }
    return args;
}
/**
 * Enforce a resolved capability policy through app-server config overrides.
 * Legacy requests without capabilities return no arguments and keep Codex discovery unchanged.
 */
export function capabilityOverrides(request, nativeMcpServers = []) {
    const capabilities = request.capabilities;
    if (capabilities === undefined)
        return [];
    const injected = new Set((request.mcpServers ?? []).map(server => server.name));
    const args = ['-c', 'skills.include_instructions=false'];
    for (const name of nativeMcpServers) {
        if (injected.has(name) || capabilities.nativeMcp[name] !== false)
            continue;
        const key = /^[\w-]+$/u.test(name) ? name : JSON.stringify(name);
        args.push('-c', `mcp_servers.${key}.enabled=false`);
    }
    return args;
}
export function providerOverrides(env) {
    const value = env.DSH_CODEX_BASE_URL?.trim();
    if (!value || !env.OPENAI_API_KEY?.trim())
        return [];
    let url;
    try {
        url = new URL(value);
    }
    catch {
        throw new Error('Codex 服务地址无效');
    }
    const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
    if ((url.protocol !== 'https:' && !(local && url.protocol === 'http:')) || url.username || url.password
        || url.search || url.hash || value.includes(env.OPENAI_API_KEY))
        throw new Error('Codex 服务地址无效');
    const provider = {
        name: 'DSH Switch', base_url: url.href.replace(/\/$/u, ''),
        wire_api: 'responses', env_key: 'OPENAI_API_KEY',
    };
    return ['-c', 'model_provider="dsh_switch"', ...Object.entries(provider).flatMap(([field, entry]) => ['-c', `model_providers.dsh_switch.${field}=${JSON.stringify(entry)}`])];
}
function detailOf(error) {
    const detail = typeof error === 'object' && error !== null ? Reflect.get(error, 'message') : undefined;
    const message = typeof detail === 'string' ? detail : String(error);
    return message.length <= 500 ? message : `${message.slice(0, 499)}…`;
}
function count(value) {
    return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}
async function askUser(ask, raw) {
    if (!Array.isArray(raw) || raw.length === 0 || raw.length > 32)
        return;
    const questions = raw.map((value) => {
        const q = objectOf(value, 'question');
        if (q.isSecret === true)
            throw new Error('不支持输入密钥');
        const options = Array.isArray(q.options)
            ? q.options.map((value) => textOf(objectOf(value, 'option').label, 'label'))
            : [];
        return { id: textOf(q.id, 'id'), question: textOf(q.question, 'question'), ...options.length ? { options } : {} };
    });
    if (new Set(questions.map(q => q.id)).size !== questions.length)
        return;
    const reply = await ask(questions);
    const answers = Object.fromEntries(questions.flatMap(({ id }) => Object.hasOwn(reply, id) && reply[id]?.length ? [[id, { answers: reply[id] }]] : []));
    return { answers };
}
export async function askForm(ask, raw) {
    if (raw.mode !== undefined && raw.mode !== 'form')
        return;
    const schema = objectOf(raw.requestedSchema, 'elicitation schema');
    if (schema.type !== undefined && schema.type !== 'object')
        return;
    const properties = objectOf(schema.properties, 'elicitation properties');
    const required = new Set(Array.isArray(schema.required) ? schema.required.filter((id) => typeof id === 'string') : []);
    const fields = Object.entries(properties);
    if (!fields.length || fields.length > 32 || [...required].some(id => !Object.hasOwn(properties, id)))
        return;
    const questions = fields.map(([id, value]) => {
        const field = objectOf(value, 'elicitation field');
        const kind = field.type;
        if (kind !== 'string' && kind !== 'integer' && kind !== 'number' && kind !== 'boolean' || field.format || field.oneOf || field.pattern) {
            throw new Error('不支持此表单字段');
        }
        const options = kind === 'boolean' ? ['是', '否']
            : Array.isArray(field.enum) ? field.enum.map((v) => textOf(v, 'enum value')) : [];
        const question = [raw.message, field.title ?? id, field.description].filter(v => typeof v === 'string' && v.length).join(' · ');
        return { id, question, ...options.length ? { options } : {} };
    });
    const result = await ask(questions);
    const content = new Map();
    for (const [id, entry] of fields) {
        const values = Object.hasOwn(result, id) ? result[id] : undefined;
        if (!values?.length && !required.has(id))
            continue;
        if (!values || values.length !== 1 || typeof values[0] !== 'string')
            return;
        const value = values[0];
        const field = objectOf(entry, 'elicitation field');
        if (field.type === 'boolean') {
            if (!['是', '否', 'true', 'false'].includes(value))
                return;
            content.set(id, value === '是' || value === 'true');
        }
        else if (field.type === 'integer' || field.type === 'number') {
            const number = Number(value);
            if (!value.trim() || !Number.isFinite(number) || field.type === 'integer' && !Number.isSafeInteger(number)
                || typeof field.minimum === 'number' && number < field.minimum
                || typeof field.maximum === 'number' && number > field.maximum)
                return;
            content.set(id, number);
        }
        else {
            const length = [...value].length;
            if (Array.isArray(field.enum) && !field.enum.includes(value)
                || count(field.minLength) && length < field.minLength || count(field.maxLength) && length > field.maxLength)
                return;
            content.set(id, value);
        }
    }
    if (!content.size)
        return;
    return { action: 'accept', content: Object.fromEntries(content), _meta: null };
}
/** The latest model call gives the prompt size. Thread totals include prior prompts. */
function lastUsage(value) {
    if (typeof value !== 'object' || value === null || !('last' in value))
        return undefined;
    const last = value.last;
    if (typeof last !== 'object' || last === null)
        return undefined;
    const { inputTokens, outputTokens, cachedInputTokens = 0, cacheWriteInputTokens = 0, reasoningOutputTokens, } = last;
    if (!count(inputTokens) || !count(outputTokens) || !count(cachedInputTokens) || !count(cacheWriteInputTokens)
        || cachedInputTokens + cacheWriteInputTokens > inputTokens || !count(inputTokens + outputTokens))
        return undefined;
    // Codex includes cache hits in inputTokens and reasoning in outputTokens.
    // Harness expects separate buckets for cache reads and writes.
    return {
        inputTokens: inputTokens - cachedInputTokens - cacheWriteInputTokens,
        outputTokens,
        cacheReadTokens: cachedInputTokens,
        cacheWriteTokens: cacheWriteInputTokens,
        totalTokens: inputTokens + outputTokens,
        ...count(reasoningOutputTokens) && reasoningOutputTokens <= outputTokens ? { reasoningTokens: reasoningOutputTokens } : {},
    };
}
/** File extension of one image media type. */
function imageExtension(mediaType) {
    switch (mediaType) {
        case 'image/png': return '.png';
        case 'image/jpeg': return '.jpg';
        case 'image/webp': return '.webp';
        case 'image/gif': return '.gif';
        default: return '.img';
    }
}
function objectOf(value, label) {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) {
        throw new CodexEngineError(`Codex app-server returned invalid ${label}`, 'HARNESS_ENGINE_START_FAILED');
    }
    return value;
}
function textOf(value, label) {
    if (typeof value !== 'string' || value.length === 0) {
        throw new CodexEngineError(`Codex app-server returned invalid ${label}`, 'HARNESS_ENGINE_START_FAILED');
    }
    return value;
}
function authFailure(spec, error) {
    const detail = detailOf(error);
    if (!/unauthorized|sign in|login|auth/i.test(detail))
        return undefined;
    return new CodexEngineError(`${spec.displayName} requires sign-in; sign in with its CLI, then send the message again.`, 'HARNESS_ENGINE_AUTH_REQUIRED', { cause: error });
}
/**
 * Open a Codex app-server conversation. A failure releases the process before rejecting.
 * @param spec - engine process settings.
 * @param request - Session, model, directory, environment, recorded thread, and cancellation.
 * @returns the live conversation.
 */
export async function openCodexConversation(spec, request) {
    request.signal.throwIfAborted();
    let child;
    try {
        const env = { ...request.env };
        child = spec.spawn({
            argv: [
                spec.command, ...spec.args, ...providerOverrides(env),
                ...capabilityOverrides(request, spec.nativeMcpServers), ...mcpOverrides(request.mcpServers, env),
            ],
            cwd: request.cwd,
            stdio: { stdin: 'pipe', stdout: 'pipe', stderr: 'inherit' },
            graceMs: spec.disposeGraceMs,
            env,
        });
    }
    catch (error) {
        throw new CodexEngineError(`${spec.displayName} could not start: ${detailOf(error)}`, 'HARNESS_ENGINE_START_FAILED', { cause: error });
    }
    if (child.stdin === undefined || child.stdout === undefined) {
        throw new CodexEngineError(`${spec.displayName} started without protocol streams`, 'HARNESS_ENGINE_START_FAILED');
    }
    const session = new CodexSession(spec, child, child.stdin, child.stdout);
    try {
        const externalSessionId = await session.opened(request);
        return {
            externalSessionId,
            get childCount() { return session.commands.size; },
            get subagents() { return session.subagents.snapshot(); },
            get contextUsed() { return session.contextUsed; },
            get contextWindow() { return session.contextWindow; },
            get plan() { return session.plan; },
            steer: text => session.steer(text),
            compact: () => session.compact(),
            observeSubagentSessions: listener => session.observeSubagentSessions(listener),
            closed: session.closed,
            close: () => session.close(),
            turn: turn => session.turn(turn),
        };
    }
    catch (error) {
        try {
            await session.close();
        }
        catch (closeError) {
            spec.warn(`${spec.displayName} startup cleanup failed`, closeError);
        }
        throw error;
    }
}
/** JSON-RPC session for one Codex app-server process. */
class CodexSession {
    spec;
    child;
    closed;
    plan;
    contextUsed;
    contextWindow;
    /** Only keep command ids. Completion may arrive while another turn is active. */
    commands = new Map();
    subagents = new CodexSubagents();
    transport;
    threadId;
    active;
    outcome;
    disposal;
    constructor(spec, child, stdin, stdout) {
        this.spec = spec;
        this.child = child;
        this.transport = new JsonRpcLineTransport(stdout, stdin);
        this.transport.onRequest((method, params) => this.onRequest(method, params));
        this.transport.onNotification((method, params) => {
            try {
                this.onNotification(method, params);
            }
            catch (error) {
                this.active?.done.resolve({
                    kind: 'failed',
                    code: 'HARNESS_ENGINE_TURN_FAILED',
                    message: `${this.spec.displayName} failed the turn: ${detailOf(error)}`,
                });
            }
        });
        this.transport.start();
        const exited = child.done.then((value) => { this.outcome = value; }, (error) => { this.spec.warn(`${spec.displayName} process failed`, error); });
        this.closed = exited.then(() => {
            // The app-server process is gone: child threads can no longer emit, so settle their sessions first.
            this.subagents.settle();
            this.transport.close();
            const turn = this.active;
            if (turn !== undefined)
                turn.done.resolve(this.closedOutcome(turn.request));
        });
        stdin.on('error', (error) => { this.spec.warn(`${spec.displayName} stdin failed`, error); });
    }
    /**
     * Handshake, then start or resume the thread.
     * @param request - opening request.
     * @returns the Codex thread id.
     */
    async opened(request) {
        const bound = AbortSignal.any([request.signal, AbortSignal.timeout(this.spec.startTimeoutMs)]);
        try {
            await this.transport.request('initialize', {
                clientInfo: { name: 'deepseek-harness', title: 'DeepSeek Harness', version: '0.2.3' },
                capabilities: { experimentalApi: false },
            }, bound);
            this.transport.notify('initialized', {});
            const params = {
                cwd: request.cwd,
                model: request.model,
                // Codex keeps its own base instructions and adds this text before AGENTS.md.
                ...request.instructions === undefined ? {} : { developerInstructions: request.instructions },
                ...THREAD_POLICY,
            };
            const response = request.resume === undefined
                ? await this.transport.request('thread/start', { ...params, ephemeral: false }, bound)
                : await this.transport.request('thread/resume', {
                    threadId: request.resume.externalSessionId,
                    excludeTurns: true,
                    ...params,
                }, bound);
            const thread = objectOf(objectOf(response, 'thread response').thread, 'thread');
            this.threadId = textOf(thread.id, 'thread id');
            return this.threadId;
        }
        catch (error) {
            request.signal.throwIfAborted();
            const auth = authFailure(this.spec, error);
            if (auth !== undefined)
                throw auth;
            if (request.resume !== undefined) {
                throw new CodexEngineError(`${this.spec.displayName} could not resume this session's conversation: ${detailOf(error)}. Start a new session.`, 'HARNESS_ENGINE_SESSION_LOST', { cause: error });
            }
            throw new CodexEngineError(`${this.spec.displayName} did not become ready: ${detailOf(error)}`, 'HARNESS_ENGINE_START_FAILED', { cause: error });
        }
    }
    /**
     * Subscribe to read-only transcript events of child threads. A failing observer never breaks the stream.
     * @param listener - receives each event synchronously in protocol order.
     * @returns an unsubscribe function.
     */
    observeSubagentSessions(listener) {
        return this.subagents.subscribe(listener);
    }
    async steer(text) {
        const turn = this.active;
        if (!turn?.turnId || turn.request.signal.aborted || !text.trim())
            throw new Error('没有可追加指令的回合');
        await this.transport.request('turn/steer', {
            threadId: this.threadId, expectedTurnId: turn.turnId, input: [{ type: 'text', text, text_elements: [] }],
        }, AbortSignal.any([turn.request.signal, AbortSignal.timeout(this.spec.startTimeoutMs)]));
    }
    async compact() {
        if (this.active || !this.threadId || this.disposal)
            throw new Error('当前无法压缩会话');
        await this.transport.request('thread/compact/start', { threadId: this.threadId }, AbortSignal.timeout(this.spec.startTimeoutMs));
    }
    /**
     * Run one turn on the open thread.
     * @param request - input, cancellation, and reporting callbacks.
     * @returns the turn's terminal outcome.
     */
    async turn(request) {
        const threadId = this.threadId;
        if (this.disposal !== undefined || threadId === undefined) {
            return { kind: 'failed', code: 'HARNESS_ENGINE_TURN_FAILED', message: `${this.spec.displayName} is not running.` };
        }
        // An already cancelled step never reaches the engine, so its input stays undelivered for the next turn.
        if (request.signal.aborted)
            return { kind: 'cancelled' };
        const done = Promise.withResolvers();
        const active = { request, done, started: Promise.withResolvers(), turnId: undefined, streamedItems: new Set(), itemPhases: new Map(), rounds: new CodexTurnNarrative(), streamedReasoning: new Set(), toolDetails: new Map(), early: [] };
        let timer;
        const timedOut = Promise.withResolvers();
        const interrupt = () => {
            if (active.turnId === undefined)
                return;
            void this.transport.request('turn/interrupt', { threadId, turnId: active.turnId }).catch((error) => {
                this.spec.warn(`${this.spec.displayName} interrupt failed`, error);
            });
        };
        const onAbort = () => {
            timer = setTimeout(() => timedOut.resolve(), this.spec.cancelGraceMs);
            interrupt();
        };
        const input = [];
        const staged = [];
        try {
            for (const part of request.content ?? [...request.text, ...request.images]) {
                request.signal.throwIfAborted();
                if (typeof part === 'string') {
                    input.push({ type: 'text', text: part, text_elements: [] });
                    continue;
                }
                const image = part;
                const path = image.path ?? await this.stage(image);
                if (path === undefined) {
                    this.spec.warn(`${this.spec.displayName} could not stage ${image.name ?? 'an image'} for the turn`, new Error('no readable path'));
                    input.push({ type: 'text', text: `[image omitted because this engine could not read it: ${image.name ?? `${image.width}x${image.height} ${image.mediaType}`}]` });
                    continue;
                }
                if (image.path === undefined)
                    staged.push(path);
                input.push({ type: 'localImage', path });
            }
            request.signal.throwIfAborted();
            this.active = active;
            request.signal.addEventListener('abort', onAbort, { once: true });
            // Keep the start response until the grace period ends. Interrupt needs the assigned turn id.
            const start = this.transport.request('turn/start', {
                threadId,
                input,
                ...request.reasoningEffort === undefined ? {} : { effort: request.reasoningEffort },
            });
            const response = await Promise.race([start, timedOut.promise]);
            if (response === undefined && request.signal.aborted) {
                await this.close();
                return { kind: 'cancelled' };
            }
            const turn = objectOf(objectOf(response, 'turn/start response').turn, 'turn');
            active.turnId = textOf(turn.id, 'turn id');
            active.started.resolve();
            // The thread accepted the input only now; a rejected start leaves it undelivered for the next turn.
            request.delivered();
            if (request.signal.aborted)
                interrupt();
            for (const { method, params } of active.early)
                this.onNotification(method, params);
            active.early.length = 0;
            const outcome = await Promise.race([done.promise, timedOut.promise]);
            if (outcome !== undefined)
                return outcome;
            await this.close();
            return { kind: 'cancelled' };
        }
        catch (error) {
            if (request.signal.aborted)
                return { kind: 'cancelled' };
            const auth = authFailure(this.spec, error);
            if (auth !== undefined) {
                return { kind: 'failed', code: auth.code, message: auth.message };
            }
            return { kind: 'failed', code: 'HARNESS_ENGINE_TURN_FAILED', message: `${this.spec.displayName} failed the turn: ${detailOf(error)}` };
        }
        finally {
            // A plain statistics record settles the last request without closing the host's step; the turn
            // outcome (completed, failed or cancelled) owns that boundary.
            const finalStep = active.rounds.finish();
            if (finalStep !== undefined)
                active.request.emit(finalStep);
            active.started.resolve();
            if (request.signal.aborted)
                this.clearTurnCommands(active);
            this.active = undefined;
            if (timer !== undefined)
                clearTimeout(timer);
            request.signal.removeEventListener('abort', onAbort);
            for (const path of staged) {
                await rm(path, { force: true }).catch((error) => {
                    this.spec.warn(`${this.spec.displayName} could not remove a staged image`, error);
                });
            }
        }
    }
    /**
     * Write one image the attachment store addresses by bytes to a readable path for the turn.
     * @param image - image whose bytes are written.
     * @returns the path, or undefined when the write failed.
     */
    async stage(image) {
        const path = join(tmpdir(), `dsh-harness-codex-${randomUUID()}${imageExtension(image.mediaType)}`);
        try {
            await writeFile(path, image.data, { mode: 0o600, flag: 'wx' });
            return path;
        }
        catch (error) {
            this.spec.warn(`${this.spec.displayName} could not write a staged image`, error);
            return undefined;
        }
    }
    /**
     * Stop the process. Idempotent.
     * @returns after the process range is released.
     */
    close() {
        return this.disposal ??= (async () => {
            this.transport.close();
            this.child.stdin?.end();
            let quiescent = false;
            try {
                quiescent = await this.child.waitForExit(AbortSignal.timeout(this.spec.disposeEofGraceMs));
            }
            catch (error) {
                this.spec.warn(`${this.spec.displayName} exit observation failed`, error);
            }
            if (!quiescent) {
                this.child.terminate();
                await this.child.waitForExit();
            }
        })();
    }
    closedOutcome(request) {
        if (request.signal.aborted)
            return { kind: 'cancelled' };
        const outcome = this.outcome;
        const how = outcome === undefined
            ? 'ended its protocol stream'
            : outcome.signal === null ? `exited with code ${String(outcome.exitCode)}` : `was terminated by ${outcome.signal}`;
        return { kind: 'failed', code: 'HARNESS_ENGINE_TURN_FAILED', message: `${this.spec.displayName} ${how} during the turn.` };
    }
    async onRequest(method, params) {
        if (method === 'item/commandExecution/requestApproval' || method === 'item/fileChange/requestApproval') {
            const turn = this.active;
            const command = typeof params.command === 'string' ? params.command : method;
            if (turn === undefined || turn.request.signal.aborted || params.threadId !== this.threadId
                || (turn.turnId !== undefined && params.turnId !== turn.turnId))
                return { decision: 'decline' };
            const decision = await turn.request.decide({ toolName: method, title: command });
            return { decision: decision === 'allow' && turn === this.active && !turn.request.signal.aborted ? 'accept' : 'decline' };
        }
        if (method === 'item/permissions/requestApproval')
            return { permissions: {}, scope: 'turn' };
        // Codex 用带标记的表单请求 MCP 审批，不是用户问卷。
        const meta = typeof params._meta === 'object' && params._meta !== null && !Array.isArray(params._meta)
            ? params._meta : undefined;
        if (method === 'mcpServer/elicitation/request' && params.mode === 'form'
            && meta?.codex_approval_kind === 'mcp_tool_call') {
            const turn = this.active;
            const decline = { action: 'decline', content: null, _meta: null };
            if (turn === undefined || params.threadId !== this.threadId || turn.request.signal.aborted)
                return decline;
            if (turn.turnId === undefined)
                await turn.started.promise;
            if (this.active !== turn || !turn.turnId || turn.request.signal.aborted
                || (params.turnId != null && params.turnId !== turn.turnId))
                return decline;
            const server = typeof params.serverName === 'string' && params.serverName ? params.serverName : 'mcp';
            const tool = (typeof meta.tool_name === 'string' && meta.tool_name)
                || (typeof meta.tool_title === 'string' && meta.tool_title) || '';
            const title = typeof params.message === 'string' && params.message
                ? params.message : `MCP tool ${server}${tool ? '/' + tool : ''}`;
            const decision = await turn.request.decide({ toolName: `mcp:${server}${tool ? '/' + tool : ''}`, title });
            return decision === 'allow' && turn === this.active && !turn.request.signal.aborted
                ? { action: 'accept', content: {}, _meta: null } : decline;
        }
        if (method === 'item/tool/requestUserInput' || method === 'mcpServer/elicitation/request') {
            const turn = this.active;
            const form = method === 'mcpServer/elicitation/request';
            const decline = form ? { action: 'decline', content: null, _meta: null } : { answers: {} };
            if (!turn?.request.ask || params.threadId !== this.threadId || turn.request.signal.aborted)
                return decline;
            if (turn.turnId === undefined)
                await turn.started.promise;
            if (this.active !== turn || !turn.turnId || turn.request.signal.aborted
                || (params.turnId !== turn.turnId && !(form && params.turnId == null)))
                return decline;
            try {
                const result = form ? await askForm(turn.request.ask, params) : await askUser(turn.request.ask, params.questions);
                return turn === this.active && !turn.request.signal.aborted ? result ?? decline : decline;
            }
            catch {
                return decline;
            }
        }
        throw new JsonRpcResponseError(-32601, `${this.spec.displayName} does not handle ${method}`);
    }
    clearTurnCommands(turn) {
        for (const [id, owner] of this.commands) {
            if (owner === turn.turnId)
                this.commands.delete(id);
        }
    }
    onNotification(method, params) {
        const turn = this.active;
        if (this.threadId === undefined)
            return;
        if (params.threadId !== this.threadId) {
            // Children are read-only sub-sessions: lifecycle metadata and a bounded activity
            // label belong here, but their text, tools and usage never reach the parent.
            if (childTracked(method)) {
                if (turn && turn.turnId === undefined)
                    turn.early.push({ method, params });
                else if (childItemEvent(method))
                    this.subagents.childEvent(params.threadId, method, params);
                else
                    this.subagents.thread(this.threadId, method, params);
            }
            return;
        }
        if (method === 'item/completed' && typeof params.item === 'object' && params.item !== null
            && Reflect.get(params.item, 'type') === 'commandExecution') {
            const id = Reflect.get(params.item, 'id');
            if (typeof id === 'string' && (params.turnId === undefined || this.commands.get(id) === params.turnId))
                this.commands.delete(id);
        }
        if (turn === undefined) {
            // Children can finish after the parent's turn has settled.
            if (method === 'item/completed')
                this.subagents.item(this.threadId, params.item, true);
            if (method === 'thread/tokenUsage/updated')
                this.readUsage(params.tokenUsage);
            return;
        }
        if (turn.turnId === undefined) {
            // A single transport read may contain notifications and the turn/start reply in any order.
            if (method === 'item/agentMessage/delta' || method === 'item/reasoning/summaryTextDelta'
                || method === 'item/started' || method === 'item/completed'
                || method === 'turn/completed' || method === 'thread/tokenUsage/updated' || method === 'turn/plan/updated') {
                turn.early.push({ method, params });
            }
            return;
        }
        if (params.turnId !== undefined && params.turnId !== turn.turnId)
            return;
        if (method === 'turn/plan/updated' && Array.isArray(params.plan)) {
            this.plan = params.plan.flatMap((step) => {
                if (!step || typeof step !== 'object' || !('step' in step) || typeof step.step !== 'string')
                    return [];
                const status = 'status' in step ? step.status : '';
                return [(status === 'completed' ? '已完成' : status === 'inProgress' ? '进行中' : '待处理') + ' · ' + step.step];
            });
            return;
        }
        if (method === 'item/started' || method === 'item/completed')
            this.subagents.item(this.threadId, params.item);
        if (method === 'thread/tokenUsage/updated') {
            if (params.turnId !== turn.turnId)
                return;
            const usage = this.readUsage(params.tokenUsage);
            if (usage !== undefined) {
                const sample = params.tokenUsage;
                const { inputTokens, outputTokens } = sample.total ?? {};
                const lastInput = usage.inputTokens + (usage.cacheReadTokens ?? 0) + (usage.cacheWriteTokens ?? 0);
                let turnTotals;
                if (count(inputTokens) && count(outputTokens) && inputTokens >= lastInput && outputTokens >= usage.outputTokens) {
                    // 首次上报已包含本轮第一笔消耗。
                    turn.usageBase ??= { input: inputTokens - lastInput, output: outputTokens - usage.outputTokens };
                    const input = inputTokens - turn.usageBase.input;
                    const output = outputTokens - turn.usageBase.output;
                    if (input >= lastInput && output >= usage.outputTokens)
                        turnTotals = { input, output };
                }
                turn.request.emit({ kind: 'usage', usage, ...turnTotals && { turnTotals } });
            }
            return;
        }
        if (method === 'item/started') {
            const item = params.item;
            if (typeof item === 'object' && item !== null) {
                const record = item;
                this.onTool(turn, record, false);
                this.trackRoundItem(turn, record, false);
                // Record only the phase the protocol asserts for this item. Commentary is visible progress
                // narration (`text` with phase `commentary`), never reasoning; partial answers and items with an
                // absent or unknown phase stay visible text without an over-claimed phase.
                const id = Reflect.get(record, 'id');
                if (Reflect.get(record, 'type') === 'agentMessage' && typeof id === 'string' && id !== '') {
                    const phase = codexTextPhase(Reflect.get(record, 'phase'));
                    if (phase === undefined)
                        turn.itemPhases.delete(id);
                    else
                        turn.itemPhases.set(id, phase);
                }
            }
            if (typeof item === 'object' && item !== null && Reflect.get(item, 'type') === 'commandExecution') {
                const id = Reflect.get(item, 'id');
                if (typeof id === 'string' && id !== '')
                    this.commands.set(id, turn.turnId);
            }
            return;
        }
        if (method === 'item/agentMessage/delta') {
            const text = typeof params.delta === 'string' ? params.delta : undefined;
            if (text !== undefined && text.length > 0) {
                const id = typeof params.itemId === 'string' ? params.itemId : '';
                turn.streamedItems.add(id);
                this.emitText(turn, text, turn.itemPhases.get(id));
            }
            return;
        }
        if (method === 'item/reasoning/summaryTextDelta') {
            if (typeof params.delta === 'string' && params.delta.length > 0) {
                turn.streamedReasoning.add(typeof params.itemId === 'string' ? params.itemId : '');
                this.emitReasoning(turn, params.delta);
            }
            return;
        }
        if (method === 'item/completed') {
            const item = objectOf(params.item, 'item');
            this.onItem(turn, item);
            return;
        }
        if (method !== 'turn/completed')
            return;
        const completed = objectOf(params.turn, 'turn');
        if (completed.id !== undefined && completed.id !== turn.turnId)
            return;
        const status = completed.status;
        if (status !== 'completed')
            this.clearTurnCommands(turn);
        if (turn.request.signal.aborted || status === 'interrupted') {
            turn.done.resolve({ kind: 'cancelled' });
            return;
        }
        if (status === 'completed') {
            turn.done.resolve({ kind: 'completed' });
            return;
        }
        const detail = detailOf(completed.error ?? status);
        if (/context window/i.test(detail)) {
            turn.done.resolve({ kind: 'max-tokens' });
            return;
        }
        turn.done.resolve({
            kind: 'failed',
            code: 'HARNESS_ENGINE_TURN_FAILED',
            message: `${this.spec.displayName} failed the turn: ${detail}`,
        });
    }
    readUsage(sample) {
        const usage = lastUsage(sample);
        if (!usage)
            return;
        if (typeof sample === 'object' && sample !== null && 'modelContextWindow' in sample
            && count(sample.modelContextWindow) && sample.modelContextWindow > 0)
            this.contextWindow = sample.modelContextWindow;
        // Occupancy is the prompt side only; output is billed but not yet context.
        this.contextUsed = usage.inputTokens + (usage.cacheReadTokens ?? 0) + (usage.cacheWriteTokens ?? 0);
        return usage;
    }
    onItem(turn, item) {
        if (item.type === 'reasoning') {
            const id = typeof item.id === 'string' ? item.id : '';
            if (turn.streamedReasoning.delete(id) || turn.streamedReasoning.delete(''))
                return;
            // Prefer the user-facing summary; raw reasoning content is a fallback when no summary exists.
            const summary = Array.isArray(item.summary) ? item.summary.filter((part) => typeof part === 'string' && part.length > 0) : [];
            const content = summary.length > 0 ? summary
                : Array.isArray(item.content) ? item.content.filter((part) => typeof part === 'string' && part.length > 0) : [];
            if (content.length > 0)
                this.emitReasoning(turn, content.join('\n\n'));
            return;
        }
        if (item.type === 'agentMessage') {
            const id = typeof item.id === 'string' ? item.id : '';
            const phase = codexTextPhase(item.phase);
            turn.itemPhases.delete(id);
            const streamed = turn.streamedItems.delete(id) || turn.streamedItems.delete('');
            // A settled item whose deltas never streamed is emitted once as visible text with its own
            // protocol phase (commentary included); streamed text is never repeated.
            if (!streamed && typeof item.text === 'string' && item.text.length > 0)
                this.emitText(turn, item.text, phase);
            return;
        }
        this.onTool(turn, item, true);
        this.trackRoundItem(turn, item, true);
    }
    /** Emit any proven model-request boundary before visible text content. */
    emitText(turn, text, phase) {
        for (const step of turn.rounds.output())
            turn.request.emit(step);
        turn.request.emit({ kind: 'text', text, ...phase === undefined ? {} : { phase } });
    }
    /** Emit any proven model-request boundary before reasoning content. */
    emitReasoning(turn, text) {
        for (const step of turn.rounds.output())
            turn.request.emit(step);
        turn.request.emit({ kind: 'reasoning', text });
    }
    /** A collaboration tool call is a model-issued tool round even though it never becomes a tool card. */
    trackRoundItem(turn, item, finished) {
        if (item.type !== 'collabAgentToolCall')
            return;
        const id = typeof item.id === 'string' && item.id !== '' ? `collab:${item.id}` : '';
        if (finished)
            turn.rounds.toolSettle(id);
        else
            turn.rounds.toolStart(id);
    }
    onTool(turn, item, finished) {
        const tracked = trackCodexTool(turn.toolDetails, item, finished);
        if (tracked === undefined)
            return;
        const { callId, description } = tracked;
        if (finished)
            turn.rounds.toolSettle(callId);
        else
            turn.rounds.toolStart(callId);
        turn.request.emit({
            kind: 'tool', callId, title: description.title, toolKind: description.toolKind, status: description.status, detail: description.detail,
        });
    }
}
//# sourceMappingURL=conversation.js.map