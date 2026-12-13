/**
 * A scripted ACP agent run as a subprocess for the keyless harness ACP engine tests. It keeps each session's prompt
 * history in `MOCK_STATE_DIR/<sessionId>.json`, so a later process can resume or load it, and records every process
 * start in `MOCK_STATE_DIR/starts.log`. Scripting through the environment:
 *
 * - `MOCK_STATE_DIR` — required directory for session history and process starts.
 * - `MOCK_CAPABILITIES` — `resume` (default), `load`, or `none`: the session resumption it advertises.
 * - `MOCK_AUTH_METHOD` — when set, session requests fail with `auth_required` until `authenticate` names this method.
 *
 * A prompt containing `needs-permission` asks for permission before answering and reports the decision; a prompt
 * containing `hang` waits for `session/cancel`. Every answer reports the turn number, the session history, and the
 * model and effort that the client set through configuration options or the `-m` / `--reasoning-effort` arguments.
 *
 * Not a spec: the tests launch it with `process.execPath`, which strips its types.
 * @module
 */

import { randomUUID } from 'node:crypto'
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { Readable, Writable } from 'node:stream'
import {
  agent as createAcpAgentApp,
  methods,
  ndJsonStream,
  PROTOCOL_VERSION,
  RequestError,
  type AgentContext,
  type RequestPermissionResponse,
} from '@agentclientprotocol/sdk'

const stateDir = process.env.MOCK_STATE_DIR
if (stateDir === undefined) throw new Error('MOCK_STATE_DIR is required')
const capabilities = process.env.MOCK_CAPABILITIES ?? 'resume'
const authMethod = process.env.MOCK_AUTH_METHOD
let authenticated = authMethod === undefined

appendFileSync(join(stateDir, 'starts.log'), `${process.pid} ${process.argv.slice(2).join(' ')}\n`)

const argValue = (flag: string): string | undefined => {
  const at = process.argv.indexOf(flag)
  return at === -1 ? undefined : process.argv[at + 1]
}
const options: Record<string, string | undefined> = { model: argValue('-m'), effort: argValue('--reasoning-effort') }
const configOptions = process.env.MOCK_VARIANTS === '1' ? [{
  id: 'model', name: 'Model', type: 'select' as const, currentValue: 'm1-low',
  options: [{ value: 'm1-low', name: 'Low' }, { value: 'm1-high', name: 'High' }],
}] : []

const historyFile = (sessionId: string): string => join(stateDir, `${sessionId}.json`)
const readHistory = (sessionId: string): string[] => existsSync(historyFile(sessionId))
  ? JSON.parse(readFileSync(historyFile(sessionId), 'utf8')) as string[]
  : []

function requireAuth(): void {
  if (!authenticated) throw RequestError.authRequired()
}

let resolveCancel: (() => void) | undefined

async function prompt(sessionId: string, text: string, client: AgentContext): Promise<string> {
  const history = [...readHistory(sessionId), text]
  writeFileSync(historyFile(sessionId), JSON.stringify(history))
  let suffix = ''
  if (text.includes('needs-permission')) {
    const decision = await client.request(methods.client.session.requestPermission, {
      sessionId,
      toolCall: { toolCallId: 'write-1', title: 'Write notes.md', kind: 'edit' },
      options: process.env.MOCK_PERMANENT_ONLY === '1' ? [
        { optionId: 'always', name: 'Always allow', kind: 'allow_always' },
        { optionId: 'never', name: 'Always reject', kind: 'reject_always' },
      ] : [
        { optionId: 'yes', name: 'Allow', kind: 'allow_once' },
        { optionId: 'always', name: 'Always allow', kind: 'allow_always' },
        { optionId: 'no', name: 'Reject', kind: 'reject_once' },
      ],
    }) as RequestPermissionResponse
    suffix = decision.outcome.outcome === 'selected' ? ` permission=${decision.outcome.optionId}` : ' permission=cancelled'
  }
  await client.notify(methods.client.session.update, {
    sessionId,
    update: { sessionUpdate: 'tool_call', toolCallId: `read-${history.length}`, title: 'Read README.md', kind: 'read', status: 'in_progress' },
  })
  await client.notify(methods.client.session.update, {
    sessionId,
    update: { sessionUpdate: 'tool_call_update', toolCallId: `read-${history.length}`, status: 'completed' },
  })
  await client.notify(methods.client.session.update, {
    sessionId,
    update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'thinking' } },
  })
  if (text === 'usage' || text === 'compacted') {
    await client.notify(methods.client.session.update, {
      sessionId, update: { sessionUpdate: 'usage_update', used: text === 'usage' ? 48000 : 8000, size: 96000 },
    })
  }
  if (text.includes('hang')) {
    await client.notify(methods.client.session.update, {
      sessionId,
      update: { sessionUpdate: 'tool_call', toolCallId: 'shell', title: 'Shell', kind: 'execute', status: 'in_progress' },
    })
    await new Promise<void>((resolve) => { resolveCancel = resolve })
    return 'cancelled'
  }
  await client.notify(methods.client.session.update, {
    sessionId,
    update: {
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: `turn ${history.length}: ${history.join(' | ')} model=${options.model ?? '-'} effort=${options.effort ?? '-'}${suffix}` },
    },
  })
  return 'end_turn'
}

