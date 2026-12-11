/**
 * One Session's Codex conversation: a long-lived `codex app-server --stdio` process.
 * Each model step is one `turn/start` on a thread created with `thread/start` or reopened with `thread/resume`.
 * @module
 */
import { randomUUID } from 'node:crypto';
import { HarnessError } from '@deepseek-ai/dsh-error';
import { JsonRpcLineTransport, JsonRpcResponseError } from '@deepseek-ai/dsh-sdk-protocol';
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
function detailOf(error) {
    const message = error instanceof Error ? error.message : String(error);
    return message.length <= 500 ? message : `${message.slice(0, 499)}…`;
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
        child = spec.spawn({
            argv: [spec.command, ...spec.args],
            cwd: request.cwd,
            stdio: { stdin: 'pipe', stdout: 'pipe', stderr: 'inherit' },
            graceMs: spec.disposeGraceMs,
            env: request.env,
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
        this.closed = exited.then(() => undefined);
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
     * Run one turn on the open thread.
     * @param request - input, cancellation, and reporting callbacks.
     * @returns the turn's terminal outcome.
     */
    async turn(request) {
        const threadId = this.threadId;
        if (this.disposal !== undefined || threadId === undefined) {
            return { kind: 'failed', code: 'HARNESS_ENGINE_TURN_FAILED', message: `${this.spec.displayName} is not running.` };
        }
        const done = Promise.withResolvers();
        const active = { request, done, turnId: undefined, sawText: false };
        this.active = active;
        const onAbort = () => {
            const turnId = active.turnId;
            if (turnId === undefined)
                return;
            void this.transport.request('turn/interrupt', { threadId, turnId }).catch((error) => {
                this.spec.warn(`${this.spec.displayName} interrupt failed`, error);
            });
        };
        request.signal.addEventListener('abort', onAbort, { once: true });
        if (request.signal.aborted)
            onAbort();
        try {
            request.delivered();
            const response = await this.transport.request('turn/start', {
                threadId,
                input: request.text.map(text => ({ type: 'text', text, text_elements: [] })),
                ...request.reasoningEffort === undefined ? {} : { effort: request.reasoningEffort },
            }, request.signal);
            const turn = objectOf(objectOf(response, 'turn/start response').turn, 'turn');
            active.turnId = textOf(turn.id, 'turn id');
            let timer;
            const cancelTimer = new Promise((resolve) => {
                if (request.signal.aborted) {
                    timer = setTimeout(() => { resolve({ kind: 'cancelled' }); }, this.spec.cancelGraceMs);
                    return;
                }
                request.signal.addEventListener('abort', () => {
                    timer = setTimeout(() => { resolve({ kind: 'cancelled' }); }, this.spec.cancelGraceMs);
                }, { once: true });
            });
            return await Promise.race([
                done.promise,
                this.closed.then(() => this.closedOutcome(request)),
                cancelTimer,
            ]).finally(() => { if (timer !== undefined)
                clearTimeout(timer); });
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
            this.active = undefined;
            request.signal.removeEventListener('abort', onAbort);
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
            const decision = turn === undefined
                ? 'deny'
                : await turn.request.decide({ toolName: method, title: command });
            return { decision: decision === 'allow' ? 'accept' : 'decline' };
        }
        if (method === 'item/permissions/requestApproval')
            return { permissions: {}, scope: 'turn' };
        if (method === 'item/tool/requestUserInput')
            return { answers: {} };
        if (method === 'mcpServer/elicitation/request')
            return { action: 'decline', content: null, _meta: null };
        throw new JsonRpcResponseError(-32601, `${this.spec.displayName} does not handle ${method}`);
    }
    onNotification(method, params) {
        const turn = this.active;
        if (turn === undefined || params.threadId !== this.threadId)
            return;
        if (turn.turnId !== undefined && params.turnId !== undefined && params.turnId !== turn.turnId)
            return;
        if (method === 'item/agentMessage/delta') {
            const text = typeof params.delta === 'string' ? params.delta : undefined;
            if (text !== undefined && text.length > 0) {
                turn.sawText = true;
                turn.request.emit({ kind: 'text', text });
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
        const status = completed.status;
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
    onItem(turn, item) {
        if (item.type === 'agentMessage') {
            if (item.phase === 'commentary' || turn.sawText)
                return;
            if (typeof item.text === 'string' && item.text.length > 0) {
                turn.request.emit({ kind: 'text', text: item.text });
            }
            return;
        }
        if (item.type !== 'commandExecution' && item.type !== 'fileChange')
            return;
        const callId = typeof item.id === 'string' ? item.id : randomUUID();
        const title = typeof item.command === 'string'
            ? item.command
            : item.type === 'fileChange' ? 'file change' : 'command';
        const status = item.status === 'failed' || item.status === 'declined' ? 'failed' : 'completed';
        turn.request.emit({ kind: 'tool', callId, title, toolKind: item.type === 'fileChange' ? 'edit' : 'execute', status });
    }
}
//# sourceMappingURL=conversation.js.map