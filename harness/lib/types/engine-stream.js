/**
 * Host-driven multi-step stream for one external engine turn.
 *
 * Every engine-internal model round is surfaced as its own native adapter stream, so the host agent loop
 * writes the step boundaries and settles each round's assistant message exactly once. Between rounds the
 * stream queues a public next-step runtime-context continuation through `Agent.inject`; the host loop then
 * opens the next native step and asks this same route for its next round. Tool observations stay native
 * synthetic calls recorded in the round's currently open step.
 * @module
 */
import { createAssistantMessage, createUserMessage } from '@deepseek-ai/dsh-llm';
import { beginExternalTool, currentStep } from "./native-tools.js";
/** Chunks produced by engine callbacks, drained by the adapter stream in order. */
export class ChunkQueue {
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
/** Ordered assistant blocks of one engine round; block indices restart at zero for every native step. */
class RoundWriter {
    push;
    index = -1;
    open;
    blocks = [];
    constructor(push) {
        this.push = push;
    }
    /** Append one non-empty fragment, opening a block when the previous block has another type. */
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
    /** Close the open block, if any. Idempotent. */
    close() {
        this.closeBlock();
    }
    /** Settled blocks, available after {@link close}. */
    content() {
        return this.blocks;
    }
    /** All text received so far, including the still-open block. Used to recover an aborted tail. */
    snapshot() {
        const open = this.open;
        return open === undefined ? this.blocks : [...this.blocks, { type: open.type, text: open.text }];
    }
    closeBlock() {
        const open = this.open;
        if (open === undefined)
            return;
        this.open = undefined;
        this.blocks.push(open);
        this.push({ type: 'block-end', index: this.index, block: { type: open.type, text: open.text } });
    }
}
/** Keep only visible text/reasoning blocks, matching the host's interruptedBlocks() filtering. */
function visibleBlocks(blocks) {
    const visible = [];
    for (const raw of blocks) {
        if (typeof raw !== 'object' || raw === null)
            continue;
        const block = raw;
        if ((block.type === 'text' || block.type === 'reasoning') && typeof block.text === 'string' && block.text.trim() !== '') {
            visible.push({ type: block.type, text: block.text });
        }
    }
    return visible;
}
/**
 * Return the portion of the complete engine content that the host did not persist in its interrupted
 * prefix, or undefined when the observed prefix is not a faithful prefix of this round.
 */
function abortedSuffix(full, persisted) {
    if (persisted.length > full.length)
        return undefined;
    for (let index = 0; index < persisted.length - 1; index += 1) {
        if (full[index]?.type !== persisted[index]?.type || full[index]?.text !== persisted[index]?.text)
            return undefined;
    }
    if (persisted.length === 0)
        return [...full];
    const last = persisted[persisted.length - 1];
    const base = full[persisted.length - 1];
    if (last === undefined || base === undefined || base.type !== last.type || !base.text.startsWith(last.text))
        return undefined;
    const remaining = base.text.slice(last.text.length);
    return [
        ...remaining.length > 0 ? [{ type: base.type, text: remaining }] : [],
        ...full.slice(persisted.length),
    ];
}
/** One native step's engine round: its chunks, buffered observations, and delivery state. */
class Round {
    queue = new ChunkQueue();
    writer = new RoundWriter(chunk => this.queue.push(chunk));
    pendingTools = [];
    toolRecords = new Map();
    seenToolIds = new Set();
    activeTools = new Set();
    attached = false;
    sealed = false;
    delivered = false;
    hasBlocks = false;
    hasTool = false;
    /** A weak (plain step record) or strong (closed:true) round boundary waiting for the next real event. */
    pendingBoundary = false;
    /** closed:true proved the boundary; even a first tool after it belongs to the next round. */
    strongBoundary = false;
    usage;
    failure;
    finalOutcome;
    hasContent() {
        return this.hasBlocks || this.hasTool;
    }
}
/**
 * Drives native step boundaries for one engine turn. The host loop owns step/start, step/end, the settled
 * assistant message, and turn/end; this object only decides which events belong to which round and asks
 * for the next step through the public Agent.inject hook.
 */
export class EngineTurnStream {
    rounds = [];
    current;
    cursor = 0;
    terminal = false;
    awaiting = false;
    forceAnotherStep = false;
    options;
    /** Native turn id whose host cancellation settlement this stream observes. */
    hostTurn;
    detachSession;
    /** The host has already settled the cancellation prefix (or recorded an empty attempt) for this turn. */
    hostAbortedHandled = false;
    constructor(options) {
        this.options = options;
        this.current = this.newRound();
        this.hostTurn = currentStep(options.session)?.turn;
        if (options.mode === 'steps' && options.subscribeSessionEvent !== undefined && this.hostTurn !== undefined) {
            this.detachSession = options.subscribeSessionEvent(event => this.onSessionEvent(event));
        }
    }
    /** Whether the stream has received its final outcome or failure. */
    get done() {
        return this.terminal;
    }
    /** Whether the current round already has a native step attached. */
    get currentAttached() {
        return this.current.attached;
    }
    /** Whether the host loop is expected to open another native step for this engine turn. */
    get awaitingStep() {
        return this.awaiting;
    }
    /** Ask the host loop for one more step after a steered request was claimed into a continuation step. */
    requestAnotherStep() {
        this.forceAnotherStep = true;
    }
    /** Route one engine event into its native step round. */
    emit(event) {
        if (this.terminal)
            return;
        if (this.options.mode === 'aggregate') {
            // Direct stream callers have no host loop to consume later native steps; keep the legacy one-stream shape.
            switch (event.kind) {
                case 'text':
                case 'reasoning':
                    if (event.text.length > 0) {
                        this.current.hasBlocks = true;
                        this.current.writer.append(event.kind, event.text);
                    }
                    return;
                case 'tool':
                    // A steered host turn has a real open native step, so its tool cards still belong in that step.
                    this.applyTool(this.current, event);
                    return;
                case 'usage':
                    // A billing-only usage event (turnUsage/turnTotals, no per-request usage) must not erase the last
                    // single-request reading already settled in this round (for example Pi's agent_settled totals).
                    if (event.usage !== undefined)
                        this.current.usage = event.usage;
                    return;
                case 'step':
                    if (this.current.usage === undefined && event.usage !== undefined)
                        this.current.usage = event.usage;
                    return;
                default: {
                    const unknown = event;
                    throw new Error(`harness: unknown engine event ${JSON.stringify(unknown)}`);
                }
            }
        }
        switch (event.kind) {
            case 'text':
            case 'reasoning': {
                if (event.text.length === 0)
                    return;
                const round = this.current;
                if (round.activeTools.size > 0 || this.aborting) {
                    // Tools still running belong to this step; process narration emitted beside them stays in the
                    // same round so a cancellation cannot strand it in an unattached next step. Once the turn is
                    // aborting, late narration (for example released at settle) must never open another round.
                    round.pendingBoundary = false;
                    round.strongBoundary = false;
                }
                else if (round.hasTool || round.pendingBoundary) {
                    if (this.waitForUserInput()) {
                        round.pendingBoundary = false;
                        round.strongBoundary = false;
                    }
                    else {
                        this.advance();
                    }
                }
                this.current.hasBlocks = true;
                this.current.writer.append(event.kind, event.text);
                return;
            }
            case 'tool': {
                const round = this.current;
                if (round.pendingBoundary) {
                    if (this.aborting) {
                        // A late tool observation during cancellation stays in the attached round; opening a new
                        // round here would strand it because the aborted host loop never requests it.
                        round.pendingBoundary = false;
                        round.strongBoundary = false;
                    }
                    else if (round.activeTools.size > 0) {
                        // Parallel observations and completions of calls already in flight stay in this round.
                    }
                    else if (round.seenToolIds.has(event.callId)) {
                        // The same call's late update stays in its original round even after closed:true.
                    }
                    else if (round.hasTool || round.strongBoundary) {
                        // A boundary followed by a new call starts the next round. closed:true is strong enough
                        // even when the previous round had only narration; a weak step hint needs prior tools.
                        if (this.waitForUserInput()) {
                            round.pendingBoundary = false;
                            round.strongBoundary = false;
                        }
                        else {
                            this.advance();
                        }
                    }
                    else {
                        // Engines such as Pi settle a request counter before announcing its tool calls: those
                        // observations still belong to the round that just emitted its narration.
                        round.pendingBoundary = false;
                    }
                }
                this.applyTool(this.current, event);
                return;
            }
            case 'usage':
                if (event.usage !== undefined)
                    this.current.usage = event.usage;
                return;
            case 'step': {
                const round = this.current;
                if (round.usage === undefined && event.usage !== undefined)
                    round.usage = event.usage;
                if (event.closed === true) {
                    if (round.hasContent()) {
                        // closed:true only proves the boundary; the next real observation (or finish) decides
                        // whether another native step is needed. A final closed round therefore finishes as the
                        // answer without asking the host for an empty extra step.
                        round.pendingBoundary = true;
                        round.strongBoundary = true;
                    }
                    return;
                }
                // A plain step record is a weak boundary hint for older adapters: text after it or a new
                // tool after tools settled starts a round, while tools announced before observations stay put.
                if (round.hasContent() && round.activeTools.size === 0)
                    round.pendingBoundary = true;
                return;
            }
            default: {
                const unknown = event;
                throw new Error(`harness: unknown engine event ${JSON.stringify(unknown)}`);
            }
        }
    }
    /** Finish the current round as the final native step of the turn. */
    finish(outcome) {
        if (this.terminal)
            return;
        this.terminal = true;
        const round = this.current;
        round.finalOutcome = outcome;
        round.sealed = true;
        if (round.attached)
            this.deliverFinal(round);
    }
    /** Fail the current round (or the pending next step) with a transport or engine error. */
    fail(error) {
        if (this.terminal)
            return;
        this.terminal = true;
        const round = this.current;
        round.failure = { error };
        round.sealed = true;
        if (round.attached)
            this.deliverFailure(round);
    }
    /**
     * Attach the next native step to the next round and return its chunk stream.
     * Called by the route for every host `adapter.stream()` invocation of this engine turn.
     */
    take() {
        const round = this.rounds[this.cursor];
        if (round === undefined)
            return undefined;
        this.cursor += 1;
        this.awaiting = false;
        round.attached = true;
        // Buffered tool observations were waiting for their native step to open before they could be recorded.
        for (const tool of round.pendingTools.splice(0))
            this.recordTool(round, tool);
        if (round.sealed) {
            if (round.failure !== undefined)
                this.deliverFailure(round);
            else if (round.finalOutcome !== undefined)
                this.deliverFinal(round);
            else
                this.deliverIntermediate(round);
        }
        return round.queue.drain();
    }
    /** A real user input waiting in the next-step inbox stays a separate engine turn; do not split ahead of it. */
    waitForUserInput() {
        return this.options.mode === 'steps' && this.options.hasPendingUserInput();
    }
    newRound() {
        const round = new Round();
        this.rounds.push(round);
        return round;
    }
    /** Seal the current round and prepare an empty next round for the event that triggered the boundary. */
    advance() {
        if (this.aborting)
            return;
        const previous = this.current;
        if (!previous.hasContent())
            return;
        previous.sealed = true;
        this.current = this.newRound();
        if (previous.attached)
            this.deliverIntermediate(previous);
    }
    applyTool(round, event) {
        round.hasTool = true;
        round.seenToolIds.add(event.callId);
        if (event.status === 'pending' || event.status === 'in_progress')
            round.activeTools.add(event.callId);
        else
            round.activeTools.delete(event.callId);
        if (round.attached)
            this.recordTool(round, event);
        else
            round.pendingTools.push(event);
    }
    recordTool(round, event) {
        if (this.options.isNative(event.callId))
            return;
        let record = round.toolRecords.get(event.callId);
        if (record === undefined) {
            record = beginExternalTool(this.options.session, {
                callId: event.callId,
                title: event.title,
                status: event.status,
                ...event.toolKind === undefined ? {} : { toolKind: event.toolKind },
                ...event.detail === undefined ? {} : { detail: event.detail },
            });
            if (record !== undefined)
                round.toolRecords.set(event.callId, record);
        }
        if (event.status === 'completed' || event.status === 'failed')
            record?.finish(event.status, event.detail);
        else if (event.detail !== undefined)
            record?.update(event.detail);
    }
    finishOpenTools(round, completed = false) {
        for (const record of round.toolRecords.values())
            record.finish(completed ? 'unreported' : 'failed');
    }
    pushUsage(round) {
        if (round.usage !== undefined)
            round.queue.push({ type: 'usage', usage: round.usage });
    }
    injectContinuation() {
        // Public Agent.inject queues model-facing context for the next pre-step. A runtime-context snapshot
        // with no sections is never appended as a user message; it only opens the next native step.
        const source = { kind: 'runtime-context', form: 'snapshot', sections: [] };
        this.options.agent.inject(createUserMessage({ content: [{ type: 'text', text: '' }], source }));
    }
    deliverIntermediate(round) {
        if (round.delivered)
            return;
        round.delivered = true;
        this.finishOpenTools(round);
        round.writer.close();
        this.pushUsage(round);
        this.injectContinuation();
        this.awaiting = true;
        round.queue.push({ type: 'finish', reason: { kind: 'stop' } });
        round.queue.close();
    }
    deliverFinal(round) {
        if (round.delivered)
            return;
        round.delivered = true;
        const outcome = round.finalOutcome;
        if (outcome === undefined)
            return;
        this.finishOpenTools(round, outcome.kind === 'completed' && !this.aborting);
        round.writer.close();
        if (outcome.kind === 'completed' || outcome.kind === 'max-tokens') {
            this.pushUsage(round);
            const empty = round.writer.content().length === 0 && !round.hasTool;
            if (outcome.kind === 'completed' && this.forceAnotherStep && this.options.mode === 'steps' && !this.options.signal.aborted) {
                // A steered user message was already claimed into this continuation step; let the host loop open
                // one more step, which starts the next engine turn for that real input.
                this.injectContinuation();
                this.awaiting = true;
            }
            round.queue.push({ type: 'finish', reason: outcome.kind === 'max-tokens'
                    ? { kind: 'max-tokens' }
                    : empty
                        ? { kind: 'error', failure: { message: `${this.options.engineName} ended the turn without output`, code: 'EMPTY_RESPONSE' } }
                        : { kind: 'stop' } });
            round.queue.close();
            return;
        }
        if (outcome.kind === 'failed') {
            // The host loop settles an errored stream as assistant/attempt, so keep the already received
            // prefix as a normal assistant message before its turn/end error. A host-observed cancellation
            // settles its own interrupted message from live chunks.
            if (!this.hostAborted && this.options.mode === 'steps')
                this.settlePrefix(round, false);
            this.pushUsage(round);
            round.queue.push({ type: 'finish', reason: { kind: 'error', failure: { message: outcome.message, code: outcome.code } } });
            round.queue.close();
            return;
        }
        // Cancellation keeps the received prefix as an interrupted native message when the host signal did
        // not already do so; the host loop then records the aborted turn end.
        if (!this.hostAborted && this.options.mode === 'steps')
            this.settlePrefix(round, true);
        this.pushUsage(round);
        round.queue.push({ type: 'finish', reason: { kind: 'aborted', failure: { message: `${this.options.engineName} turn cancelled`, code: 'ABORTED' } } });
        round.queue.close();
    }
    deliverFailure(round) {
        if (round.delivered)
            return;
        round.delivered = true;
        this.finishOpenTools(round);
        round.writer.close();
        if (!this.hostAborted && this.options.mode === 'steps')
            this.settlePrefix(round, false);
        round.queue.fail(round.failure?.error);
    }
    get hostAborted() {
        return this.options.hostSignal?.aborted ?? this.options.signal.aborted;
    }
    /** Whether this turn can no longer receive another native step: never advance into a round nobody will take. */
    get aborting() {
        return this.options.signal.aborted || this.hostAborted;
    }
    /**
     * Complete the interrupted assistant content when the host loop aborts our chunk stream. The host has
     * already persisted the chunks it consumed; this observer appends only the unpersisted suffix before the
     * host appends step/end and turn/end, or fills the whole message when the host had no visible prefix.
     * Prose already routed to a later unattached round was never consumed by the host and is rescued whole.
     */
    onSessionEvent(event) {
        const data = typeof event.data === 'object' && event.data !== null
            ? event.data
            : undefined;
        if (event.type === 'turn/end' && data?.turn === this.hostTurn) {
            this.detachObservedSession();
            return;
        }
        if (data === undefined || this.options.mode !== 'steps' || !this.hostAborted || this.hostAbortedHandled)
            return;
        const turn = data.turn;
        const step = data.step;
        if (typeof turn !== 'number' || typeof step !== 'number' || turn !== this.hostTurn)
            return;
        if (event.type === 'assistant/message') {
            if (data.interrupted !== true)
                return;
            this.hostAbortedHandled = true;
            const content = data.message?.content;
            this.appendAbortedRescue({ turn, step }, Array.isArray(content) ? content : []);
            return;
        }
        if (event.type === 'assistant/attempt') {
            this.hostAbortedHandled = true;
            this.appendAbortedRescue({ turn, step }, []);
            return;
        }
        if (event.type === 'step/end') {
            // The host ended the interrupted step without settling any prefix (for example it aborted before
            // live.start()); preserve the round's visible content before turn/end is written.
            this.hostAbortedHandled = true;
            this.appendAbortedRescue({ turn, step }, []);
        }
    }
    /** Visible blocks stranded in rounds after the cursor: the host never attached or consumed them. */
    strandedBlocks() {
        const blocks = [];
        let usage;
        for (let index = this.cursor; index < this.rounds.length; index += 1) {
            const round = this.rounds[index];
            if (round === undefined || round.attached || round.delivered)
                continue;
            const visible = visibleBlocks(round.writer.snapshot());
            if (visible.length === 0)
                continue;
            blocks.push(...visible);
            usage ??= round.usage;
        }
        return { blocks, usage };
    }
    /**
     * Persist assistant prose the aborted host did not consume. The attached round is compared with the
     * prefix the host settled; every later unattached round is invisible to the host because no native step
     * was opened for it, so its visible blocks are appended whole in emission order.
     */
    appendAbortedRescue(position, persistedRaw) {
        const rescue = [];
        let usage;
        const current = this.current;
        if (current.attached) {
            const full = visibleBlocks(current.writer.snapshot());
            const suffix = abortedSuffix(full, visibleBlocks(persistedRaw));
            if (suffix !== undefined && suffix.length > 0) {
                rescue.push(...suffix);
                usage = current.usage;
            }
        }
        const stranded = this.strandedBlocks();
        if (stranded.blocks.length > 0) {
            rescue.push(...stranded.blocks);
            usage ??= stranded.usage;
        }
        if (rescue.length === 0)
            return;
        // Session appends publish synchronously and reject reentrancy from a listener. A microtask runs right
        // after the host's prefix publication: before the host resumes turn() to append turn/end.
        queueMicrotask(() => { this.persistInterrupted(position, rescue, usage); });
    }
    persistInterrupted(position, blocks, usage) {
        const route = this.options.session.requestContext();
        if (route === null || route === undefined)
            return;
        try {
            this.options.session.append('assistant/message', {
                ...position,
                message: createAssistantMessage({
                    content: blocks.map(block => ({ ...block })),
                    source: { provider: route.provider, model: route.model },
                }),
                interrupted: true,
                ...usage === undefined ? {} : { usage },
                stream: [],
            }, { surfaceOp: 'append' });
        }
        catch {
            // The host's own interrupted prefix and turn/end must still settle even if this supplemental
            // append is rejected by a listener or a closing session.
        }
    }
    detachObservedSession() {
        const detach = this.detachSession;
        this.detachSession = undefined;
        try {
            detach?.();
        }
        catch { /* adapter teardown is best effort */ }
    }
    /** Persist the blocks already received for a failed or self-cancelled final step. */
    settlePrefix(round, interrupted) {
        const blocks = round.writer.content();
        if (blocks.length === 0)
            return;
        const step = currentStep(this.options.session);
        const route = this.options.session.requestContext();
        if (step === undefined || route === null || route === undefined)
            return;
        this.options.session.append('assistant/message', {
            ...step,
            message: createAssistantMessage({
                content: blocks.map(block => ({ ...block })),
                source: { provider: route.provider, model: route.model },
            }),
            ...interrupted ? { interrupted: true } : {},
            ...round.usage === undefined ? {} : { usage: round.usage },
            stream: [],
        }, { surfaceOp: 'append' });
    }
}
//# sourceMappingURL=engine-stream.js.map