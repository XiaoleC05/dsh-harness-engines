/**
 * Loopback MCP endpoint that offers selected Host tools to one engine conversation.
 *
 * An engine runs its own toolset, so the Session's plugin tools are unreachable from it. Each
 * conversation receives the address of this endpoint, whose bearer token names the Agent the
 * calls run for: a tool call lands in the Session the engine is answering, not in a helper Agent.
 * @module
 */

import { randomBytes, randomUUID } from 'node:crypto'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { ToolCallId, ContentBlock } from '@deepseek-ai/dsh-llm'
import type { ToolDefinition, ToolsService } from '@deepseek-ai/dsh-tools'
import { NodeStreamableHTTPServerTransport } from '@modelcontextprotocol/node'
import { Server as McpServer, type CallToolResult, type Tool } from '@modelcontextprotocol/server'

/** Tool names the bridge offers when a profile configures none. */
export const DEFAULT_MCP_TOOLS: readonly string[] = [
  'memory_search', 'memory_save', 'memory_list', 'memory_read',
  'confluence_board', 'confluence_context', 'confluence_inbox', 'confluence_memory',
  'confluence_profile', 'confluence_recall', 'confluence_send', 'confluence_style',
  'skill', 'web_search', 'web_fetch', 'github_workflow', 'todo_write',
]

/** Settings one bridge instance runs with. */
export interface HarnessMcpOptions {
  /** Candidate tool names; a name no tool registers for the Agent is skipped at listing time. */
  readonly tools: readonly string[]
  /** Host diagnostic sink. */
  readonly warn: (message: string, error: unknown) => void
}

/** Address and credentials of one conversation's endpoint. */
export interface HarnessMcpEndpoint {
  /** Streamable HTTP URL the engine mounts. */
  readonly url: string
  /** Headers that bind the connection to this Session. */
  readonly headers: Readonly<Record<string, string>>
  /** Drop the token and every live protocol connection of this endpoint. */
  close(): Promise<void>
}

/** Where each conversation's token points. */
interface EndpointRecord {
  readonly token: string
  readonly agent: Agent
  readonly tools: readonly string[]
  readonly servers: Set<McpServer>
  readonly endpoint: HarnessMcpEndpoint
  closed: boolean
}

const MCP_PATH = '/mcp'
const SERVER_NAME = 'dsh_harness'

const INSTRUCTIONS = 'DeepSeek Harness tools for this Session: memory, confluence, skill, web, github_workflow and '
  + 'todo_write run inside the Session the conversation answers. Call them like any other tool; a call that needs a '
  + 'decision from the user waits for one.'

/** The bearer token of a request, from the Authorization header or the `token` query parameter. */
function tokenOf(request: IncomingMessage, url: URL): string {
  const header = request.headers.authorization
  if (header !== undefined) {
    const match = /^Bearer\s+(.+)$/i.exec(header.trim())
    if (match?.[1] !== undefined) return match[1]
  }
  return url.searchParams.get('token') ?? ''
}

/** Present one canonical tool result as MCP content; blocks MCP cannot carry are sent as JSON text. */
function callResult(content: readonly ContentBlock[], isError: boolean): CallToolResult {
  const blocks = content.map(block => block.type === 'text'
    ? { type: 'text' as const, text: block.text }
    : { type: 'text' as const, text: JSON.stringify(block) })
  return {
    content: blocks.length === 0 ? [{ type: 'text', text: isError ? 'The tool failed without output.' : 'Done.' }] : blocks,
    ...isError ? { isError: true } : {},
  }
}

/**
 * One loopback MCP endpoint per engine conversation. The listener starts on the first request for an
 * endpoint, binds 127.0.0.1 on a free port, and every request is answered by a fresh stateless
 * protocol connection scoped to that token's Agent.
 */
export class HarnessMcpBridge {
  private readonly records = new Map<string, EndpointRecord>()
  private readonly byAgent = new Map<string, HarnessMcpEndpoint>()
  private listener: Server | undefined
  private origin: string | undefined
  private starting: Promise<string> | undefined

  /**
   * @param ctx - Host context with the tool registry the calls run against.
   * @param options - Candidate tool names and the diagnostic sink.
   */
  constructor(private readonly ctx: Context, private readonly options: HarnessMcpOptions) {}

  /**
   * The address of one Agent's endpoint, started on first use.
   * @param agent - Agent whose Session receives the calls.
   * @returns the endpoint, or undefined when the Host has no tool registry.
   */
  async endpointFor(agent: Agent): Promise<HarnessMcpEndpoint | undefined> {
    if (this.ctx.get('tools') === undefined) return undefined
    const existing = this.byAgent.get(agent.id)
    if (existing !== undefined) return existing
    const origin = await this.ensureListener()
    const token = randomBytes(32).toString('hex')
    const endpoint: HarnessMcpEndpoint = {
      // The token rides the query too: clients that configure no headers can mount the same endpoint.
      url: `${origin}${MCP_PATH}?token=${token}`,
      headers: { authorization: `Bearer ${token}` },
      close: async () => { await this.closeRecord(record) },
    }
    const record: EndpointRecord = { token, agent, tools: this.options.tools, servers: new Set(), endpoint, closed: false }
    this.records.set(token, record)
    this.byAgent.set(agent.id, endpoint)
    return endpoint
  }

