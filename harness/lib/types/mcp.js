/**
 * Loopback MCP endpoint that offers selected Host tools to one engine conversation.
 *
 * An engine runs its own toolset, so the Session's plugin tools are unreachable from it. Each
 * conversation receives the address of this endpoint, whose bearer token names the Agent the
 * calls run for: a tool call lands in the Session the engine is answering, not in a helper Agent.
 * @module
 */
import { randomBytes, randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { brandString } from '@deepseek-ai/dsh-brand';
import { NodeStreamableHTTPServerTransport } from '@modelcontextprotocol/node';
import { Server as McpServer } from '@modelcontextprotocol/server';
/** Tool names the bridge offers when a profile configures none. */
export const DEFAULT_MCP_TOOLS = [
    'memory_search', 'memory_save', 'memory_list', 'memory_read',
    'confluence_board', 'confluence_context', 'confluence_inbox', 'confluence_memory',
    'confluence_profile', 'confluence_recall', 'confluence_send', 'confluence_style',
    'skill', 'web_search', 'web_fetch', 'github_workflow', 'todo_write',
];
const MCP_PATH = '/mcp';
const SERVER_NAME = 'dsh_harness';
const INSTRUCTIONS = 'DeepSeek Harness tools for this Session: memory, confluence, skill, web, github_workflow and '
    + 'todo_write run inside the Session the conversation answers. Call them like any other tool; a call that needs a '
    + 'decision from the user waits for one.';
/** The bearer token of a request, from the Authorization header or the `token` query parameter. */
function tokenOf(request, url) {
    const header = request.headers.authorization;
    if (header !== undefined) {
        const match = /^Bearer\s+(.+)$/i.exec(header.trim());
        if (match?.[1] !== undefined)
            return match[1];
    }
    return url.searchParams.get('token') ?? '';
}
/** Present one canonical tool result as MCP content; blocks MCP cannot carry are sent as JSON text. */
function callResult(content, isError) {
    const blocks = content.map(block => block.type === 'text'
        ? { type: 'text', text: block.text }
        : { type: 'text', text: JSON.stringify(block) });
    return {
        content: blocks.length === 0 ? [{ type: 'text', text: isError ? 'The tool failed without output.' : 'Done.' }] : blocks,
        ...isError ? { isError: true } : {},
    };
}
/**
 * One loopback MCP endpoint per engine conversation. The listener starts on the first request for an
 * endpoint, binds 127.0.0.1 on a free port, and every request is answered by a fresh stateless
 * protocol connection scoped to that token's Agent.
 */
export class HarnessMcpBridge {
    ctx;
    options;
    records = new Map();
    byAgent = new Map();
    listener;
    origin;
    starting;
    /**
     * @param ctx - Host context with the tool registry the calls run against.
     * @param options - Candidate tool names and the diagnostic sink.
     */
    constructor(ctx, options) {
        this.ctx = ctx;
        this.options = options;
    }
    /**
     * The address of one Agent's endpoint, started on first use.
     * @param agent - Agent whose Session receives the calls.
     * @returns the endpoint, or undefined when the Host has no tool registry.
     */
    async endpointFor(agent) {
        if (this.ctx.get('tools') === undefined)
            return undefined;
        const existing = this.byAgent.get(agent.id);
        if (existing !== undefined)
            return existing;
        const origin = await this.ensureListener();
        const token = randomBytes(32).toString('hex');
        const endpoint = {
            // The token rides the query too: clients that configure no headers can mount the same endpoint.
            url: `${origin}${MCP_PATH}?token=${token}`,
            headers: { authorization: `Bearer ${token}` },
            close: async () => { await this.closeRecord(record); },
        };
        const record = { token, agent, tools: this.options.tools, servers: new Set(), endpoint, closed: false };
        this.records.set(token, record);
        this.byAgent.set(agent.id, endpoint);
        return endpoint;
    }
    /** Stop the listener and drop every token. */
    async stop() {
        for (const record of [...this.records.values()])
            await this.closeRecord(record);
        const listener = this.listener;
        this.listener = undefined;
        this.origin = undefined;
        this.starting = undefined;
        if (listener === undefined)
            return;
        await new Promise((resolve) => { listener.close(() => { resolve(); }); });
    }
    async closeRecord(record) {
        if (record.closed)
            return;
        record.closed = true;
        this.records.delete(record.token);
        if (this.byAgent.get(record.agent.id) === record.endpoint)
            this.byAgent.delete(record.agent.id);
        for (const server of record.servers)
            await server.close().catch(() => undefined);
        record.servers.clear();
    }
    async ensureListener() {
        if (this.origin !== undefined)
            return this.origin;
        this.starting ??= new Promise((resolve, reject) => {
            const listener = createServer((request, response) => {
                this.handle(request, response).catch((error) => {
                    this.options.warn('harness mcp request failed', error);
                    if (!response.headersSent)
                        response.writeHead(500);
                    response.end('harness mcp request failed');
                });
            });
            listener.once('error', reject);
            listener.listen(0, '127.0.0.1', () => {
                const address = listener.address();
                if (address === null || typeof address === 'string') {
                    reject(new Error('harness mcp listener has no TCP address'));
                    return;
                }
                this.listener = listener;
                this.origin = `http://127.0.0.1:${address.port}`;
                resolve(this.origin);
            });
        }).catch((error) => {
            this.starting = undefined;
            throw error;
        });
        return this.starting;
    }
    async handle(request, response) {
        const url = new URL(request.url ?? '/', this.origin ?? 'http://127.0.0.1');
        if (url.pathname !== MCP_PATH) {
            response.writeHead(404).end('not found');
            return;
        }
        const record = this.records.get(tokenOf(request, url));
        if (record === undefined) {
            response.writeHead(401).end('unknown token');
            return;
        }
        const server = this.connection(record);
        const transport = new NodeStreamableHTTPServerTransport({ sessionIdGenerator: undefined });
        try {
            await server.connect(transport);
            await transport.handleRequest(request, response);
        }
        finally {
            record.servers.delete(server);
            await transport.close().catch(() => undefined);
            await server.close().catch(() => undefined);
        }
    }
    /** The protocol connection of one request: tool listing and calls for the token's Agent. */
    connection(record) {
        const server = new McpServer({ name: SERVER_NAME, version: '1.0.0' }, {
            capabilities: { tools: {} },
            instructions: INSTRUCTIONS,
        });
        record.servers.add(server);
        server.setRequestHandler('tools/list', () => ({ tools: this.tools(record) }));
        server.setRequestHandler('tools/call', (request, extra) => this.call(record, request.params.name, request.params.arguments ?? {}, extra.mcpReq.signal));
        return server;
    }
    /** Definitions of the configured names the Agent can call right now, as MCP tools. */
    tools(record) {
        const tools = this.ctx.get('tools');
        if (tools === undefined)
            return [];
        const listed = [];
        for (const name of record.tools) {
            const definition = this.definition(tools, name, record.agent);
            if (definition === undefined)
                continue;
            // The registration's JSON Schema is the tool's own contract; MCP carries it unchanged.
            listed.push({ name: definition.name, description: definition.description, inputSchema: definition.parameters });
        }
        return listed;
    }
    definition(tools, name, agent) {
        try {
            return tools.get(name, agent);
        }
        catch (error) {
            // A name with several definitions in this scope cannot be addressed; listing it would break every call.
            this.options.warn(`harness mcp: tool ${name} is ambiguous for this Session`, error);
            return undefined;
        }
    }
    async call(record, name, args, signal) {
        const tools = this.ctx.get('tools');
        if (tools === undefined)
            return { content: [{ type: 'text', text: 'The Host has no tool registry.' }], isError: true };
        if (!record.tools.includes(name))
            return { content: [{ type: 'text', text: `unknown tool ${JSON.stringify(name)}` }], isError: true };
        if (this.definition(tools, name, record.agent) === undefined)
            return { content: [{ type: 'text', text: `unknown tool ${JSON.stringify(name)}` }], isError: true };
        try {
            const batch = await tools.execute({
                calls: [{
                        type: 'tool-call',
                        id: brandString(`mcp-${randomUUID()}`),
                        name,
                        arguments: JSON.stringify(args),
                    }],
                agent: record.agent,
                signal,
            });
            const outcome = batch.results[0];
            if (outcome === undefined)
                return { content: [{ type: 'text', text: 'The tool registry settled without a result.' }], isError: true };
            return callResult(outcome.result.content, outcome.result.isError);
        }
        catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            return { content: [{ type: 'text', text: `The tool call failed: ${message}` }], isError: true };
        }
    }
}
//# sourceMappingURL=mcp.js.map