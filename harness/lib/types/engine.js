/**
 * The model route of one registered engine: an LLM adapter whose every conversation step runs one turn of the
 * Session's external engine conversation, plus the per-Session conversation pool behind it.
 * @module
 */
import { createHash } from 'node:crypto';
import { brandString } from '@deepseek-ai/dsh-brand';
import { appendHostRecord, resolveCredentialValue } from "./host.js";
import { beginExternalTool, currentStep, summarizeToolDetail, waitForSnapshot } from "./native-tools.js";
import { applyStepRecord, applyTurnUsage, emptyTurnStats, harnessStepRecord, HARNESS_STEP_RECORD, HARNESS_TURN_RECORD, } from "./stats.js";
import { renderPrompt } from '@deepseek-ai/dsh-system-prompt';
import { LlmAdapter, LlmError, resolveRetryPolicy } from '@deepseek-ai/dsh-llm';
import { HarnessEngineError, stepFailure } from "./error.js";
import { renderCapabilitySkills } from "./capability-policy.js";
import { formatContextWindow } from "./context-window.js";
function pickSubagent(agent) {
    const { id, status, name, role, model, startedAt, finishedAt, durationMs, tokens, parentId, lastActivity, background } = agent;
    return {
        id, status,
        ...name === undefined ? {} : { name },
        ...role === undefined ? {} : { role },
        ...model === undefined ? {} : { model },
        ...startedAt === undefined ? {} : { startedAt },
        ...finishedAt === undefined ? {} : { finishedAt },
        ...durationMs === undefined ? {} : { durationMs },
        ...tokens === undefined ? {} : { tokens },
        ...parentId === undefined ? {} : { parentId },
        ...lastActivity === undefined ? {} : { lastActivity },
        ...background === undefined ? {} : { background },
    };
}
function outputPreview(detail) {
    if (!detail)
        return undefined;
    let text = detail.output;
    if (text === undefined && detail.rawOutput !== undefined) {
        try {
            text = JSON.stringify(detail.rawOutput);
        }
        catch {
            text = undefined;
        }
    }
    if (text === undefined || text === '')
        return detail.error;
    if (text.length <= 4000)
        return text;
    return text.slice(0, 2000) + '\n…[中间已省略 ' + (text.length - 4000) + ' 字符]…\n' + text.slice(-2000);
}
function liveDiffs(detail) {
    if (!detail?.diffs?.length)
        return undefined;
    const clip = (text) => text.length > 3000 ? text.slice(0, 3000) + '\n…[已截断 ' + (text.length - 3000) + ' 字符]' : text;
    return detail.diffs.slice(0, 8).map(diff => ({
        path: String(diff.path ?? '').slice(0, 500),
        oldText: typeof diff.oldText === 'string' ? clip(diff.oldText) : null,
        newText: clip(String(diff.newText ?? '')),
    }));
}
/** A repeated engine request would resend input the engine may already have acted on, so engine routes never retry. */
const NO_RETRY = resolveRetryPolicy({ mode: 'normal', maxRetries: 0 }, 'harness engine route retryPolicy');
/** Read-only Cordis service published by session-control for Host consumers. */
const ANSWER_MODE_SERVICE = 'answerMode';
/** Resolve the Session's effective answer mode without writing anything. */
function answerModePolicy(ctx, agent) {
    let service;
    try {
        service = ctx.get(ANSWER_MODE_SERVICE);
    }
    catch {
        return { restricted: true, mode: null };
    }
    if (service === undefined || service === null)
        return { restricted: false, mode: 'agent' };
    const read = typeof service === 'object' || typeof service === 'function'
        ? Reflect.get(service, 'effectiveMode')
        : undefined;
    if (typeof read !== 'function')
        return { restricted: true, mode: null };
    let mode;
    try {
        mode = read.call(service, agent);
    }
    catch {
        return { restricted: true, mode: null };
    }
    if (mode === 'chat' || mode === 'plan')
        return { restricted: true, mode };
    if (mode === 'agent' || mode === 'debug')
        return { restricted: false, mode };
    return { restricted: true, mode: null };
}
function restrictedMessage(displayName, mode) {
    return mode === null
        ? `当前回答模式状态不可用，外部引擎 ${displayName} 已暂停；请重新选择回答模式后再继续。`
        : `当前回答模式为 ${mode}，外部引擎 ${displayName} 在只读限制下不可用；请切换到 Agent 或 Debug 后再继续。`;
}
/**
 * Trailing note of the rendered Session prompt: an engine runs its own toolset, so the note names
 * either the mounted plugin tools or the ones this engine cannot reach.
 * @param displayName - engine name shown in the Session header.
 * @param mcpMounted - whether the Host mounted its plugin tools as an MCP server for this conversation.
 * @returns the adapter note.
 */
