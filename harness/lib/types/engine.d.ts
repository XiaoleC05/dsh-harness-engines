/**
 * The model route of one registered engine: an LLM adapter whose every conversation step runs one turn of the
 * Session's external engine conversation, plus the per-Session conversation pool behind it.
 * @module
 */
import type { Context } from '@deepseek-ai/cordis';
import type { Agent } from '@deepseek-ai/dsh-agent';
import { LlmAdapter } from '@deepseek-ai/dsh-llm';
import type { GenerateOptions, StreamChunk } from '@deepseek-ai/dsh-llm';
import type { Session } from '@deepseek-ai/dsh-session';
import type { HarnessBinding, HarnessDeliveredRecord, HarnessEngine, HarnessEngineRoute, HarnessEngineSessionRecord, HarnessEngineSessionState } from './types.ts';
/** Binding and conversation records the harness service owns, passed to each engine route. */
export interface EngineRecords {
    bindingOf(session: Session): HarnessBinding | null;
    conversationOf(session: Session, engine: string): HarnessEngineSessionState | undefined;
    recordConversation(session: Session, record: HarnessEngineSessionRecord): void;
    recordDelivered(session: Session, record: HarnessDeliveredRecord): void;
}
/** One registered engine's provider routes, conversation pool, and turn execution. */
export declare class EngineRoute {
    private readonly ctx;
    readonly engine: HarnessEngine;
    private readonly records;
    /** The adapter registered on `ctx.llm` for every route of the engine. */
    readonly adapter: LlmAdapter;
    private readonly entries;
    private closing;
    /**
     * @param ctx - harness service context providing Agents, LLM, credentials, and the optional policy services.
     * @param engine - validated engine registration.
     * @param records - binding and conversation records owned by the harness service.
     */
    constructor(ctx: Context, engine: HarnessEngine, records: EngineRecords);
    /**
     * Resolve one route of this engine.
     * @param provider - route name.
     * @returns the route.
     * @throws LlmError `NO_ADAPTER` when the engine does not serve the route.
     */
    route(provider: string): HarnessEngineRoute;
    /**
     * Run one model call: a conversation step becomes one engine turn; an auxiliary request goes to the auxiliary route.
     * @param options - the request the Agent loop or an auxiliary caller assembled.
     * @returns the turn's chunks.
     */
    stream(options: GenerateOptions): AsyncIterable<StreamChunk>;
    /**
     * Close the conversation of one Session, when this engine holds one.
     * @param agent - Agent whose conversation is released; a later replacement under the same id is untouched.
     * @returns after the conversation process is released.
     */
    release(agent: Agent): Promise<void>;
    /**
     * Close every conversation; later steps of this engine fail until it registers again.
     * @returns after every conversation process is released.
     */
    close(): Promise<void>;
    private drop;
    private scheduleIdle;
    private conversationFor;
    /** Record an engine conversation id once the process has reported one. */
    private rememberConversation;
    private directoryOf;
    private environment;
    private newInput;
    private textOf;
    private decide;
    private auxiliary;
}
//# sourceMappingURL=engine.d.ts.map