  /** Stop the listener and drop every token. */
  async stop(): Promise<void> {
    for (const record of [...this.records.values()]) await this.closeRecord(record)
    const listener = this.listener
    this.listener = undefined
    this.origin = undefined
    this.starting = undefined
    if (listener === undefined) return
    await new Promise<void>((resolve) => { listener.close(() => { resolve() }) })
  }

  private async closeRecord(record: EndpointRecord): Promise<void> {
    if (record.closed) return
    record.closed = true
    this.records.delete(record.token)
    if (this.byAgent.get(record.agent.id) === record.endpoint) this.byAgent.delete(record.agent.id)
    for (const server of record.servers) await server.close().catch(() => undefined)
    record.servers.clear()
  }

  private async ensureListener(): Promise<string> {
    if (this.origin !== undefined) return this.origin
    this.starting ??= new Promise<string>((resolve, reject) => {
      const listener = createServer((request, response) => {
        this.handle(request, response).catch((error: unknown) => {
          this.options.warn('harness mcp request failed', error)
          if (!response.headersSent) response.writeHead(500)
          response.end('harness mcp request failed')
        })
      })
      listener.once('error', reject)
      listener.listen(0, '127.0.0.1', () => {
        const address = listener.address()
        if (address === null || typeof address === 'string') {
          reject(new Error('harness mcp listener has no TCP address'))
          return
        }
        this.listener = listener
        this.origin = `http://127.0.0.1:${address.port}`
        resolve(this.origin)
      })
    }).catch((error: unknown) => {
      this.starting = undefined
      throw error
    })
    return this.starting
  }

  private async handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const url = new URL(request.url ?? '/', this.origin ?? 'http://127.0.0.1')
    if (url.pathname !== MCP_PATH) {
      response.writeHead(404).end('not found')
      return
    }
    const record = this.records.get(tokenOf(request, url))
    if (record === undefined) {
      response.writeHead(401).end('unknown token')
      return
    }
    const server = this.connection(record)
    const transport = new NodeStreamableHTTPServerTransport({ sessionIdGenerator: undefined })
    try {
      await server.connect(transport)
      await transport.handleRequest(request, response)
    } finally {
      record.servers.delete(server)
      await transport.close().catch(() => undefined)
      await server.close().catch(() => undefined)
    }
  }

  /** The protocol connection of one request: tool listing and calls for the token's Agent. */
  private connection(record: EndpointRecord): McpServer {
    const server = new McpServer({ name: SERVER_NAME, version: '1.0.0' }, {
      capabilities: { tools: {} },
      instructions: INSTRUCTIONS,
    })
    record.servers.add(server)
    server.setRequestHandler('tools/list', () => ({ tools: this.tools(record) }))
    server.setRequestHandler('tools/call', (request, extra) => this.call(record, request.params.name, request.params.arguments ?? {}, extra.mcpReq.signal))
    return server
  }

  /** Definitions of the configured names the Agent can call right now, as MCP tools. */
  private tools(record: EndpointRecord): Tool[] {
    const tools = this.ctx.get('tools')
    if (tools === undefined) return []
    const listed: Tool[] = []
    for (const name of record.tools) {
      const definition = this.definition(tools, name, record.agent)
      if (definition === undefined) continue
      // The registration's JSON Schema is the tool's own contract; MCP carries it unchanged.
      listed.push({ name: definition.name, description: definition.description, inputSchema: definition.parameters as Tool['inputSchema'] })
    }
    return listed
  }

  private definition(tools: ToolsService, name: string, agent: Agent): ToolDefinition | undefined {
    try {
      return tools.get(name, agent)
    } catch (error: unknown) {
      // A name with several definitions in this scope cannot be addressed; listing it would break every call.
      this.options.warn(`harness mcp: tool ${name} is ambiguous for this Session`, error)
      return undefined
    }
  }

  private async call(record: EndpointRecord, name: string, args: Record<string, unknown>, signal: AbortSignal): Promise<CallToolResult> {
    const tools = this.ctx.get('tools')
    if (tools === undefined) return { content: [{ type: 'text', text: 'The Host has no tool registry.' }], isError: true }
    if (!record.tools.includes(name)) return { content: [{ type: 'text', text: `unknown tool ${JSON.stringify(name)}` }], isError: true }
    if (this.definition(tools, name, record.agent) === undefined) return { content: [{ type: 'text', text: `unknown tool ${JSON.stringify(name)}` }], isError: true }
    try {
      const batch = await tools.execute({
        calls: [{
          type: 'tool-call',
          id: brandString<ToolCallId>(`mcp-${randomUUID()}`),
          name,
          arguments: JSON.stringify(args),
        }],
        agent: record.agent,
        signal,
      })
      const outcome = batch.results[0]
      if (outcome === undefined) return { content: [{ type: 'text', text: 'The tool registry settled without a result.' }], isError: true }
      return callResult(outcome.result.content, outcome.result.isError)
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : String(error)
      return { content: [{ type: 'text', text: `The tool call failed: ${message}` }], isError: true }
    }
  }
}
