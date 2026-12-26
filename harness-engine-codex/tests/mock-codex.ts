/**
 * Mock Codex app-server. Answers initialize, thread/start, thread/resume, and turn/start,
 * and can ask for one command approval.
 */
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs'
import { createInterface } from 'node:readline'
import { join } from 'node:path'

const state = process.env['MOCK_STATE_DIR']
if (state !== undefined) appendFileSync(join(state, 'starts.log'), `${process.argv.slice(2).join(' ')}\n`)
if (state !== undefined && process.env.CODEX_HOME) writeFileSync(join(state, 'config-dir'), process.env.CODEX_HOME)
if (process.env['MOCK_EXIT'] === '1') process.exit(1)

interface Rpc {
  id?: string | number
  method?: string
  params?: {
    threadId?: string
    expectedTurnId?: string
    input?: Array<{ type?: string, text?: string, path?: string }>
  }
  result?: { decision?: string; answers?: Record<string, { answers: string[] }>; content?: unknown; action?: string }
}

const pending = new Map<string | number, (message: Rpc) => void>()
let lastOpen = 'start'

function send(value: unknown): void {
  process.stdout.write(`${JSON.stringify(value)}\n`)
}

/** Record the parameters of the thread that serves the next turn. */
function recordThread(method: string, params: unknown): void {
  if (state !== undefined) writeFileSync(join(state, 'thread.json'), JSON.stringify({ method, params: params ?? {} }))
}

const lines = createInterface({ input: process.stdin })
lines.on('line', (line) => {
  if (line.trim().length === 0) return
  const message = JSON.parse(line) as Rpc
  if (message.id !== undefined && message.method === undefined) {
    pending.get(message.id)?.(message)
    pending.delete(message.id)
    return
  }
  if (message.method === 'initialize' && message.id !== undefined) {
    send({ jsonrpc: '2.0', id: message.id, result: {} })
    return
  }
  if (message.method === 'thread/start' && message.id !== undefined) {
    lastOpen = 'start'
    recordThread('thread/start', message.params)
    send({ jsonrpc: '2.0', id: message.id, result: { thread: { id: 'thread-1' } } })
    return
  }
  if (message.method === 'thread/resume' && message.id !== undefined) {
    if (process.env['MOCK_RESUME'] === 'fail') {
      send({ jsonrpc: '2.0', id: message.id, error: { code: -32000, message: 'thread not found' } })
      return
    }
    lastOpen = 'resume'
    recordThread('thread/resume', message.params)
    send({ jsonrpc: '2.0', id: message.id, result: { thread: { id: message.params?.threadId ?? 'thread-1' } } })
    return
  }
  if (message.method === 'turn/start' && message.id !== undefined) {
    void finishTurn(message)
  }
  if (message.method === 'turn/steer' || message.method === 'thread/compact/start') {
    if (state) writeFileSync(join(state, 'control.json'), JSON.stringify(message))
    send({ jsonrpc: '2.0', id: message.id, result: {} })
    if (message.method === 'turn/steer') {
      send({ jsonrpc: '2.0', method: 'turn/completed', params: { threadId: 'thread-1', turn: { id: 'turn-1', status: 'completed' } } })
    }
    return
  }
  if (message.method === 'turn/interrupt') {
    send({ jsonrpc: '2.0', id: message.id, result: {} })
    if (delayedStart) {
      send({ jsonrpc: '2.0', method: 'turn/completed', params: { threadId: 'thread-1', turn: { id: 'turn-1', status: 'interrupted' } } })
    }
  }
})

let delayedStart = false

