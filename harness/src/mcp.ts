/**
 * Loopback MCP endpoint that offers selected Host tools to one engine conversation.
 *
 * An engine runs its own toolset, so the Session's plugin tools are unreachable from it. Each
 * conversation receives the address of this endpoint, whose bearer token names the Agent the
 * calls run for: a tool call lands in the Session the engine is answering, not in a helper Agent.
 * @module
 */

import { randomBytes } from 'node:crypto'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { beginTool, toolCall } from './native-tools.ts'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { ContentBlock } from '@deepseek-ai/dsh-llm'
import type { ToolDefinition, ToolsService, ToolBatchResult } from '@deepseek-ai/dsh-tools'
import { NodeStreamableHTTPServerTransport } from '@modelcontextprotocol/node'
import { Server as McpServer, type CallToolResult, type Tool } from '@modelcontextprotocol/server'

/** Settings one bridge instance runs with. */
export interface HarnessMcpOptions {
  /** Candidate tool names; a name no tool registers for the Agent is skipped at listing time. */
  readonly tools: readonly string[] | undefined
  /**
   * Per-Agent visibility filter, applied on top of `tools` both when listing and when calling.
   * A throw counts as invisible. Absent keeps every allowlisted tool visible.
   */
  readonly visible?: (agent: Agent, name: string) => boolean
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
  readonly tools: readonly string[] | undefined
  readonly servers: Set<McpServer>
  readonly endpoint: HarnessMcpEndpoint
  readonly abort: AbortController
  closed: boolean
}

const MCP_PATH = '/mcp'
const SERVER_NAME = 'dsh_harness'

const INSTRUCTIONS = 'Use tools/list to discover tools available to this DSH session. Session permissions and approvals apply.'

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
async function callResult(ctx: Context, agent: Agent, content: readonly ContentBlock[], isError: boolean, signal: AbortSignal): Promise<CallToolResult> {
  const blocks = await Promise.all(content.map(async block => {
    if (block.type === 'text') return { type: 'text' as const, text: block.text }
    if (block.type === 'image' && !block.offloaded) {
      const attachments = ctx.get('attachments')
      const selection = agent.model.current()
      if (attachments?.readImageRequest && selection) {
        try {
          const target = ctx.llm.imageRequestTarget(selection.provider, selection.model, block.attachment)
          const image = await attachments.readImageRequest(block.attachment, target, signal)
          return { type: 'image' as const, data: Buffer.from(image.data).toString('base64'), mimeType: image.mediaType }
        } catch { signal.throwIfAborted() }
      }
    }
    return { type: 'text' as const, text: JSON.stringify(block) }
  }))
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
    const record: EndpointRecord = { token, agent, tools: this.options.tools, servers: new Set(), endpoint, abort: new AbortController(), closed: false }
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
    record.abort.abort()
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
    return tools.getAll(record.agent)
      .filter(({ name }) => this.visible(record, name))
      .map(({ name, description, parameters }) => ({ name, description, inputSchema: parameters as Tool['inputSchema'] }))
  }

  /** Whether the allowlist and the Agent's capability filter both admit one tool; a throwing filter hides it. */
  private visible(record: EndpointRecord, name: string): boolean {
    if (record.tools !== undefined && !record.tools.includes(name)) return false
    const visible = this.options.visible
    if (visible === undefined) return true
    try {
      return visible(record.agent, name) === true
    } catch (error: unknown) {
      this.options.warn(`harness mcp: visibility check for tool ${name} failed`, error)
      return false
    }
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
    if (record.closed || !this.visible(record, name)
      || this.definition(tools, name, record.agent) === undefined) {
      return { content: [{ type: 'text', text: `unknown tool ${JSON.stringify(name)}` }], isError: true }
    }
    try {
      const combined = AbortSignal.any([signal, record.abort.signal])
      combined.throwIfAborted()
      const call = toolCall(name, args)
      const finish = beginTool(record.agent.session, call)
      let batch: ToolBatchResult | undefined
      try {
        batch = await tools.execute({ calls: [call], agent: record.agent, signal: combined })
      } finally {
        finish?.(batch?.results[0]?.result)
      }
      const outcome = batch.results[0]
      if (outcome === undefined) return { content: [{ type: 'text', text: 'The tool registry settled without a result.' }], isError: true }
      const content = [...outcome.result.content, ...batch.additionalContexts.flatMap(message => message.content)]
      return await callResult(this.ctx, record.agent, content, outcome.result.isError, combined)
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : String(error)
      return { content: [{ type: 'text', text: `The tool call failed: ${message}` }], isError: true }
    }
  }
}
