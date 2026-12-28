/**
 * Loopback MCP endpoint that offers selected Host tools to one engine conversation.
 *
 * An engine runs its own toolset, so the Session's plugin tools are unreachable from it. Each
 * conversation receives the address of this endpoint, whose bearer token names the Agent the
 * calls run for: a tool call lands in the Session the engine is answering, not in a helper Agent.
 * @module
 */
import { randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import { beginTool, toolCall } from "./native-tools.js";
import { ToolStep } from '@deepseek-ai/dsh-tools/pipeline';
import { NodeStreamableHTTPServerTransport } from '@modelcontextprotocol/node';
import { Server as McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';
const MCP_PATH = '/mcp';
const SERVER_NAME = 'dsh_harness';
const INSTRUCTIONS = 'Use the exact MCP tool names and argument schemas supplied by your client. Session permissions and approvals apply.';
// Raw registrations can omit the root type. Keep JSON Schema extensions such as $defs intact.
const mcpInputSchema = z.object({
    type: z.literal('object').default('object'),
    properties: z.record(z.string(), z.json()).optional(),
    required: z.array(z.string()).optional(),
}).catchall(z.json());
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
async function callResult(ctx, agent, content, isError, signal) {
    const blocks = await Promise.all(content.map(async (block) => {
        if (block.type === 'text')
            return { type: 'text', text: block.text };
        if (block.type === 'image' && !block.offloaded) {
            const attachments = ctx.get('attachments');
            const selection = agent.model.current();
            if (attachments?.readImageRequest && selection) {
                try {
                    const target = ctx.llm.imageRequestTarget(selection.provider, selection.model, block.attachment);
                    const image = await attachments.readImageRequest(block.attachment, target, signal);
                    return { type: 'image', data: Buffer.from(image.data).toString('base64'), mimeType: image.mediaType };
                }
                catch {
                    signal.throwIfAborted();
                }
            }
        }
        return { type: 'text', text: JSON.stringify(block) };
    }));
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
            captureTools: () => ToolStep.capture({
                getAll: () => this.definitions(record).filter(tool => this.asMcpTool(tool) !== undefined),
            }, agent),
            close: async () => { await this.closeRecord(record); },
        };
        const record = {
            token, agent, tools: this.options.tools, servers: new Set(), endpoint, abort: new AbortController(),
            programs: new Map(), lastListed: [], closed: false,
        };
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
        record.abort.abort();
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
        const disconnected = new AbortController();
        response.once('close', () => { if (!response.writableEnded)
            disconnected.abort(); });
        const server = this.connection(record, disconnected.signal);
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
    connection(record, disconnected) {
        const server = new McpServer({ name: SERVER_NAME, version: '1.0.0' }, {
            capabilities: { tools: {} },
            instructions: INSTRUCTIONS,
        });
        record.servers.add(server);
        server.setRequestHandler('tools/list', () => ({
            tools: this.definitions(record).flatMap(definition => this.asMcpTool(definition) ?? []),
        }));
        server.setRequestHandler('tools/call', (request, extra) => this.call(record, request.params.name, request.params.arguments ?? {}, AbortSignal.any([extra.mcpReq.signal, disconnected, record.abort.signal])));
        return server;
    }
    /** A malformed or cyclic schema must not prevent the client from loading unrelated tools. */
    asMcpTool(definition) {
        try {
            const inputSchema = mcpInputSchema.parse(definition.parameters);
            // Zod accepts cyclic JSON-shaped objects. Test the wire encoding in isolation.
            JSON.stringify(inputSchema);
            return { name: definition.name, description: definition.description, inputSchema };
        }
        catch {
            this.options.warn('harness mcp: skipping invalid input schema', definition.name);
            return undefined;
        }
    }
    /** Definitions of the configured names the Agent can call right now, as MCP tools. */
    definitions(record) {
        const tools = this.ctx.get('tools');
        if (tools === undefined || record.closed)
            return [];
        try {
            const visible = tools.getAll(record.agent).filter(({ name }) => this.visible(record, name));
            record.lastListed = visible.map(tool => tool.name);
            return visible;
        }
        catch (error) {
            // A collision can break enumeration. Only reuse names, never stale definitions or permissions.
            this.options.warn('harness mcp: cannot enumerate tools, checking known names individually', error);
            return [...new Set(record.tools ?? record.lastListed)].flatMap(name => {
                if (!this.visible(record, name))
                    return [];
                return this.definition(tools, name, record.agent) ?? [];
            });
        }
    }
    /** Whether the allowlist and the Agent's capability filter both admit one tool; a throwing filter hides it. */
    visible(record, name) {
        if (record.tools !== undefined && !record.tools.includes(name))
            return false;
        const visible = this.options.visible;
        if (visible === undefined)
            return true;
        try {
            return visible(record.agent, name) === true;
        }
        catch (error) {
            this.options.warn(`harness mcp: visibility check for tool ${name} failed`, error);
            return false;
        }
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
        let tools = this.ctx.get('tools');
        if (tools === undefined)
            return { content: [{ type: 'text', text: 'The Host has no tool registry.' }], isError: true };
        const unavailable = { content: [{ type: 'text', text: `unknown tool ${JSON.stringify(name)}` }], isError: true };
        if (record.closed || !this.visible(record, name))
            return unavailable;
        const definition = this.definition(tools, name, record.agent);
        if (!definition || !this.asMcpTool(definition))
            return unavailable;
        // Independent HTTP calls bypass the host's batch scheduler. Each persistent program
        // runtime accepts one execution per Agent. Queue before dispatch, never replay a program.
        const program = name === 'run_code' || name === 'cua_run_code';
        const previous = program ? record.programs.get(name) : undefined;
        const slot = program ? Promise.withResolvers() : undefined;
        if (slot)
            record.programs.set(name, slot.promise);
        try {
            if (previous) {
                await previous;
                tools = this.ctx.get('tools');
                if (!tools || record.closed || !this.visible(record, name)
                    || this.definition(tools, name, record.agent) !== definition)
                    return unavailable;
            }
            signal.throwIfAborted();
            const call = toolCall(name, args);
            const finish = beginTool(record.agent.session, call);
            let batch;
            try {
                batch = await tools.execute({ calls: [call], agent: record.agent, signal });
            }
            finally {
                finish?.(batch?.results[0]?.result);
            }
            const outcome = batch.results[0];
            if (outcome === undefined)
                return { content: [{ type: 'text', text: 'The tool registry settled without a result.' }], isError: true };
            const content = [...outcome.result.content, ...batch.additionalContexts.flatMap(message => message.content)];
            return await callResult(this.ctx, record.agent, content, outcome.result.isError, signal);
        }
        catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            return { content: [{ type: 'text', text: `The tool call failed: ${message}` }], isError: true };
        }
        finally {
            if (slot) {
                slot.resolve();
                if (record.programs.get(name) === slot.promise)
                    record.programs.delete(name);
            }
        }
    }
}
//# sourceMappingURL=mcp.js.map