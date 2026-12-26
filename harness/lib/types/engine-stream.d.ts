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
import type { Agent } from '@deepseek-ai/dsh-agent';
import type { StreamChunk } from '@deepseek-ai/dsh-llm';
import type { Session } from '@deepseek-ai/dsh-session';
import type { HarnessEngineEvent, HarnessEngineTurnOutcome } from './types.ts';
/** Chunks produced by engine callbacks, drained by the adapter stream in order. */
export declare class ChunkQueue {
    private readonly items;
    private wake;
    private ended;
    private failure;
    push(chunk: StreamChunk): void;
    close(): void;
    fail(error: unknown): void;
    drain(): AsyncIterable<StreamChunk>;
    private notify;
}
/** The session events the stream observes to complete an interrupted assistant tail. */
interface ObservedSessionEvent {
    readonly type: string;
    readonly data?: unknown;
}
/** A normalized tool event whose title is already bounded and safe for a card. */
export type ToolEvent = Extract<HarnessEngineEvent, {
    kind: 'tool';
}>;
export interface EngineTurnStreamOptions {
    readonly agent: Agent;
    readonly session: Session;
    readonly engineId: string;
    readonly engineName: string;
    /** The engine turn's fused signal, used to decide whether the host loop settles an interrupted message itself. */
    readonly signal: AbortSignal;
    /** The host turn's own signal; only this one makes the host loop settle an interrupted prefix itself. */
    readonly hostSignal?: AbortSignal;
    /** Subscribe to session events for this turn's Session; disposal stops observing the host's settlement. */
    readonly subscribeSessionEvent?: (listener: (event: ObservedSessionEvent) => void) => () => void;
    /** Whether an engine call is bridged from a native Host tool and therefore already recorded by the engine bridge. */
    readonly isNative: (callId: string) => boolean;
    /**
     * `steps` is a host-loop request whose rounds map to native steps. `aggregate` is a direct LLM stream
     * caller with no host loop to open further steps, so its whole engine turn remains one chunk stream.
     */
    readonly mode: 'steps' | 'aggregate';
    /** Whether a real next-step user input is waiting, which must stay a separate engine turn. */
    readonly hasPendingUserInput: () => boolean;
}
/**
 * Drives native step boundaries for one engine turn. The host loop owns step/start, step/end, the settled
 * assistant message, and turn/end; this object only decides which events belong to which round and asks
 * for the next step through the public Agent.inject hook.
 */
export declare class EngineTurnStream {
    private readonly rounds;
    private current;
    private cursor;
    private terminal;
    private awaiting;
    private forceAnotherStep;
    private readonly options;
    /** Native turn id whose host cancellation settlement this stream observes. */
    private readonly hostTurn;
    private detachSession;
    /** The host has already settled the cancellation prefix (or recorded an empty attempt) for this turn. */
    private hostAbortedHandled;
    constructor(options: EngineTurnStreamOptions);
    /** Whether the stream has received its final outcome or failure. */
    get done(): boolean;
    /** Whether the current round already has a native step attached. */
    get currentAttached(): boolean;
    /** Whether the host loop is expected to open another native step for this engine turn. */
    get awaitingStep(): boolean;
    /** Ask the host loop for one more step after a steered request was claimed into a continuation step. */
    requestAnotherStep(): void;
    /** Route one engine event into its native step round. */
    emit(event: HarnessEngineEvent): void;
    /** Finish the current round as the final native step of the turn. */
    finish(outcome: HarnessEngineTurnOutcome): void;
    /** Fail the current round (or the pending next step) with a transport or engine error. */
    fail(error: unknown): void;
    /**
     * Attach the next native step to the next round and return its chunk stream.
     * Called by the route for every host `adapter.stream()` invocation of this engine turn.
     */
    take(): AsyncIterable<StreamChunk> | undefined;
    /** A real user input waiting in the next-step inbox stays a separate engine turn; do not split ahead of it. */
    private waitForUserInput;
    private newRound;
    /** Seal the current round and prepare an empty next round for the event that triggered the boundary. */
    private advance;
    private applyTool;
    private recordTool;
    private finishOpenTools;
    private pushUsage;
    private injectContinuation;
    private deliverIntermediate;
    private deliverFinal;
    private deliverFailure;
    private get hostAborted();
    /** Whether this turn can no longer receive another native step: never advance into a round nobody will take. */
    private get aborting();
    /**
     * Complete the interrupted assistant content when the host loop aborts our chunk stream. The host has
     * already persisted the chunks it consumed; this observer appends only the unpersisted suffix before the
     * host appends step/end and turn/end, or fills the whole message when the host had no visible prefix.
     * Prose already routed to a later unattached round was never consumed by the host and is rescued whole.
     */
    private onSessionEvent;
    /** Visible blocks stranded in rounds after the cursor: the host never attached or consumed them. */
    private strandedBlocks;
    /**
     * Persist assistant prose the aborted host did not consume. The attached round is compared with the
     * prefix the host settled; every later unattached round is invisible to the host because no native step
     * was opened for it, so its visible blocks are appended whole in emission order.
     */
    private appendAbortedRescue;
    private persistInterrupted;
    private detachObservedSession;
    /** Persist the blocks already received for a failed or self-cancelled final step. */
    private settlePrefix;
}
export {};
//# sourceMappingURL=engine-stream.d.ts.map