createAcpAgentApp({ name: 'dsh-harness-mock-acp-agent' })
  .onRequest(methods.agent.initialize, () => Promise.resolve({
    protocolVersion: PROTOCOL_VERSION,
    agentCapabilities: {
      loadSession: capabilities === 'load',
      ...capabilities === 'resume' ? { sessionCapabilities: { resume: {} } } : {},
      ...process.env.MOCK_IMAGES === '1' ? { promptCapabilities: { image: true } } : {},
    },
    authMethods: authMethod === undefined ? [] : [{ id: authMethod, name: 'Mock sign-in' }],
  }))
  .onRequest(methods.agent.authenticate, ({ params }) => {
    if (params.methodId !== authMethod) throw RequestError.invalidParams(undefined, `unknown method ${params.methodId}`)
    authenticated = true
    return Promise.resolve({})
  })
  .onRequest(methods.agent.session.new, ({ params }) => {
    requireAuth()
    writeFileSync(join(stateDir, 'mcp.json'), JSON.stringify(params.mcpServers ?? []))
    const sessionId = randomUUID()
    writeFileSync(historyFile(sessionId), '[]')
    return Promise.resolve({ sessionId, configOptions })
  })
  .onRequest(methods.agent.session.resume, ({ params }) => {
    requireAuth()
    if (!existsSync(historyFile(params.sessionId))) throw RequestError.resourceNotFound(params.sessionId)
    return Promise.resolve({ configOptions })
  })
  .onRequest(methods.agent.session.load, async ({ params, client }) => {
    requireAuth()
    if (!existsSync(historyFile(params.sessionId))) throw RequestError.resourceNotFound(params.sessionId)
    for (const text of readHistory(params.sessionId)) {
      await client.notify(methods.client.session.update, {
        sessionId: params.sessionId,
        update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `replayed ${text}` } },
      })
    }
    return {}
  })
  .onRequest(methods.agent.session.setConfigOption, ({ params }) => {
    if ('value' in params && typeof params.value === 'string') options[params.configId] = params.value
    return Promise.resolve({ configOptions: [] })
  })
  .onRequest(methods.agent.session.prompt, async ({ params, client }) => {
    const text = params.prompt.flatMap(block => block.type === 'text' ? [block.text] : []).join(' ')
    const images = params.prompt.filter(block => block.type === 'image')
    if (images.length > 0) writeFileSync(join(stateDir, 'input.json'), JSON.stringify(params.prompt))
    const note = images.length === 0
      ? ''
      : ` images=${images.length}:${images.map(block => `${block.mimeType}/${block.data.length}`).join(',')}`
    return { stopReason: await prompt(params.sessionId, `${text}${note}`, client) as 'end_turn' | 'cancelled' }
  })
  .onNotification(methods.agent.session.cancel, () => {
    resolveCancel?.()
    return Promise.resolve()
  })
  .connect(ndJsonStream(
    Writable.toWeb(process.stdout) as WritableStream<Uint8Array>,
    Readable.toWeb(process.stdin) as ReadableStream<Uint8Array>,
  ))

process.stdin.on('end', () => { process.exit(0) })
