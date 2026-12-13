/**
 * Loopback MCP endpoint that offers selected Host tools to one engine conversation.
 *
 * An engine runs its own toolset, so the Session's plugin tools are unreachable from it. Each
 * conversation receives the address of this endpoint, whose bearer token names the Agent the
 * calls run for: a tool call lands in the Session the engine is answering, not in a helper Agent.
 * @module
 */
import type { Context } from '@deepseek-ai/cordis';
import type { Agent } from '@deepseek-ai/dsh-agent';
/** Tool names the bridge offers when a profile configures none. */
export declare const DEFAULT_MCP_TOOLS: readonly string[];
/** Settings one bridge instance runs with. */
export interface HarnessMcpOptions {
    /** Candidate tool names; a name no tool registers for the Agent is skipped at listing time. */
    readonly tools: readonly string[];
    /** Host diagnostic sink. */
    readonly warn: (message: string, error: unknown) => void;
}
/** Address and credentials of one conversation's endpoint. */
export interface HarnessMcpEndpoint {
    /** Streamable HTTP URL the engine mounts. */
    readonly url: string;
    /** Headers that bind the connection to this Session. */
    readonly headers: Readonly<Record<string, string>>;
    /** Drop the token and every live protocol connection of this endpoint. */
    close(): Promise<void>;
}
/**
 * One loopback MCP endpoint per engine conversation. The listener starts on the first request for an
 * endpoint, binds 127.0.0.1 on a free port, and every request is answered by a fresh stateless
 * protocol connection scoped to that token's Agent.
 */
export declare class HarnessMcpBridge {
    private readonly ctx;
    private readonly options;
    private readonly records;
    private readonly byAgent;
    private listener;
    private origin;
    private starting;
    /**
     * @param ctx - Host context with the tool registry the calls run against.
     * @param options - Candidate tool names and the diagnostic sink.
     */
    constructor(ctx: Context, options: HarnessMcpOptions);
    /**
     * The address of one Agent's endpoint, started on first use.
     * @param agent - Agent whose Session receives the calls.
     * @returns the endpoint, or undefined when the Host has no tool registry.
     */
    endpointFor(agent: Agent): Promise<HarnessMcpEndpoint | undefined>;
    /** Stop the listener and drop every token. */
    stop(): Promise<void>;
    private closeRecord;
    private ensureListener;
    private handle;
    /** The protocol connection of one request: tool listing and calls for the token's Agent. */
    private connection;
    /** Definitions of the configured names the Agent can call right now, as MCP tools. */
    private tools;
    private definition;
    private call;
}
//# sourceMappingURL=mcp.d.ts.map