function engineNotice(displayName, mcpMounted) {
    const tools = mcpMounted
        ? 'DeepSeek Harness tools are mounted as the MCP server `dsh`. Use tools/list for the current session. Availability depends on its plugins, preset and permissions.'
        : 'DeepSeek Harness plugin tools are not mounted in this engine.';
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
 * Assemble engine events into native assistant blocks: consecutive text or reasoning fragments share one block.
 * Tool calls are recorded separately as observation events, never as model tool-call chunks.
 */
class TurnWriter {
    push;
    index = -1;
    open;
    blocks = 0;
    usage;
    toolOutput = false;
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
            case 'tool':
                this.toolOutput = true;
                return;
            case 'step':
                return;
            case 'usage':
                if (event.usage !== undefined)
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
                this.push(this.blocks === 0 && !this.toolOutput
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
function safeTitle(value) {
    return value.replace(/(bearer\s+|(?:api[_-]?key|token|secret|password)[\s"']*[:=][\s"']*)[^\s&"',}]+/giu, '$1***')
        .replace(/\bsk-[a-z0-9_-]{12,}/giu, '***').slice(0, 256);
}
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
    auxiliaryFallback;
    policy;
    /** The adapter registered on `ctx.llm` for every route of the engine. */
    adapter;
    entries = new Map();
    pending = new Map();
    active = new Map();
    turnInfo = new Map();
    closing = false;
    untrackedCalls = 0;
    /**
     * @param ctx - harness service context providing Agents, LLM, credentials, and the optional policy services.
     * @param engine - validated engine registration.
     * @param records - binding and conversation records owned by the harness service.
     * @param bridge - loopback MCP endpoint handed to each conversation, when the Host offers one.
     * @param auxiliaryFallback - resolves the host's native route for auxiliary requests without an explicit route.
     * @param policy - Skills Console capability policy; absent keeps legacy skill and MCP behavior.
     */
    constructor(ctx, engine, records, bridge = undefined, auxiliaryFallback = undefined, policy = undefined) {
        this.ctx = ctx;
        this.engine = engine;
        this.records = records;
        this.bridge = bridge;
        this.auxiliaryFallback = auxiliaryFallback;
        this.policy = policy;
        this.adapter = new EngineRouteAdapter(this);
    }
    answerMode(agent) {
        return answerModePolicy(this.ctx, agent);
    }
    /** Observe only the live engine for this Session. This never opens or wakes a conversation. */
    processStatus(sessionId) {
        const entry = this.entries.get(brandString(sessionId));
        if (entry === undefined)
            return null;
        const { childCount, subagents, contextWindow: reportedWindow, contextUsed, mode, modes, plan } = entry.conversation;
        const binding = this.records.bindingOf(entry.agent.session);
        const contextWindow = reportedWindow ?? this.engine.routes[binding?.provider ?? '']?.models.find(model => model.id === binding?.model)?.contextWindow;
        const capabilities = ['steer', 'compact', 'setMode'].filter(key => typeof entry.conversation[key] === 'function');
        const busy = this.active.has(entry.agent);
        const info = this.turnInfo.get(entry.agent.id);
        return {
            engine: this.engine.displayName,
            engineName: this.engine.displayName,
            ...binding?.provider === undefined ? {} : { provider: binding.provider },
            ...binding?.model === undefined ? {} : { model: binding.model },
            ...binding?.reasoningEffort === undefined ? {} : { reasoningEffort: binding.reasoningEffort },
            busy,
            children: childCount ?? 0,
            ...info === undefined ? {} : {
                startedAt: info.startedAt,
                lastActiveAt: info.lastActiveAt,
                ...info.tokens === undefined ? {} : { turnTokens: info.tokens },
                ...!busy && info.durationMs !== undefined ? { turnDurationMs: info.durationMs } : {},
            },
            ...capabilities.length ? { capabilities } : {},
            ...entry.tools.size ? { tools: [...entry.tools.values()] } : {},
            ...plan?.length ? { plan } : {},
            ...mode ? { mode } : {},
            ...modes?.length ? { modes } : {},
            ...subagents === undefined ? {} : { subagents: subagents.map(pickSubagent) },
            ...contextUsed === undefined ? {} : { contextUsed },
            ...contextWindow === undefined ? {} : { contextWindow },
        };
    }
    async control(agent, action, value) {
        const entry = this.entries.get(agent.id);
        if (action === 'stop') {
            if (this.active.has(agent))
                agent.cancel({ kind: 'user' });
            await this.release(agent);
            return;
        }
        if (!entry || entry.agent !== agent)
            throw new Error('no-process');
        const policy = this.answerMode(agent);
        if (policy.restricted) {
            throw new HarnessEngineError(restrictedMessage(this.engine.displayName, policy.mode), 'HARNESS_ANSWER_MODE_RESTRICTED');
        }
        const api = entry.conversation;
        if (action === 'steer' && api.steer && this.active.has(agent) && value.trim())
            return api.steer(value);
        if (action === 'compact' && api.compact && !this.active.has(agent)) {
            await api.compact();
            const route = this.records.bindingOf(agent.session);
            if (route)
                this.reflectContext(agent.session, route, api.contextWindow);
            return;
        }
        if (action === 'mode' && api.setMode && !this.active.has(agent) && api.modes?.includes(value))
            return api.setMode(value);
        throw new Error('unsupported');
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
        const name = this.engine.displayName;
        const agent = options.sessionId === undefined ? undefined : this.ctx.agents.get(options.sessionId);
        // DSH marks auxiliary purposes; older plugins use a synthetic session id or none for their one-shot calls.
        if (options.purpose !== undefined || agent === undefined) {
            yield* this.auxiliary(options);
            return;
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
        const policy = this.answerMode(agent);
        if (policy.restricted) {
            // 丢弃旧进程，避免受限模式沿用旧权限。
            const entry = this.entries.get(agent.id);
            if (entry !== undefined && entry.agent === agent) {
                try {
                    await this.drop(entry);
                }
                catch (error) {
                    this.ctx.logger.warn(`harness ${this.engine.id}: restricted-mode release failed: %o`, error);
                }
            }
            throw stepFailure('HARNESS_ANSWER_MODE_RESTRICTED', restrictedMessage(name, policy.mode));
        }
        const binding = this.records.bindingOf(agent.session);
        const clearedEffort = binding !== null && binding.reasoningEffort !== undefined && options.reasoningEffort === undefined
            && !(this.engine.routes[options.provider]?.models.find(model => model.id === options.model)?.efforts ?? []).includes(binding.reasoningEffort);
        if (binding !== null && (binding.engine !== this.engine.id || binding.provider !== options.provider
            || binding.model !== options.model || (binding.reasoningEffort !== undefined && binding.reasoningEffort !== options.reasoningEffort && !clearedEffort))) {
            throw stepFailure('HARNESS_MODEL_LOCKED', `This session is bound to ${binding.provider}/${binding.model}; start a new session to use ${name}.`);
        }
        // One snapshot per turn so input filtering, instructions, and the open request agree.
        const capabilities = this.policy?.forEngine(this.engine.id);
        const recorded = this.records.conversationOf(agent.session, this.engine.id);
        const previous = recorded?.inherited || (recorded && recorded.cwd !== this.directoryOf(agent)) ? undefined : recorded;
        const fresh = await this.newInput(agent.session, options.messages, previous?.deliveredThrough ?? null, options, signal, capabilities);
        if (fresh === undefined) {
            throw stepFailure('HARNESS_ENGINE_NO_INPUT', `${name} already received every message of this session; send a new message to continue.`);
        }
        signal.throwIfAborted();
        const started = Date.now();
        this.turnInfo.set(agent.id, { startedAt: started, lastActiveAt: started, tokens: 0 });
        let firstMs;
        let totals;
        let costUsd;
        let status = 'failed';
        const native = new Set();
        const toolRecords = new Map();
        let opened;
        const host = currentStep(agent.session) ?? { turn: 0, step: ++this.untrackedCalls };
        const turnNumber = host.turn;
        let stepNumber = 0;
        let stepStats = emptyTurnStats();
        let finalTurnUsage;
        try {
            await waitForSnapshot(this.ctx, agent, signal);
            signal.throwIfAborted();
            let input = fresh;
            let entry;
            try {
                entry = await this.conversationFor(agent, options, previous, signal, capabilities);
            }
            catch (error) {
                // 只在首条消息送出前恢复。
                if (!previous || !(error instanceof Error) || Reflect.get(error, 'code') !== 'HARNESS_ENGINE_SESSION_LOST')
                    throw error;
                signal.throwIfAborted();
                const restored = await this.newInput(agent.session, options.messages, null, options, signal, capabilities);
                if (!restored)
                    throw error;
                input = restored;
                entry = await this.conversationFor(agent, options, undefined, signal, capabilities);
            }
            opened = entry;
            entry.tools.clear();
            signal.throwIfAborted();
            const conversation = entry.conversation;
            this.reflectContext(agent.session, options, conversation.contextWindow);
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
                emit: (event) => {
                    const info = this.turnInfo.get(agent.id);
                    if (info)
                        info.lastActiveAt = Date.now();
                    if (event.kind === 'step') {
                        const record = harnessStepRecord(turnNumber, host.step, stepNumber + 1, event);
                        if (record !== undefined) {
                            stepNumber += 1;
                            stepStats = applyStepRecord(stepStats, record);
                            try {
                                appendHostRecord(agent.session, HARNESS_STEP_RECORD, record);
                            }
                            catch (error) {
                                this.ctx.logger.warn('harness: 记录步骤统计失败 %o', error);
                            }
                        }
                        return;
                    }
                    if ((event.kind === 'text' || event.kind === 'reasoning') && event.text)
                        firstMs ??= Date.now() - started;
                    if (event.kind === 'usage') {
                        const usage = event.usage;
                        const turnTotals = event.turnTotals ?? (usage === undefined ? undefined : {
                            input: usage.inputTokens + (usage.cacheReadTokens ?? 0) + (usage.cacheWriteTokens ?? 0),
                            output: usage.outputTokens,
                        });
                        if (turnTotals !== undefined) {
                            totals = turnTotals;
                            if (info)
                                info.tokens = turnTotals.input + turnTotals.output;
                        }
                        costUsd = event.costUsd;
                        if (event.turnUsage !== undefined)
                            finalTurnUsage = event.turnUsage;
                    }
                    if (event.kind === 'tool') {
                        const id = event.callId;
                        const previous = entry.tools.get(id);
                        const terminal = event.status === 'completed' || event.status === 'failed';
                        // A settled call never reopens: late non-terminal updates must not downgrade status or resume its timer.
                        if ((previous?.status === 'completed' || previous?.status === 'failed') && !terminal)
                            return;
                        const title = safeTitle(event.title || previous?.title || event.toolKind || '工具');
                        if (/^(?:mcp__)?dsh(?:_[a-f0-9]{12})?(?:__|\.)/iu.test(title))
                            native.add(id);
                        const detail = event.detail;
                        const now = Date.now();
                        const hasSummaryBasis = detail !== undefined && (detail.description !== undefined || detail.input !== undefined
                            || (detail.diffs?.length ?? 0) > 0 || (detail.locations?.length ?? 0) > 0 || detail.name !== undefined);
                        const summary = hasSummaryBasis ? summarizeToolDetail(detail, title) : previous?.summary ?? title;
                        const kind = event.toolKind ?? previous?.kind;
                        const name = detail?.name ?? previous?.name;
                        const error = detail?.error === undefined ? previous?.error
                            : detail.error.length > 300 ? detail.error.slice(0, 300) + '…' : detail.error;
                        const preview = outputPreview(detail) ?? previous?.outputPreview;
                        const diffs = liveDiffs(detail) ?? previous?.diffs;
                        entry.tools.set(id, {
                            id, title, status: event.status, summary,
                            startedAt: previous?.startedAt ?? now,
                            ...kind === undefined ? {} : { kind },
                            ...name === undefined ? {} : { name },
                            ...terminal ? { finishedAt: previous?.finishedAt ?? now } : previous?.finishedAt === undefined ? {} : { finishedAt: previous.finishedAt },
                            ...detail?.exitCode === undefined ? previous?.exitCode === undefined ? {} : { exitCode: previous.exitCode } : { exitCode: detail.exitCode },
                            ...error === undefined ? {} : { error },
                            ...preview === undefined ? {} : { outputPreview: preview },
                            ...diffs === undefined ? {} : { diffs },
                        });
                        if (entry.tools.size > 64)
                            entry.tools.delete(entry.tools.keys().next().value);
                        if (!native.has(id)) {
                            let record = toolRecords.get(id);
                            if (record === undefined) {
                                record = beginExternalTool(agent.session, this.engine.id, {
                                    callId: id, title, status: event.status,
                                    engineName: this.engine.displayName,
                                    ...event.toolKind === undefined ? {} : { toolKind: event.toolKind },
                                    ...detail === undefined ? {} : { detail },
                                });
                                if (record !== undefined)
                                    toolRecords.set(id, record);
                            }
                            if (terminal)
                                record?.finish(event.status, detail);
                            else if (detail !== undefined)
                                record?.update(detail);
                        }
                    }
                    writer.write(event);
                },
                ask: questions => this.ask(agent, questions, signal),
                decide: request => this.decide(agent, request, signal),
            });
            status = outcome.kind;
            this.reflectContext(agent.session, options, conversation.contextWindow);
            writer.finish(outcome, name);
        }
        finally {
            const finalStats = stepNumber === 0
                ? applyTurnUsage({ ...emptyTurnStats(), steps: finalTurnUsage === undefined ? 0 : 1, usageComplete: finalTurnUsage !== undefined }, finalTurnUsage)
                : applyTurnUsage(stepStats, finalTurnUsage);
            const row = {
                engine: this.engine.id, model: options.model, provider: options.provider, sessionId: agent.id,
                started, durationMs: Date.now() - started, status: signal.aborted ? 'cancelled' : status,
                ...firstMs === undefined ? {} : { firstMs },
                ...totals,
                ...costUsd !== undefined && Number.isFinite(costUsd) && costUsd >= 0 ? { costUsd } : {},
            };
            this.records.report?.(row);
            if (opened) {
                // Close interrupted cards so no tool stays running after its turn settles.
                for (const record of toolRecords.values())
                    record.finish(status === 'completed' ? 'completed' : 'failed');
                for (const [id, tool] of opened.tools) {
                    if (tool.status === 'pending' || tool.status === 'in_progress') {
                        opened.tools.set(id, { ...tool, status: status === 'completed' ? 'completed' : 'failed', finishedAt: Date.now() });
                    }
                }
                const info = this.turnInfo.get(agent.id);
                if (info) {
                    info.lastActiveAt = Date.now();
                    info.durationMs = row.durationMs;
                }
                try {
                    // Persisted turn records keep the compact historical shape; rich previews stay live-only.
                    const tools = [...opened.tools.values()].filter(tool => !native.has(tool.id)).map(({ id, title, status }) => ({ id, title, status }));
                    appendHostRecord(agent.session, HARNESS_TURN_RECORD, { ...row, turn: turnNumber, hostStep: host.step, stats: finalStats, tools });
                }
                catch (error) {
                    this.ctx.logger.warn('harness: 记录统计失败 %o', error);
                }
            }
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
     * @param capabilities - resolved Skills Console capabilities; when present the unified skills section is appended.
     * @returns the rendered prompt with the adapter note, or undefined when the host assembles none.
     */
    async instructionsOf(agent, mcpMounted, capabilities) {
        const systemPrompt = this.ctx.get('systemPrompt');
        if (systemPrompt === undefined)
            return undefined;
        try {
            const text = renderPrompt(await systemPrompt.assemble({ agent, session: agent.session })).trim();
            if (text.length === 0)
                return undefined;
            const notice = `${text}\n\n${engineNotice(this.engine.displayName, mcpMounted)}`;
            return capabilities === undefined ? notice : `${notice}\n\n${renderCapabilitySkills(this.engine.displayName, capabilities)}`;
        }
        catch (error) {
            // A malformed section must not take the engine conversation down with it.
            this.ctx.logger.warn(`harness ${this.engine.id}: system prompt assembly failed: %o`, error);
            return undefined;
        }
    }
    async conversationFor(agent, options, previous, signal, capabilities) {
        if (this.closing)
            throw stepFailure('HARNESS_ENGINE_UNAVAILABLE', `${this.engine.displayName} is unloading.`);
        const cwd = this.directoryOf(agent);
        const existing = this.entries.get(agent.id);
        if (existing !== undefined && existing.agent === agent && existing.cwd === cwd) {
            if (existing.idle !== undefined)
                clearTimeout(existing.idle);
            existing.idle = undefined;
            return existing;
        }
        if (existing !== undefined)
            await this.drop(existing);
        const route = this.route(options.provider);
        const env = await this.environment(route);
        const endpoint = await this.bridge?.endpointFor(agent);
        let conversation;
        try {
            const instructions = await this.instructionsOf(agent, endpoint !== undefined, capabilities);
            signal.throwIfAborted();
            conversation = await this.engine.open({
                agent,
                provider: options.provider,
                model: options.model,
                ...options.reasoningEffort === undefined ? {} : { reasoningEffort: options.reasoningEffort },
                cwd,
                env,
                ...instructions === undefined ? {} : { instructions },
                ...endpoint === undefined ? {} : { mcpServers: [{ name: 'dsh', url: endpoint.url, headers: endpoint.headers }] },
                ...capabilities === undefined ? {} : { capabilities },
                ...previous === undefined ? {} : { resume: { externalSessionId: previous.externalSessionId } },
                signal,
            });
        }
        catch (error) {
            await endpoint?.close();
            throw error;
        }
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
        const entry = { agent, conversation, cwd, idle: undefined, tools: new Map() };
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
        if (current?.externalSessionId === externalSessionId && !current.inherited && current.cwd === cwd)
            return;
        this.records.recordConversation(agent.session, {
            engine: this.engine.id,
            externalSessionId,
            cwd,
        });
    }
    reflectContext(session, route, contextWindow) {
        if (contextWindow === undefined || !Number.isSafeInteger(contextWindow) || contextWindow < 1)
            return;
        const current = session.requestContext();
        if (current?.provider !== route.provider || current.model !== route.model || current.contextWindow === contextWindow)
            return;
        session.append('request/context', { ...current, contextWindow });
    }
    directoryOf(agent) {
        const working = this.ctx.get('workingDirectory');
        if (working?.host?.(agent.session))
            throw stepFailure('HARNESS_ENGINE_UNAVAILABLE', '本地引擎无法直接使用远程工作目录。');
        const directory = working?.get(agent.session) ?? agent.session.header.cwd;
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
        return { ...env, ...await this.records.providerEnv?.() };
    }
    async newInput(session, messages, deliveredThrough, options, signal, capabilities) {
        let start = deliveredThrough === null ? -1 : messages.findIndex(message => message.id === deliveredThrough);
        if (start === -1)
            start = messages.findLastIndex(message => message.role === 'assistant');
        if (deliveredThrough === null && session.inheritedEventCount > 0) {
            // 父会话未完成的输入也只能作为背景。
            const local = await session.readEvents(session.inheritedEventCount);
            const ids = new Set(local.flatMap(event => event.type === 'user/message' ? [event.data.id] : []));
            const first = messages.findIndex((message, index) => index > start && message.role === 'user'
                && message.id !== undefined && ids.has(message.id));
            if (first > 0)
                start = first - 1;
        }
        const content = [];
        let through;
        let continuation;
        // With a policy in force the engine gets skills through the unified section only: the Host's
        // skill catalog entries are dropped, and a skill invocation passes only for an enabled name.
        const enabledSkills = capabilities === undefined ? undefined : new Set(capabilities.skills.map(skill => skill.name));
        for (const message of messages.slice(start + 1)) {
            if (message.role !== 'user' || message.source === undefined)
                continue;
            const source = message.source;
            if (source === null)
                continue;
            const kind = typeof source.kind === 'string' ? source.kind : undefined;
            // 转交任务、技能目录、项目指令和召回内容都由宿主发出。
            if (kind === 'model-selection')
                continue;
            if (enabledSkills !== undefined) {
                if (kind === 'skill-catalog')
                    continue;
                if (kind === 'skill-invocation' && (typeof source.name !== 'string' || !enabledSkills.has(source.name)))
                    continue;
            }
            if (kind === 'user' && message.content.length === 0) {
                continuation = message.id;
                continue;
            }
            const before = content.length;
            await this.collect(message.content, options, signal, content);
            if (content.length === before)
                continue;
            through = message.id;
            continuation = undefined;
        }
        if (continuation !== undefined) {
            if (content.length === 0)
                content.push('请从上一次中断的位置继续。已完成的操作无需重复。');
            through = continuation;
        }
        if (deliveredThrough === null && start >= 0 && through !== undefined) {
            const history = messages.slice(0, start + 1).flatMap(message => {
                if (message.role !== 'assistant' && message.role !== 'user')
                    return [];
                if (message.role === 'user' && (!message.source || ('form' in message.source && message.source.form !== 'relay'
                    && String(message.source.kind) !== 'subagent-settled')))
                    return [];
                const text = message.content.flatMap(block => block.type === 'text' && block.text ? [block.text] : []).join('\n');
                return text ? [JSON.stringify({ role: message.role, text })] : [];
            }).join('\n');
            if (history)
                content.unshift('以下是历史对话，仅作背景。请只执行后面的新请求。\n' + history.slice(-48000) + '\n历史结束。');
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
    async ask(agent, questions, signal) {
        const service = this.ctx.get('userQuestions');
        if (!service || signal.aborted || !questions.length)
            return {};
        const { answers } = await service.ask({ agent, signal, questions: questions.map(({ id, question, options }) => ({
                id, question, ...options?.length ? { options: options.map(label => ({ label })) } : {},
            })) });
        return Object.fromEntries(answers.map(a => [a.id, a.custom ? [...a.selected, a.custom] : a.selected]));
    }
    async decide(agent, request, signal) {
        if (this.answerMode(agent).restricted)
            return 'deny';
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
    async *auxiliary(options) {
        const route = this.engine.auxiliaryRoute ?? await this.auxiliaryFallback?.();
        if (route === undefined) {
            throw stepFailure('HARNESS_AUXILIARY_UNAVAILABLE', `${this.engine.displayName} has no native route for ${options.purpose === undefined ? 'one-shot' : `"${String(options.purpose)}"`} requests; configure its auxiliaryRoute or a native default model.`);
        }
        // The external engine's reasoning effort does not name an effort of the host model answering here.
        const request = { ...options, provider: route.provider, model: route.model };
        delete request.reasoningEffort;
        yield* this.ctx.llm.stream(request);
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