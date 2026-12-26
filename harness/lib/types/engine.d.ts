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
import { type HarnessCapabilityPolicy } from './capability-policy.ts';
import type { HarnessMcpBridge } from './mcp.ts';
import type { EngineProcessStatus, TurnMetrics } from './preferences.ts';
import type { HarnessBinding, HarnessDeliveredRecord, HarnessEngine, HarnessEngineRoute, HarnessEngineSessionRecord, HarnessEngineSessionState } from './types.ts';
/** Binding and conversation records the harness service owns, passed to each engine route. */
export interface EngineRecords {
    bindingOf(session: Session): HarnessBinding | null;
    conversationOf(session: Session, engine: string): HarnessEngineSessionState | undefined;
    report?(row: TurnMetrics): void;
    providerEnv?(): Promise<Record<string, string>>;
    recordConversation(session: Session, record: HarnessEngineSessionRecord): void;
    recordDelivered(session: Session, record: HarnessDeliveredRecord): void;
}
/** One registered engine's provider routes, conversation pool, and turn execution. */
export declare class EngineRoute {
    private readonly ctx;
    readonly engine: HarnessEngine;
    private readonly records;
    private readonly bridge;
    private readonly auxiliaryFallback;
    private readonly policy;
    /** The adapter registered on `ctx.llm` for every route of the engine. */
    readonly adapter: LlmAdapter;
    private readonly entries;
    private readonly pending;
    /** Engine turns waiting for or consuming their host-driven native steps. */
    private readonly runs;
    private readonly active;
    private readonly turnInfo;
    private closing;
    private untrackedCalls;
    private readonly subagentSessions;
    /**
     * @param ctx - harness service context providing Agents, LLM, credentials, and the optional policy services.
     * @param engine - validated engine registration.
     * @param records - binding and conversation records owned by the harness service.
     * @param bridge - loopback MCP endpoint handed to each conversation, when the Host offers one.
     * @param auxiliaryFallback - resolves the host's native route for auxiliary requests without an explicit route.
     * @param policy - Skills Console capability policy; absent keeps legacy skill and MCP behavior.
     */
    constructor(ctx: Context, engine: HarnessEngine, records: EngineRecords, bridge?: HarnessMcpBridge | undefined, auxiliaryFallback?: (() => Promise<{
        readonly provider: string;
        readonly model: string;
    } | undefined>) | undefined, policy?: HarnessCapabilityPolicy | undefined);
    private answerMode;
    /** Observe only the live engine for this Session. This never opens or wakes a conversation. */
    processStatus(sessionId: string): EngineProcessStatus | null;
    control(agent: Agent, action: string, value: string): Promise<void>;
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
    /** Attach the next native step of one engine turn and relay its chunks to the host loop. */
    private drainRun;
    private releaseRun;
    private runTurn;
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
    /** Give an adapter's own closed callbacks one bounded turn to emit terminal child events. */
    private waitForConversationClosed;
    private scheduleIdle;
    /**
     * Render the prompt the Session's preset assembled, so an engine model runs the same mode as the
     * native loop. Several engines keep their own system prompt: the rendered text is appended there.
     * @param agent - Agent whose Session and preset the prompt describes.
     * @param mcpMounted - whether this conversation also mounts the Host's plugin tools.
     * @param capabilities - resolved Skills Console capabilities; when present the unified skills section is appended.
     * @returns the rendered prompt with the adapter note, or undefined when the host assembles none.
     */
    private instructionsOf;
    private conversationFor;
    /** Record an engine conversation id once the process has reported one. */
    private rememberConversation;
    private reflectContext;
    private directoryOf;
    environment(route: HarnessEngineRoute): Promise<Record<string, string>>;
    private newInput;
    /**
     * Append one Session message's content to the turn input. An image the route's model does not
     * accept, and an image the Session already offloaded, become text the engine can still read.
     * @param content - blocks of one user message.
     * @param options - the request, naming the route and model the turn runs on.
     * @param signal - cancellation of the image reads.
     * @param parts - text and images in message order.
     */
    private collect;
    /** Whether the route's model declares image input. */
    private acceptsImages;
    /** Absolute host path of one stored image, when the attachment backend is host-file-backed. */
    private imageHostPath;
    /**
     * Read one image from the host's attachment store in the request version the route asks for.
     * @param ref - durable normalized attachment reference.
     * @param options - the request, naming the route and model the turn runs on.
     * @param signal - cancellation of the read.
     * @returns the bytes and metadata the engine turn carries.
     */
    private imageOf;
    private ask;
    private decide;
    private auxiliary;
}
//# sourceMappingURL=engine.d.ts.map