/**
 * A scripted ACP agent run as a subprocess for the keyless harness ACP engine tests. It keeps each session's prompt
 * history in `MOCK_STATE_DIR/<sessionId>.json`, so a later process can resume or load it, and records every process
 * start in `MOCK_STATE_DIR/starts.log`. Scripting through the environment:
 *
 * - `MOCK_STATE_DIR` — required directory for session history and process starts.
 * - `MOCK_CAPABILITIES` — `resume` (default), `load`, or `none`: the session resumption it advertises.
 * - `MOCK_AUTH_METHOD` — when set, session requests fail with `auth_required` until `authenticate` names this method.
 * - `MOCK_MODELS`, `MOCK_EFFORTS` — advertised select values; `MOCK_NO_MODEL_OPTION` drops the model selector.
 * - `MOCK_MODEL_ECHO`, `MOCK_EFFORT_ECHO`, `MOCK_SET_EMPTY`, `MOCK_MODEL_RESET_ON_EFFORT`, `MOCK_RESUME_CONFIG` — receipt fault injection.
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
  type SessionConfigOption,
  type RequestPermissionResponse,
} from '@agentclientprotocol/sdk'

const stateArg = process.argv.indexOf('--mock-state')
const stateDir = stateArg < 0 ? process.env.MOCK_STATE_DIR : process.argv[stateArg + 1]
if (stateDir === undefined) throw new Error('MOCK_STATE_DIR is required')
const capabilities = process.env.MOCK_CAPABILITIES ?? 'resume'
const authMethod = process.env.MOCK_AUTH_METHOD
let authenticated = authMethod === undefined

appendFileSync(join(stateDir, 'starts.log'), `${process.pid} ${process.argv.slice(2).join(' ')}\n`)

const argValue = (flag: string): string | undefined => {
  const at = process.argv.indexOf(flag)
  return at === -1 ? undefined : process.argv[at + 1]
}
const envList = (name: string): string[] | undefined => process.env[name]?.split(',').map(value => value.trim()).filter(Boolean)
const variantMode = process.env.MOCK_VARIANTS === '1'
const modelValues = envList('MOCK_MODELS') ?? (variantMode ? ['m1-low', 'm1-high'] : ['m1', 'm1-high'])
const initialModel = argValue('-m') ?? process.env.MOCK_INITIAL_MODEL ?? (modelValues.includes('m1') ? 'm1' : modelValues[0])
const effortValues = envList('MOCK_EFFORTS')
const effortOptionId = effortValues === undefined ? undefined : process.env.MOCK_EFFORT_OPTION ?? 'thought_level'
const initialEffort = effortValues === undefined ? undefined : argValue('--reasoning-effort') ?? process.env.MOCK_INITIAL_EFFORT ?? effortValues[0]
const options: Record<string, string | undefined> = { model: initialModel, effort: argValue('--reasoning-effort') ?? initialEffort }
const configOptions: SessionConfigOption[] = []
if (process.env.MOCK_NO_MODEL_OPTION !== '1') {
  configOptions.push({
    id: 'model', name: 'Model', category: 'model', type: 'select', currentValue: initialModel!,
    options: modelValues.map(value => ({ value, name: value })),
  })
}
if (effortValues !== undefined && effortOptionId !== undefined) {
  configOptions.push({
    id: effortOptionId, name: 'Effort', category: 'thought_level', type: 'select', currentValue: initialEffort!,
    options: effortValues.map(value => ({ value, name: value })),
  })
}
function currentConfigOptions(): SessionConfigOption[] {
  return configOptions.map(option => option.type === 'select'
    ? { ...option, currentValue: options[option.id] ?? option.currentValue }
    : option)
}
function resumedConfigOptions(): SessionConfigOption[] {
  const current = currentConfigOptions()
  if (process.env.MOCK_RESUME_CONFIG === 'empty') return []
  if (process.env.MOCK_RESUME_CONFIG === 'missing-model') return current.filter(option => option.id !== 'model')
  return current
}

const modelsFile = process.env.MOCK_ACP_MODELS_FILE
const sessionModels = (): unknown => {
  if (modelsFile === undefined) return undefined
  try { return JSON.parse(readFileSync(modelsFile, 'utf8')) } catch { return undefined }
}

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
  if (text === 'ask-user' || text === 'invalid-form') {
    const result = await client.request(methods.client.elicitation.create, {
      sessionId, mode: 'form', message: '选择',
      requestedSchema: { type: 'object', properties: {
        color: { type: 'string', enum: ['红', '绿'] },
        count: { type: 'integer', minimum: text === 'ask-user' ? 2 : 4 },
      }, required: ['color', 'count'] },
    })
    suffix = ' ' + JSON.stringify(result)
  }
  if (text === 'plan') {
    await client.notify(methods.client.session.update, {
      sessionId, update: { sessionUpdate: 'plan', entries: [{ content: '整理代码', priority: 'medium', status: 'in_progress' }] },
    })
    await client.notify(methods.client.session.update, {
      sessionId, update: { sessionUpdate: 'available_commands_update', availableCommands: [{ name: 'compact', description: '压缩上下文' }] },
    })
    await client.notify(methods.client.session.update, {
      sessionId, update: { sessionUpdate: 'usage_update', used: 2000, size: 8000, cost: { amount: 0.25, currency: 'USD' } },
    })
  }
  if (text === '/compact') {
    await client.notify(methods.client.session.update, {
      sessionId, update: { sessionUpdate: 'usage_update', used: 300, size: 8000 },
    })
  }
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
    if (process.env.MOCK_MODES === 'config') {
      configOptions.push({
        id: 'session-type', name: '模式', category: 'mode', type: 'select' as const, currentValue: 'ask',
        options: [{ group: 'work', name: '模式', options: [{ value: 'ask', name: '问答' }, { value: 'plan', name: '计划' }] }],
      })
    }
    const modes = { currentModeId: 'ask', availableModes: [{ id: 'ask', name: '问答' }, { id: 'plan', name: '计划' }] }
    const models = sessionModels()
    return Promise.resolve({ sessionId, configOptions: currentConfigOptions(), ...process.env.MOCK_MODES === '1' ? { modes } : {}, ...models === undefined ? {} : { models } })
  })
  .onRequest(methods.agent.session.setMode, ({ params }) => {
    writeFileSync(join(stateDir, 'mode'), params.modeId)
    return Promise.resolve({})
  })
  .onRequest(methods.agent.session.resume, ({ params }) => {
    requireAuth()
    if (!existsSync(historyFile(params.sessionId))) throw RequestError.resourceNotFound(params.sessionId)
    const models = sessionModels()
    return Promise.resolve({ configOptions: resumedConfigOptions(), ...models === undefined ? {} : { models } })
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
    const models = sessionModels()
    return { configOptions: resumedConfigOptions(), ...models === undefined ? {} : { models } }
  })
  .onRequest(methods.agent.session.setConfigOption, ({ params }) => {
    const previous = { ...options }
    if ('value' in params && typeof params.value === 'string') options[params.configId] = params.value
    if (effortOptionId !== undefined && params.configId === effortOptionId && 'value' in params && typeof params.value === 'string') options.effort = params.value
    if (params.configId === 'session-type') writeFileSync(join(stateDir, 'mode'), String(options[params.configId]))
    if (process.env.MOCK_SET_EMPTY === '1') return Promise.resolve({ configOptions: [] })
    let response = currentConfigOptions()
    if (params.configId === 'model') {
      const fault = process.env.MOCK_MODEL_ECHO
      if (fault === 'old' && previous.model !== undefined) response = response.map(o => o.id === 'model' ? { ...o, currentValue: previous.model! } : o)
      if (fault === 'drop') response = response.filter(o => o.id !== 'model')
    }
    if (effortOptionId !== undefined && params.configId === effortOptionId) {
      const fault = process.env.MOCK_EFFORT_ECHO
      if (fault === 'old' && previous.effort !== undefined) response = response.map(o => o.id === effortOptionId ? { ...o, currentValue: previous.effort! } : o)
      if (fault === 'drop') response = response.filter(o => o.id !== effortOptionId)
      if (process.env.MOCK_MODEL_RESET_ON_EFFORT === '1') response = response.map(o => o.id === 'model' ? { ...o, currentValue: initialModel! } : o)
    }
    return Promise.resolve({ configOptions: response })
  })
  .onRequest(methods.agent.session.prompt, async ({ params, client }) => {
    const text = params.prompt.flatMap(block => block.type === 'text' ? [block.text] : []).join(' ')
    appendFileSync(join(stateDir, 'prompts.log'), JSON.stringify(text) + '\n')
    const images = params.prompt.filter(block => block.type === 'image')
    if (images.length > 0) writeFileSync(join(stateDir, 'input.json'), JSON.stringify(params.prompt))
    const note = images.length === 0
      ? ''
      : ` images=${images.length}:${images.map(block => `${block.mimeType}/${block.data.length}`).join(',')}`
    const usage = { inputTokens: 600, outputTokens: 200, cachedReadTokens: 123, cachedWriteTokens: 32, thoughtTokens: 80, totalTokens: 800 }
    if (text === 'grok-single' || text === 'grok-multi') {
      const single = text === 'grok-single'
      return {
        stopReason: await prompt(params.sessionId, text, client) as 'end_turn',
        _meta: { usage: {
          inputTokens: single ? 1200 : 2400, outputTokens: single ? 120 : 300,
          totalTokens: single ? 1320 : 2700, cachedReadTokens: single ? 200 : 400,
          cacheCreationTokens: 0, reasoningTokens: single ? 90 : 200, modelCalls: single ? 1 : 2,
        } },
      }
    }
    return {
      stopReason: await prompt(params.sessionId, `${text}${note}`, client) as 'end_turn' | 'cancelled',
      ...text === 'plan' ? { usage } : {},
    }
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