async function finishTurn(message: Rpc): Promise<void> {
  const text = message.params?.input?.flatMap(item => item.text ?? []).join(' ') ?? ''
  const images = (message.params?.input ?? []).filter(item => item.type === 'localImage')
  if (state !== undefined && images.length > 0) {
    const input = message.params?.input?.map(item => item.path === undefined ? item : {
      ...item, data: readFileSync(item.path).toString('base64'),
    })
    writeFileSync(join(state, 'input.json'), JSON.stringify(input))
  }
  const threadId = message.params?.threadId ?? 'thread-1'
  let decision = ''
  if (text.includes('needs-permission')) {
    const id = 'approval-1'
    const answer = new Promise<Rpc>((resolve) => { pending.set(id, resolve) })
    send({
      jsonrpc: '2.0',
      id,
      method: 'item/commandExecution/requestApproval',
      params: { threadId, turnId: 'turn-1', command: 'rg secret' },
    })
    decision = `:${(await answer).result?.decision ?? 'missing'}`
  }
  const imageNote = images.length === 0 ? '' : `:images=${images.length}:${images.map(item => item.path?.split(/[\\/]/).pop() ?? '?').join(',')}`
  const prefix = lastOpen === 'resume' ? 'resumed' : 'fresh'
  if (text === 'spawn-agents' || text === 'finish-agents') {
    const notify = (method: string, params: object) => send({ jsonrpc: '2.0', method, params })
    const collab = { type: 'collabAgentToolCall', id: 'call', senderThreadId: threadId, status: 'completed',
      receiverThreadIds: ['child'], prompt: 'private child instructions' }
    if (text === 'spawn-agents') {
      notify('thread/started', { thread: { id: 'unrelated', parentThreadId: 'other', agentNickname: 'Other' } })
      notify('thread/started', { thread: { id: 'child', parentThreadId: threadId, agentNickname: 'Ada', agentRole: 'general-purpose', model: 'gpt-5-codex', preview: 'private child instructions', background: true } })
      notify('item/completed', { threadId, turnId: 'old', item: { ...collab, tool: 'spawnAgent', receiverThreadIds: ['stale'] } })
      notify('item/completed', { threadId, turnId: 'turn-1', item: {
        ...collab, tool: 'spawnAgent', agentsStates: { child: { status: 'running', message: 'private output' } },
      } })
      notify('thread/status/changed', { threadId: 'child', status: { type: 'active', activeFlags: ['waitingOnApproval'] } })
      notify('thread/tokenUsage/updated', { threadId: 'child', turnId: 'child-turn', tokenUsage: {
        total: { inputTokens: 120, outputTokens: 30 }, last: { inputTokens: 100, outputTokens: 30 },
      } })
      for (const method of ['item/started', 'item/completed']) {
        notify(method, { threadId, turnId: 'turn-1', item: { type: 'subAgentActivity', id: 'sub', agentThreadId: 'second',
          agentPath: '/root/review', kind: 'started' } })
      }
      notify('item/agentMessage/delta', { threadId: 'child', turnId: 'turn-1', delta: 'private output' })
    } else {
      notify('turn/completed', { threadId: 'child', turn: { id: 'turn-1', status: 'failed' } })
      notify('thread/status/changed', { threadId: 'child', status: { type: 'idle' } })
      notify('item/completed', { threadId, turnId: 'turn-1', item: {
        ...collab, tool: 'wait', receiverThreadIds: ['second'], agentsStates: { second: { status: 'completed', message: 'private' } },
      } })
    }
  }
  if (text === 'start-command' || text === 'stop-command') {
    const method = text === 'start-command' ? 'item/started' : 'item/completed'
    for (const [id, type, turnId] of [['live', 'commandExecution', 'turn-1'], ['live', 'commandExecution', 'turn-1'],
      ['file', 'fileChange', 'turn-1'], ['old', 'commandExecution', 'old']]) {
      send({ jsonrpc: '2.0', method, params: { threadId, turnId, item: { type, id, command: 'private command' } } })
    }
  }
  delayedStart = text === 'late-start'
  if (delayedStart || text === 'hang') {
    if (state !== undefined) appendFileSync(join(state, 'busy'), text)
    if (delayedStart) await new Promise(resolve => setTimeout(resolve, 250))
    send({ jsonrpc: '2.0', id: message.id, result: { turn: { id: 'turn-1', status: 'in_progress' } } })
    return
  }
  if (text === 'mixed') {
    send({ jsonrpc: '2.0', method: 'turn/completed', params: { threadId, turn: { id: 'old', status: 'failed' } } })
  }
  if (text === 'usage') {
    const report = (turnId: string, inputTokens: number) => send({
      jsonrpc: '2.0', method: 'thread/tokenUsage/updated',
      params: {
        threadId, turnId,
        tokenUsage: {
          modelContextWindow: turnId === 'old' ? 999_000 : 128_000,
          total: inputTokens === 5000 ? { inputTokens: 40_000, outputTokens: 2000 } : { inputTokens: 46_000, outputTokens: 2255 },
          last: { inputTokens, outputTokens: 255, cachedInputTokens: 2300, cacheWriteInputTokens: 100, reasoningOutputTokens: 70 },
        },
      },
    })
    report('turn-1', 5000)
    report('turn-1', 6000)
    report('old', 3000)
    report('turn-1', 10)
  }
  send({ jsonrpc: '2.0', id: message.id, result: { turn: { id: 'turn-1', status: 'in_progress' } } })
  if (text === 'mcp-approval') {
    const id = 'mcp-approval-1'
    const answer = new Promise<Rpc>(resolve => { pending.set(id, resolve) })
    send({
      jsonrpc: '2.0', id, method: 'mcpServer/elicitation/request',
      params: { threadId, turnId: 'turn-1', serverName: 'dsh', mode: 'form',
        message: 'Allow the dsh MCP server to run tool "skill"?',
        requestedSchema: { type: 'object', properties: {} },
        _meta: { codex_approval_kind: 'mcp_tool_call', tool_title: 'Load skill' } },
    })
    const result = (await answer).result
    decision = ':' + result?.action + ':' + JSON.stringify(result?.content)
  }
  if (text === 'ask-user' || text === 'ask-form') {
    const form = text === 'ask-form'
    const id = 'ask-1'
    const answer = new Promise<Rpc>(resolve => { pending.set(id, resolve) })
    const question = form ? {
      mode: 'form', message: '设置',
      requestedSchema: { type: 'object', properties: { count: { type: 'integer', minimum: 1 } }, required: ['count'] },
    } : { questions: [{ id: 'color', question: '颜色？', options: [{ label: '红' }, { label: '绿' }] }] }
    send({
      jsonrpc: '2.0', id, method: form ? 'mcpServer/elicitation/request' : 'item/tool/requestUserInput',
      params: { threadId, turnId: 'turn-1', ...question },
    })
    const result = (await answer).result
    decision = form ? ':' + result?.action + ':' + JSON.stringify(result?.content) : ':' + result?.answers?.color?.answers.join(',')
    send({ jsonrpc: '2.0', method: 'turn/plan/updated', params: { threadId, turnId: 'turn-1', plan: [{ step: '选色', status: 'completed' }] } })
    const item = { id: 'test-mcp', type: 'mcpToolCall', server: 'dsh', tool: 'memory', arguments: { secret: 'private' } }
    for (const method of ['item/started', 'item/completed']) send({ jsonrpc: '2.0', method, params: { threadId, turnId: 'turn-1', item } })
  }
  if (text === 'reasoning') {
    const notify = (method: string, extra: object) => send({ jsonrpc: '2.0', method, params: { threadId, turnId: 'turn-1', itemId: 'reason-1', ...extra } })
    notify('item/reasoning/summaryPartAdded', { summaryIndex: 0 })
    notify('item/reasoning/summaryTextDelta', { summaryIndex: 0, delta: '先检查。' })
    notify('item/reasoning/textDelta', { contentIndex: 0, delta: '原始推理不应重复' })
    notify('item/reasoning/summaryTextDelta', { summaryIndex: 0, delta: '再回答。' })
    notify('item/completed', { item: { id: 'reason-1', type: 'reasoning', summary: ['先检查。再回答。'], content: ['原始推理不应重复'] } })
  }
  if (text === 'reasoning-fallback') {
    send({ jsonrpc: '2.0', method: 'item/completed', params: { threadId, turnId: 'turn-1',
      item: { id: 'reason-2', type: 'reasoning', summary: [], content: ['原始推理'] } } })
  }
  if (text === 'mixed') {
    send({ jsonrpc: '2.0', method: 'item/agentMessage/delta', params: { threadId, turnId: 'turn-1', itemId: 'early', delta: 'partial ' } })
    send({ jsonrpc: '2.0', method: 'item/completed', params: { threadId, turnId: 'turn-1', item: { id: 'early', type: 'agentMessage', text: 'partial ' } } })
  }
  if (text === 'commentary') {
    const notify = (method: string, params: object) => send({ jsonrpc: '2.0', method, params: { threadId, turnId: 'turn-1', ...params } })
    const progress = { id: 'progress-1', type: 'agentMessage', phase: 'commentary' }
    notify('item/started', { item: { ...progress, text: '' } })
    notify('item/agentMessage/delta', { itemId: progress.id, delta: '先检查。' })
    notify('item/agentMessage/delta', { itemId: progress.id, delta: '再修改。' })
    notify('item/completed', { item: { ...progress, text: '先检查。再修改。' } })
    const answer = { id: 'answer-1', type: 'agentMessage', phase: 'final_answer' }
    notify('item/started', { item: { ...answer, text: '' } })
    notify('item/agentMessage/delta', { itemId: answer.id, delta: '最终' })
    notify('item/agentMessage/delta', { itemId: answer.id, delta: '答复。' })
    notify('item/completed', { item: { ...answer, text: '最终答复。' } })
    send({ jsonrpc: '2.0', method: 'turn/completed', params: { threadId, turnId: 'turn-1', turn: { id: 'turn-1', status: 'completed' } } })
    return
  }
  if (text === 'tool-details') {
    const notify = (method: string, item: Record<string, unknown>) => send({ jsonrpc: '2.0', method, params: { threadId, turnId: 'turn-1', item } })
    // Starts carry command and cwd; completions carry only the result, so accumulation is observable.
    notify('item/started', { type: 'commandExecution', id: 'cmd-1', command: 'npm test -- --run', cwd: 'D:/repo', status: 'inProgress' })
    notify('item/completed', { type: 'commandExecution', id: 'cmd-1', status: 'completed', aggregatedOutput: 'all good\n', exitCode: 0 })
    notify('item/started', { type: 'commandExecution', id: 'cmd-2', command: 'exit 7', cwd: 'D:/repo' })
    notify('item/completed', { type: 'commandExecution', id: 'cmd-2', status: 'failed', aggregatedOutput: 'boom\n', exitCode: 7 })
    notify('item/started', { type: 'fileChange', id: 'file-1', status: 'inProgress', changes: [] })
    notify('item/completed', {
      type: 'fileChange', id: 'file-1', status: 'completed', changes: [
        { path: 'src/added.ts', kind: { type: 'add' }, diff: '@@ -0,0 +1,2 @@\n+export const a = 1\n+export const b = 2' },
        { path: 'src/updated.ts', kind: { type: 'update', move_path: 'src/moved.ts' }, diff: '@@ -1,3 +1,3 @@\n const a = 1\n-const b = 2\n+const b = 3\n export { a, b }' },
        { path: 'src/removed.ts', kind: { type: 'delete' }, diff: '@@ -1 +0,0 @@\n-export const gone = true' },
      ],
    })
    notify('item/started', { type: 'mcpToolCall', id: 'mcp-1', server: 'github', tool: 'search', arguments: { query: 'codex' }, status: 'inProgress' })
    notify('item/completed', {
      type: 'mcpToolCall', id: 'mcp-1', server: 'github', tool: 'search', arguments: { query: 'codex' }, status: 'completed',
      result: { content: [{ type: 'text', text: 'found' }] }, durationMs: 42,
    })
    notify('item/started', { type: 'mcpToolCall', id: 'mcp-2', server: 'github', tool: 'create_issue', arguments: { title: 'x' }, status: 'inProgress' })
    notify('item/completed', {
      type: 'mcpToolCall', id: 'mcp-2', server: 'github', tool: 'create_issue', arguments: { title: 'x' }, status: 'failed',
      error: { message: 'permission denied' }, durationMs: 9,
    })
    notify('item/started', { type: 'dynamicToolCall', id: 'dyn-1', tool: 'lookup', arguments: { id: 1 }, status: 'inProgress' })
    notify('item/completed', {
      type: 'dynamicToolCall', id: 'dyn-1', tool: 'lookup', arguments: { id: 1 }, status: 'completed', success: true,
      contentItems: [{ type: 'inputText', text: 'dynamic result' }], durationMs: 5,
    })
    notify('item/started', { type: 'webSearch', id: 'web-1', query: 'dsh harness', action: { type: 'search', query: 'dsh harness' } })
    notify('item/completed', { type: 'webSearch', id: 'web-1', query: 'dsh harness', action: { type: 'search', query: 'dsh harness' } })
    notify('item/started', { type: 'imageView', id: 'img-1', path: 'C:/tmp/shot.png' })
    notify('item/completed', { type: 'imageView', id: 'img-1', path: 'C:/tmp/shot.png' })
    // Collaboration calls belong to the subagent panel, never to an external tool card.
    for (const method of ['item/started', 'item/completed']) {
      notify(method, {
        type: 'collabAgentToolCall', id: 'collab-private', tool: 'spawnAgent', status: method === 'item/started' ? 'inProgress' : 'completed',
        senderThreadId: 'other-thread', receiverThreadIds: [], agentsStates: {}, prompt: 'private child instructions',
      })
    }
  }
  send({
    jsonrpc: '2.0',
    method: 'item/completed',
    params: {
      threadId,
      turnId: 'turn-1',
      item: { id: 'item-1', type: 'agentMessage', text: `${prefix}:${text}${decision}${imageNote}` },
    },
  })
  send({
    jsonrpc: '2.0',
    method: 'turn/completed',
    params: { threadId, turnId: 'turn-1', turn: { id: 'turn-1', status: 'completed' } },
  })
}
