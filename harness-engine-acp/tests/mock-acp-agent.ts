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
 * containing `hang` streams one tool call and narration, then waits for `session/cancel` (a prompt also containing
 * `ignore` never answers that cancel, so the client's grace timer decides); `hang-tool-done` finishes its tool first
 * and streams narration after it before waiting for `session/cancel`. A prompt of `truncated` streams prose and
 * settles with stop reason `max_tokens`. A prompt of `narrative` replays a real ZCode turn shape: a thought,
 * narration around tool calls, a messageId boundary, a failing tool, and the trailing summary. Settlement faults:
 * `fail-stop` streams a thought and narration, then stops with `max_turn_requests`; `prompt-error` streams the same
 * and fails the request; `die` streams the same and exits without answering. Every answer reports the turn number,
 * the session history, and the model and effort that the client set through configuration options or the
 * `-m` / `--reasoning-effort` arguments.
 *
 * Not a spec: the tests launch it with `process.execPath`, which strips its types.
 * @module
 */

import { randomUUID } from 'node:crypto'
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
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
  type SessionUpdate,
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
interface CatalogSnapshot {
  readonly initial: readonly { readonly value: string; readonly name?: string }[]
  readonly models: readonly { readonly value: string; readonly name?: string }[]
  readonly thoughts?: Readonly<Record<string, readonly string[]>>
  readonly defaultThoughts?: readonly string[]
}
const catalogFile = process.env.MOCK_MODEL_CATALOG_FILE
const readCatalog = (): CatalogSnapshot | undefined => {
  if (catalogFile === undefined) return undefined
  try {
    const parsed: unknown = JSON.parse(readFileSync(catalogFile, 'utf8'))
    if (typeof parsed !== 'object' || parsed === null) return undefined
    const raw = parsed as Record<string, unknown>
    return Array.isArray(raw.initial) && Array.isArray(raw.models) ? parsed as CatalogSnapshot : undefined
  } catch { return undefined }
}
const catalog = readCatalog()
appendFileSync(join(stateDir, 'catalog-ready.log'), `${process.pid} ${catalog === undefined ? 'none' : catalog.models.map(entry => entry.value).join(',')}\n`)
const catalogModels = catalog?.models ?? []
const catalogInitial = catalog?.initial ?? []
const modelValues = catalog !== undefined ? catalogModels.map(entry => entry.value) : (envList('MOCK_MODELS') ?? (variantMode ? ['m1-low', 'm1-high'] : ['m1', 'm1-high']))
const initialModel = catalog !== undefined
  ? catalogInitial[0]?.value ?? catalogModels[0]?.value
  : argValue('-m') ?? process.env.MOCK_INITIAL_MODEL ?? (modelValues.includes('m1') ? 'm1' : modelValues[0])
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
  if (catalog !== undefined) {
    // ZCode-style adapter: session/new advertises only an initial subset; after the session is materialized the
    // model selector expands to the full directory, and the thought options follow the selected model.
    const listed = options._materialized === '1' ? catalogModels : catalogInitial
    const currentModel = options.model ?? listed[0]?.value ?? ''
    const dynamicThoughtId = process.env.MOCK_EFFORT_OPTION ?? 'thought'
    const levels = catalog.thoughts?.[currentModel] ?? catalog.defaultThoughts ?? []
    const result: SessionConfigOption[] = [{
      id: 'model', name: 'Model', category: 'model', type: 'select', currentValue: currentModel,
      options: listed.map(entry => ({ value: entry.value, name: entry.name ?? entry.value })),
    }]
    if (levels.length > 0) {
      const currentThought = options.thought !== undefined && levels.includes(options.thought) ? options.thought : levels[levels.length - 1]!
      result.push({ id: dynamicThoughtId, name: 'Thought Level', category: 'thought_level', type: 'select', currentValue: currentThought, options: levels.map(value => ({ value, name: value })) })
    }
    return result
  }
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

const wireHome = process.env.MOCK_WIRE_HOME
let wireTurnSeq = 0
const wireFile = (sessionId: string): string | undefined =>
  wireHome === undefined ? undefined : join(wireHome, 'sessions', 'wd_mock', sessionId, 'agents', 'main', 'wire.jsonl')
const appendWire = (file: string, value: unknown): void => {
  mkdirSync(dirname(file), { recursive: true })
  appendFileSync(file, JSON.stringify(value) + '\n')
}

const historyFile = (sessionId: string): string => join(stateDir, `${sessionId}.json`)
const readHistory = (sessionId: string): string[] => existsSync(historyFile(sessionId))
  ? JSON.parse(readFileSync(historyFile(sessionId), 'utf8')) as string[]
  : []

function requireAuth(): void {
  if (!authenticated) throw RequestError.authRequired()
}

let resolveCancel: (() => void) | undefined
/** Set by a `hang` prompt that ignores `session/cancel` until the client's grace timer closes the process. */
let ignoreCancel = false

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
    const compactWire = wireFile(sessionId)
    if (compactWire !== undefined) {
      appendWire(compactWire, { type: 'token_counting.rebased', tokens: 4321, length: 9, measured: false, time: Date.now() })
    }
  }
  if (text === 'zcode-total' || text === 'minimax-total') {
    await client.notify(methods.client.session.update, {
      sessionId,
      update: text === 'zcode-total'
        ? { sessionUpdate: 'usage_update', used: 187_500, size: 1_000_000 }
        : { sessionUpdate: 'usage_update', used: 91_234, size: 400_000 },
    })
  }
  if (text === 'usage-zero-size') {
    await client.notify(methods.client.session.update, {
      sessionId, update: { sessionUpdate: 'usage_update', used: 64_000, size: 0 },
    })
  }
  if (text === 'truncated') {
    // Two streamed increments of one answer, then the turn settles truncated: the open run is the answer.
    const truncUpdate = (update: Record<string, unknown>): Promise<unknown> =>
      client.notify(methods.client.session.update, { sessionId, update: update as SessionUpdate })
    await truncUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '写到一半的' } })
    await truncUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '回答被截断' } })
    return 'max_tokens'
  }
  if (text === 'narrative') {
    const narrate = (update: Record<string, unknown>): Promise<unknown> =>
      client.notify(methods.client.session.update, { sessionId, update: update as SessionUpdate })
    // Real ZCode turn shape: a thought, narration before each tool call, a messageId boundary that starts a
    // new message without a tool between, a failing tool, and the trailing summary the turn settles with.
    await narrate({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: '我想先看看文件' } })
    await narrate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '我先查看一下目录结构。' } })
    await narrate({ sessionUpdate: 'tool_call', toolCallId: 'narr-list', title: 'List files', kind: 'read', status: 'in_progress', name: 'list_files', rawInput: { path: '.' } })
    await narrate({ sessionUpdate: 'tool_call_update', toolCallId: 'narr-list', status: 'completed', content: [{ type: 'content', content: { type: 'text', text: 'a.ts\nb.ts\nc.ts' } }] })
    await narrate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '目录里有 3 个文件。' }, messageId: 'm1' })
    await narrate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '接下来检查配置。' }, messageId: 'm2' })
    await narrate({ sessionUpdate: 'tool_call', toolCallId: 'narr-config', title: 'Read config', kind: 'read', status: 'in_progress', name: 'read_file', rawInput: { path: 'config.json' } })
    await narrate({ sessionUpdate: 'tool_call_update', toolCallId: 'narr-config', status: 'failed', content: [{ type: 'content', content: { type: 'text', text: 'ENOENT: config.json' } }], rawOutput: { exitCode: 1 } })
    await narrate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '读取失败，我总结一下：配置缺失。' } })
    return 'end_turn'
  }
  if (text === 'fail-stop' || text === 'prompt-error' || text === 'die') {
    // A thought and an open narration run, then a failed turn without any further protocol interrupt.
    const faultUpdate = (update: Record<string, unknown>): Promise<unknown> =>
      client.notify(methods.client.session.update, { sessionId, update: update as SessionUpdate })
    await faultUpdate({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: '失败前的思考' } })
    await faultUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '失败前的旁白' } })
    if (text === 'fail-stop') return 'max_turn_requests'
    if (text === 'prompt-error') throw RequestError.internalError(undefined, 'mock prompt failure')
    // The agent exits without answering its prompt, after the notifications were flushed to the pipe.
    setTimeout(() => { process.exit(0) }, 30)
    return await new Promise<string>(() => {})
  }
  if (text === 'tool-details') {
    const toolUpdate = (update: Record<string, unknown>): Promise<unknown> =>
      client.notify(methods.client.session.update, { sessionId, update: update as SessionUpdate })
    // Read: rawInput only on tool_call; text, an image placeholder, rawOutput, and locations arrive in later updates.
    await toolUpdate({ sessionUpdate: 'tool_call', toolCallId: 'det-read', title: 'Read src/app.ts', kind: 'read', status: 'pending', name: 'read_file', rawInput: { path: 'src/app.ts' }, locations: [{ path: 'src/app.ts', line: 3 }] })
    await toolUpdate({ sessionUpdate: 'tool_call_update', toolCallId: 'det-read', status: 'in_progress', content: [{ type: 'content', content: { type: 'text', text: 'const a = 1' } }, { type: 'content', content: { type: 'image', data: 'aGVsbG8=', mimeType: 'image/png' } }] })
    await toolUpdate({ sessionUpdate: 'tool_call_update', toolCallId: 'det-read', rawOutput: { lines: 12, text: 'const a = 1' }, locations: [{ path: 'src/app.ts', line: 3 }, { path: 'src/index.ts', line: 1 }] })
    await toolUpdate({ sessionUpdate: 'tool_call_update', toolCallId: 'det-read', status: 'completed' })
    // Late updates after a terminal status are ignored for the rest of the turn: no downgrade, no replacement snapshot.
    await toolUpdate({ sessionUpdate: 'tool_call_update', toolCallId: 'det-read', status: 'in_progress', rawOutput: { lines: 999, text: 'late output' }, content: [{ type: 'content', content: { type: 'text', text: 'late output' } }] })
    await toolUpdate({ sessionUpdate: 'tool_call_update', toolCallId: 'det-read', rawOutput: { lines: 1000 } })
    // Edit: diffs replace content; an omitted oldText is a new file.
    await toolUpdate({ sessionUpdate: 'tool_call', toolCallId: 'det-edit', title: 'Edit src/app.ts', kind: 'edit', status: 'in_progress', name: 'apply_patch', rawInput: { patch: 'const a = 1 -> const a = 2' }, locations: [{ path: 'src/app.ts', line: 1 }] })
    await toolUpdate({ sessionUpdate: 'tool_call_update', toolCallId: 'det-edit', status: 'in_progress', content: [{ type: 'diff', path: 'src/app.ts', oldText: 'const a = 1', newText: 'const a = 2' }, { type: 'diff', path: 'src/new.ts', newText: 'export {}\n' }] })
    await toolUpdate({ sessionUpdate: 'tool_call_update', toolCallId: 'det-edit', status: 'completed' })
    // Terminal: only the terminal id is recorded; output is never fabricated; the exit code is explicit in rawOutput.
    await toolUpdate({ sessionUpdate: 'tool_call', toolCallId: 'det-term', title: 'Run tests', kind: 'execute', status: 'in_progress', name: 'run_tests', rawInput: { command: 'npm test' }, content: [{ type: 'terminal', terminalId: 'term-42' }] })
    await toolUpdate({ sessionUpdate: 'tool_call_update', toolCallId: 'det-term', status: 'completed', rawOutput: { exit_code: 0 } })
    // Failed: the first output line is the error summary; rawOutput carries the numeric exit code.
    await toolUpdate({ sessionUpdate: 'tool_call', toolCallId: 'det-fail', title: 'Run build', kind: 'execute', status: 'in_progress', name: 'run_build', rawInput: { command: 'npm run build' } })
    await toolUpdate({ sessionUpdate: 'tool_call_update', toolCallId: 'det-fail', status: 'failed', content: [{ type: 'content', content: { type: 'text', text: 'Build failed: missing module\n    at src/app.ts:1:1' } }], rawOutput: { exitCode: 2, stderr: 'Build failed: missing module' } })
    // Repeated terminal and downgrading late updates for a failed call are ignored as well.
    await toolUpdate({ sessionUpdate: 'tool_call_update', toolCallId: 'det-fail', status: 'in_progress', rawOutput: { exitCode: 0 }, content: [{ type: 'content', content: { type: 'text', text: 'late success' } }] })
    await toolUpdate({ sessionUpdate: 'tool_call_update', toolCallId: 'det-fail', status: 'failed', title: 'Run build again' })
    await toolUpdate({ sessionUpdate: 'tool_call', toolCallId: 'det-fail', title: 'Run build again', kind: 'execute', status: 'in_progress', name: 'run_build', rawInput: { command: 'late' } })
    // Two calls interleave updates; each result keeps its own facts.
    await toolUpdate({ sessionUpdate: 'tool_call', toolCallId: 'det-a', title: 'Check A', kind: 'search', status: 'in_progress', name: 'search_a', rawInput: { q: 'alpha' } })
    await toolUpdate({ sessionUpdate: 'tool_call', toolCallId: 'det-b', title: 'Check B', kind: 'search', status: 'in_progress', name: 'search_b', rawInput: { q: 'beta' } })
    await toolUpdate({ sessionUpdate: 'tool_call_update', toolCallId: 'det-a', rawOutput: { hits: 2 } })
    await toolUpdate({ sessionUpdate: 'tool_call_update', toolCallId: 'det-b', status: 'completed', content: [{ type: 'content', content: { type: 'text', text: 'B found' } }] })
    await toolUpdate({ sessionUpdate: 'tool_call_update', toolCallId: 'det-a', status: 'completed', content: [{ type: 'content', content: { type: 'text', text: 'A found' } }] })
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
  if (text === 'usage' || text === 'compacted' || text === 'usage-200k' || text === 'compacted-200k') {
    const used = text.startsWith('usage') ? 48000 : 8000
    const size = text.endsWith('-200k') ? 200_000 : 96_000
    await client.notify(methods.client.session.update, {
      sessionId, update: { sessionUpdate: 'usage_update', used, size },
    })
  }
  if (text === 'hang-tool-done') {
    // A tool that already finished, narration after it, then a cancel before the next tool or answer.
    const doneUpdate = (update: Record<string, unknown>): Promise<unknown> =>
      client.notify(methods.client.session.update, { sessionId, update: update as SessionUpdate })
    await doneUpdate({ sessionUpdate: 'tool_call', toolCallId: 'finished', title: 'Finished tool', kind: 'execute', status: 'in_progress' })
    await doneUpdate({ sessionUpdate: 'tool_call_update', toolCallId: 'finished', status: 'completed', rawOutput: { exitCode: 0 } })
    ignoreCancel = false
    const cancelled = new Promise<void>((resolve) => { resolveCancel = resolve })
    await doneUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '工具已完成，正在整理结果…' } })
    await cancelled
    return 'cancelled'
  }
  if (text.includes('hang')) {
    await client.notify(methods.client.session.update, {
      sessionId,
      update: { sessionUpdate: 'tool_call', toolCallId: 'shell', title: 'Shell', kind: 'execute', status: 'in_progress' },
    })
    // Register the cancel waiter before the narration is written, so a cancel racing the tool announcement is never lost.
    ignoreCancel = text.includes('ignore')
    const cancelled = new Promise<void>((resolve) => { resolveCancel = resolve })
    await client.notify(methods.client.session.update, {
      sessionId,
      update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '正在运行命令，等待取消…' } },
    })
    // Narration is on the wire now; a test that closes the conversation instead of cancelling waits for this marker.
    writeFileSync(join(stateDir, 'hanging.log'), `${process.pid}\n`)
    await cancelled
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
  .onRequest(methods.agent.session.new, async ({ params }) => {
    requireAuth()
    writeFileSync(join(stateDir, 'mcp.json'), JSON.stringify(params.mcpServers ?? []))
    const sessionId = randomUUID()
    writeFileSync(historyFile(sessionId), '[]')
    const wire = wireFile(sessionId)
    if (wire !== undefined) {
      appendWire(wire, { type: 'context.append_loop_event', time: 1_000, event: { type: 'step.begin', uuid: 'prior-step', turnId: '0', step: 1 } })
      appendWire(wire, { type: 'context.append_loop_event', time: 1_500, event: { type: 'step.end', uuid: 'prior-step', usage: { inputOther: 999, output: 99, inputCacheRead: 9999, inputCacheCreation: 0 }, llmFirstTokenLatencyMs: 500 } })
    }
    if (process.env.MOCK_MODES === 'config') {
      configOptions.push({
        id: 'session-type', name: '模式', category: 'mode', type: 'select' as const, currentValue: 'ask',
        options: [{ group: 'work', name: '模式', options: [{ value: 'ask', name: '问答' }, { value: 'plan', name: '计划' }] }],
      })
    }
    const modes = { currentModeId: 'ask', availableModes: [{ id: 'ask', name: '问答' }, { id: 'plan', name: '计划' }] }
    const models = sessionModels()
    const delay = Number(process.env.MOCK_START_DELAY_MS ?? 0)
    if (Number.isFinite(delay) && delay > 0) await new Promise(resolve => setTimeout(resolve, delay))
    return { sessionId, configOptions: currentConfigOptions(), ...process.env.MOCK_MODES === '1' ? { modes } : {}, ...models === undefined ? {} : { models } }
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
    const value = 'value' in params && typeof params.value === 'string' ? params.value : undefined
    const dynamicEffortId = catalog !== undefined ? process.env.MOCK_EFFORT_OPTION ?? 'thought' : effortOptionId
    if (catalog !== undefined && value !== undefined) {
      if (params.configId === 'model' && !catalogModels.some(entry => entry.value === value) && !catalogInitial.some(entry => entry.value === value)) {
        throw RequestError.invalidParams(undefined, `unknown model ${value}`)
      }
      if (params.configId === (process.env.MOCK_EFFORT_OPTION ?? 'thought')) {
        const currentModel = options.model ?? ''
        const levels = catalog.thoughts?.[currentModel] ?? catalog.defaultThoughts ?? []
        if (!levels.includes(value)) throw RequestError.invalidParams(undefined, `thought level ${value} is not advertised for ${currentModel}`)
      }
    }
    if (value !== undefined) options[params.configId] = value
    if (catalog !== undefined && params.configId === 'model' && value !== undefined) {
      options._materialized = '1'
      delete options.thought
      delete options.effort
    }
    if (dynamicEffortId !== undefined && params.configId === dynamicEffortId && value !== undefined) options.effort = value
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
    if (text === 'busy-once'
      && readFileSync(join(stateDir, 'prompts.log'), 'utf8').split('\n').filter(line => line === JSON.stringify(text)).length === 1) {
      throw RequestError.invalidParams(undefined, 'Invalid request: another turn is already in progress')
    }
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
    const wire = wireFile(params.sessionId)
    if (wire !== undefined && text === 'wire-live') {
      const seq = ++wireTurnSeq
      const now = Date.now()
      appendWire(wire, { type: 'token_counting.measured', tokens: 18_000, length: 3, time: now })
      appendWire(wire, { type: 'context.append_loop_event', time: now, event: { type: 'step.begin', uuid: `w${seq}-1`, turnId: String(seq - 1), step: 1 } })
      setTimeout(() => {
        appendWire(wire, { type: 'context.append_loop_event', time: now + 60, event: { type: 'step.end', uuid: `w${seq}-1`, usage: { inputOther: 120, output: 40, inputCacheRead: 18_000, inputCacheCreation: 100 }, llmFirstTokenLatencyMs: 40 } })
      }, 40).unref()
      setTimeout(() => {
        appendWire(wire, { type: 'token_counting.measured', tokens: 24_500, length: 6, time: now + 90 })
        appendWire(wire, { type: 'context.append_loop_event', time: now + 95, event: { type: 'step.begin', uuid: `w${seq}-2`, turnId: String(seq - 1), step: 2 } })
        appendWire(wire, { type: 'context.append_loop_event', time: now + 150, event: { type: 'step.end', uuid: `w${seq}-2`, usage: { inputOther: 200, output: 50, inputCacheRead: 24_500, inputCacheCreation: 0 }, llmFirstTokenLatencyMs: 30 } })
      }, 90).unref()
      await new Promise(resolve => setTimeout(resolve, 1500))
      return { stopReason: await prompt(params.sessionId, text, client) as 'end_turn' }
    }
    if (wire !== undefined && text === 'wire-record-live') {
      const seq = ++wireTurnSeq
      const now = Date.now()
      appendWire(wire, { type: 'context.append_loop_event', time: now, event: { type: 'step.begin', uuid: `r${seq}-1`, turnId: String(seq - 1), step: 1 } })
      appendWire(wire, {
        type: 'usage.record', agentId: 'main', usageScope: 'turn', time: now + 30,
        usage: { inputOther: 130, output: 45, inputCacheRead: 12_000, inputCacheCreation: 50 },
      })
      setTimeout(() => {
        appendWire(wire, { type: 'context.append_loop_event', time: now + 950, event: { type: 'step.end', uuid: `r${seq}-1`, finishReason: 'tool_use', llmFirstTokenLatencyMs: 80 } })
      }, 900).unref()
      await new Promise(resolve => setTimeout(resolve, 1000))
      return { stopReason: await prompt(params.sessionId, text, client) as 'end_turn' }
    }
    if (wire !== undefined) {
      const seq = ++wireTurnSeq
      const base = Date.now() - 500
      appendWire(wire, { type: 'context.append_loop_event', time: base, event: { type: 'step.begin', uuid: `s${seq}-1`, turnId: String(seq - 1), step: 1 } })
      appendWire(wire, { type: 'context.append_loop_event', time: base + 200, event: { type: 'step.end', uuid: `s${seq}-1`, usage: { inputOther: 100, output: 40, inputCacheRead: 1000, inputCacheCreation: 20 }, llmFirstTokenLatencyMs: 120 } })
      appendWire(wire, { type: 'context.append_loop_event', time: base + 250, event: { type: 'step.begin', uuid: `s${seq}-2`, turnId: String(seq - 1), step: 2 } })
      const trailing = JSON.stringify({ type: 'context.append_loop_event', time: base + 600, event: { type: 'step.end', uuid: `s${seq}-2`, usage: { inputOther: 150, output: 60, inputCacheRead: 1100, inputCacheCreation: 0 }, llmFirstTokenLatencyMs: 150 } }) + '\n'
      setTimeout(() => { appendFileSync(wire, trailing.slice(0, 30)) }, 80).unref()
      setTimeout(() => { appendFileSync(wire, trailing.slice(30)) }, 160).unref()
      return { stopReason: await prompt(params.sessionId, `${text}${note}`, client) as 'end_turn' | 'cancelled' | 'max_turn_requests' }
    }
    const zcodeCumulative = { inputTokens: 8100, outputTokens: 30949, totalTokens: 3_201_725, cachedReadTokens: 3_162_676, cachedWriteTokens: 0 }
    const minimaxCumulative = { inputTokens: 9000, outputTokens: 1200, totalTokens: 602_200, cachedReadTokens: 592_000 }
    return {
      stopReason: await prompt(params.sessionId, `${text}${note}`, client) as 'end_turn' | 'cancelled' | 'max_turn_requests',
      ...text === 'plan' ? { usage } : {},
      ...text === 'zcode-total' ? { usage: zcodeCumulative, _meta: { zcode: { usage: { modelRequestCount: 25 } } } } : {},
      ...text === 'minimax-total' ? { usage: minimaxCumulative, _meta: { 'minimax-code/turn': { turnId: 't1', runId: 'acp_t1', durationMs: 1000 } } } : {},
      ...text === 'window-overflow-usage' ? { usage: { inputTokens: 7040, outputTokens: 4036, totalTokens: 3_175_428, cachedReadTokens: 3_164_352 } } : {},
    }
  })
  .onNotification(methods.agent.session.cancel, () => {
    if (!ignoreCancel) resolveCancel?.()
    return Promise.resolve()
  })
  .connect(ndJsonStream(
    Writable.toWeb(process.stdout) as WritableStream<Uint8Array>,
    Readable.toWeb(process.stdin) as ReadableStream<Uint8Array>,
  ))

process.stdin.on('end', () => { process.exit(0) })
