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
    if (delayedStart || interruptible) {
      send({ jsonrpc: '2.0', method: 'turn/completed', params: { threadId: 'thread-1', turn: { id: 'turn-1', status: 'interrupted' } } })
    }
  }
})

let delayedStart = false
let interruptible = false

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
  const push = (method: string, params: object) => send({ jsonrpc: '2.0', method, params })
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
      for (const method of ['item/started', 'item/completed']) {
        notify(method, { threadId, turnId: 'turn-1', item: { type: 'subAgentActivity', id: 'sub', agentThreadId: 'second',
          agentPath: '/root/review', kind: 'started' } })
      }
      // Real nested child-thread items on the shared stream: they may only move the
      // child's read-only activity label, never the parent's text or tool stream.
      notify('item/started', { threadId: 'child', turnId: 'child-turn', item: {
        type: 'commandExecution', id: 'child-cmd', command: 'npm test -- --run\nsecond line', cwd: 'D:/repo', status: 'inProgress',
      } })
      notify('item/completed', { threadId: 'child', turnId: 'child-turn', item: {
        type: 'commandExecution', id: 'child-cmd', command: 'npm test -- --run\nsecond line', cwd: 'D:/repo', status: 'completed', exitCode: 0,
      } })
      notify('item/agentMessage/delta', { threadId: 'child', turnId: 'child-turn', itemId: 'child-msg', delta: 'private output' })
      notify('item/reasoning/summaryTextDelta', { threadId: 'second', turnId: 'second-turn', itemId: 'second-think', delta: 'private thought' })
      notify('item/started', { threadId: 'second', turnId: 'second-turn', item: {
        type: 'mcpToolCall', id: 'second-mcp', server: 'github', tool: 'search', arguments: { query: 'codex' }, status: 'inProgress',
      } })
      notify('item/completed', { threadId: 'second', turnId: 'second-turn', item: {
        type: 'mcpToolCall', id: 'second-mcp', server: 'github', tool: 'search', arguments: { query: 'codex' }, status: 'completed',
        result: { content: [{ type: 'text', text: 'private child output' }] }, durationMs: 7,
      } })
      notify('thread/status/changed', { threadId: 'child', status: { type: 'active', activeFlags: ['waitingOnApproval'] } })
      notify('thread/tokenUsage/updated', { threadId: 'child', turnId: 'child-turn', tokenUsage: {
        total: { inputTokens: 120, outputTokens: 30 }, last: { inputTokens: 100, outputTokens: 30 },
      } })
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
  interruptible = text === 'interruptible'
  if (interruptible) {
    send({ jsonrpc: '2.0', id: message.id, result: { turn: { id: 'turn-1', status: 'in_progress' } } })
    const progress = { id: 'int-comment', type: 'agentMessage', phase: 'commentary' }
    push('item/started', { threadId, turnId: 'turn-1', item: { ...progress, text: '' } })
    push('item/agentMessage/delta', { threadId, turnId: 'turn-1', itemId: progress.id, delta: '先做一半。' })
    push('item/completed', { threadId, turnId: 'turn-1', item: { ...progress, text: '先做一半。' } })
    return
  }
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
  if (text === 'partial') {
    const notify = (method: string, params: object) => send({ jsonrpc: '2.0', method, params: { threadId, turnId: 'turn-1', ...params } })
    // partial_answer is real answer content: it stays visible text even when the final
    // answer follows later, so an interrupted turn never hides what it already said.
    notify('item/started', { item: { id: 'partial-1', type: 'agentMessage', phase: 'partial_answer', text: '' } })
    notify('item/completed', { item: { id: 'partial-1', type: 'agentMessage', phase: 'partial_answer', text: '部分答复。' } })
    const answer = { id: 'answer-2', type: 'agentMessage', phase: 'final_answer' }
    notify('item/started', { item: { ...answer, text: '' } })
    notify('item/completed', { item: { ...answer, text: '最终答复。' } })
    send({ jsonrpc: '2.0', method: 'turn/completed', params: { threadId, turnId: 'turn-1', turn: { id: 'turn-1', status: 'completed' } } })
    return
  }
  if (text === 'commentary') {
    const notify = (method: string, params: object) => send({ jsonrpc: '2.0', method, params: { threadId, turnId: 'turn-1', ...params } })
    const progress = { id: 'progress-1', type: 'agentMessage', phase: 'commentary' }
    notify('item/started', { item: { ...progress, text: '' } })
    notify('item/agentMessage/delta', { itemId: progress.id, delta: '先检查。' })
    notify('item/agentMessage/delta', { itemId: progress.id, delta: '再修改。' })
    notify('item/completed', { item: { ...progress, text: '先检查。再修改。' } })
    // A commentary item can also settle without streaming deltas; its settled text
    // must still reach the collapsible reasoning row exactly once.
    notify('item/started', { item: { id: 'progress-2', type: 'agentMessage', phase: 'commentary', text: '' } })
    notify('item/completed', { item: { id: 'progress-2', type: 'agentMessage', phase: 'commentary', text: '静默旁白。' } })
    const answer = { id: 'answer-1', type: 'agentMessage', phase: 'final_answer' }
    notify('item/started', { item: { ...answer, text: '' } })
    notify('item/agentMessage/delta', { itemId: answer.id, delta: '最终' })
    notify('item/agentMessage/delta', { itemId: answer.id, delta: '答复。' })
    notify('item/completed', { item: { ...answer, text: '最终答复。' } })
    send({ jsonrpc: '2.0', method: 'turn/completed', params: { threadId, turnId: 'turn-1', turn: { id: 'turn-1', status: 'completed' } } })
    return
  }
  if (text === 'process-rounds' || text === 'process-direct' || text === 'process-tool-chain') {
    const progress = { id: 'p-comment', type: 'agentMessage', phase: 'commentary' }
    push('item/started', { threadId, turnId: 'turn-1', item: { id: 'p-think', type: 'reasoning', summary: [], content: [] } })
    push('item/reasoning/summaryTextDelta', { threadId, turnId: 'turn-1', itemId: 'p-think', summaryIndex: 0, delta: '先想。' })
    push('item/completed', { threadId, turnId: 'turn-1', item: { id: 'p-think', type: 'reasoning', summary: ['先想。'], content: [] } })
    push('item/started', { threadId, turnId: 'turn-1', item: { ...progress, text: '' } })
    push('item/agentMessage/delta', { threadId, turnId: 'turn-1', itemId: progress.id, delta: '先检查。' })
    push('item/completed', { threadId, turnId: 'turn-1', item: { ...progress, text: '先检查。' } })
    push('item/started', { threadId, turnId: 'turn-1', item: { type: 'commandExecution', id: 'p-cmd-1', command: 'npm run check', cwd: 'D:/repo', status: 'inProgress' } })
    push('item/completed', { threadId, turnId: 'turn-1', item: { type: 'commandExecution', id: 'p-cmd-1', status: 'completed', aggregatedOutput: 'PRIVATE_PROCESS_OUTPUT\n', exitCode: 0 } })
    if (text === 'process-tool-chain') {
      // A later request opening directly with another tool is indistinguishable from a sibling call.
      push('item/started', { threadId, turnId: 'turn-1', item: { type: 'commandExecution', id: 'p-cmd-2', command: 'npm run build', cwd: 'D:/repo', status: 'inProgress' } })
      push('item/completed', { threadId, turnId: 'turn-1', item: { type: 'commandExecution', id: 'p-cmd-2', status: 'completed', aggregatedOutput: 'PRIVATE_BUILD_OUTPUT\n', exitCode: 0 } })
    }
    const answer = { id: 'p-answer', type: 'agentMessage', phase: 'final_answer' }
    push('item/started', { threadId, turnId: 'turn-1', item: { ...answer, text: '' } })
    if (text === 'process-rounds') {
      // Next request opens with reasoning before its final answer.
      push('item/started', { threadId, turnId: 'turn-1', item: { id: 'p-think-2', type: 'reasoning', summary: [], content: [] } })
      push('item/reasoning/summaryTextDelta', { threadId, turnId: 'turn-1', itemId: 'p-think-2', summaryIndex: 0, delta: '再汇总。' })
      push('item/completed', { threadId, turnId: 'turn-1', item: { id: 'p-think-2', type: 'reasoning', summary: ['再汇总。'], content: [] } })
      push('item/agentMessage/delta', { threadId, turnId: 'turn-1', itemId: answer.id, delta: '最终' })
      push('item/agentMessage/delta', { threadId, turnId: 'turn-1', itemId: answer.id, delta: '答复。' })
      push('item/completed', { threadId, turnId: 'turn-1', item: { ...answer, text: '最终答复。' } })
    } else {
      push('item/agentMessage/delta', { threadId, turnId: 'turn-1', itemId: answer.id, delta: '直接结论。' })
      push('item/completed', { threadId, turnId: 'turn-1', item: { ...answer, text: '直接结论。' } })
    }
    push('turn/completed', { threadId, turn: { id: 'turn-1', status: 'completed' } })
    return
  }
  if (text === 'delegate-team') {
    const notify = push
    // Threads that do not belong to this parent (unrelated, and a grandchild of alpha) are ignored.
    notify('thread/started', { thread: { id: 'outsider', parentThreadId: 'someone-else', agentNickname: 'Outsider', preview: 'PRIVATE_OUTSIDER_PROMPT' } })
    notify('thread/started', { thread: { id: 'grandchild', parentThreadId: 'alpha', source: { subAgent: { thread_spawn: { parent_thread_id: 'alpha', depth: 2, agent_path: '/root/Ada/Helper', agent_nickname: 'Helper', agent_role: 'worker' } } }, preview: 'PRIVATE_GRANDCHILD_PROMPT' } })
    notify('item/agentMessage/delta', { threadId: 'grandchild', turnId: 'gt', itemId: 'g', delta: 'PRIVATE_GRANDCHILD_TEXT' })
    notify('thread/started', { thread: {
      id: 'alpha', sessionId: 'session-team', parentThreadId: threadId, preview: 'PRIVATE_TEAM_PROMPT', createdAt: 1700000000,
      source: { subAgent: { thread_spawn: { parent_thread_id: threadId, depth: 1, agent_path: '/root/Ada', agent_nickname: 'Ada', agent_role: 'general-purpose' } } },
      agentNickname: 'Ada', agentRole: 'general-purpose', model: 'gpt-5-codex', modelProvider: 'openai', background: true,
      status: { type: 'active', activeFlags: [] },
    } })
    notify('thread/started', { thread: {
      id: 'beta', sessionId: 'session-team', preview: 'PRIVATE_TEAM_PROMPT', createdAt: 1700000001,
      source: { subAgent: { thread_spawn: { parent_thread_id: threadId, depth: 1, agent_path: '/root/Bo', agent_nickname: 'Bo', agent_role: 'explorer' } } },
      agentNickname: 'Bo', agentRole: 'explorer', model: 'gpt-5-mini', background: false,
      status: { type: 'active', activeFlags: [] },
    } })
    notify('thread/started', { thread: {
      id: 'gamma', parentThreadId: threadId, preview: 'PRIVATE_TEAM_PROMPT', agentNickname: 'Gina', agentRole: 'worker',
    } })
    notify('item/completed', { threadId, turnId: 'turn-1', item: {
      type: 'collabAgentToolCall', id: 'spawn-team', tool: 'spawnAgent', senderThreadId: threadId, status: 'completed',
      receiverThreadIds: ['alpha', 'beta', 'gamma'], prompt: 'PRIVATE_TEAM_PROMPT',
      agentsStates: { alpha: { status: 'running' }, beta: { status: 'running' }, gamma: { status: 'running' } },
    } })
    // Alpha: streamed thought and commentary with deltas.
    notify('turn/started', { threadId: 'alpha', turn: { id: 'at-1', status: 'inProgress' } })
    notify('item/started', { threadId: 'alpha', turnId: 'at-1', item: { id: 'a-r1', type: 'reasoning', summary: [], content: [] } })
    notify('item/reasoning/summaryTextDelta', { threadId: 'alpha', turnId: 'at-1', itemId: 'a-r1', summaryIndex: 0, delta: 'PRIVATE_ALPHA_THOUGHT ' })
    // Beta starts its turn between alpha's deltas.
    notify('turn/started', { threadId: 'beta', turn: { id: 'bt-1', status: 'inProgress' } })
    notify('item/reasoning/summaryTextDelta', { threadId: 'alpha', turnId: 'at-1', itemId: 'a-r1', summaryIndex: 0, delta: 'STILL_THINKING' })
    notify('item/completed', { threadId: 'alpha', turnId: 'at-1', item: { id: 'a-r1', type: 'reasoning', summary: ['PRIVATE_ALPHA_THOUGHT STILL_THINKING'], content: ['PRIVATE_ALPHA_RAW'] } })
    // Beta: reasoning without deltas prefers summary over raw content, then a streamed final answer.
    notify('item/completed', { threadId: 'beta', turnId: 'bt-1', item: { id: 'b-r1', type: 'reasoning', summary: ['PRIVATE_BETA_THOUGHT'], content: ['PRIVATE_BETA_RAW_REASONING'] } })
    notify('item/started', { threadId: 'alpha', turnId: 'at-1', item: { id: 'a-c1', type: 'agentMessage', phase: 'commentary', text: '' } })
    notify('item/started', { threadId: 'beta', turnId: 'bt-1', item: { id: 'b-m1', type: 'agentMessage', phase: 'final_answer', text: '' } })
    notify('item/agentMessage/delta', { threadId: 'alpha', turnId: 'at-1', itemId: 'a-c1', delta: 'PRIVATE_ALPHA_NOTE ' })
    notify('item/agentMessage/delta', { threadId: 'beta', turnId: 'bt-1', itemId: 'b-m1', delta: 'PRIVATE_BETA_ANSWER ' })
    notify('item/agentMessage/delta', { threadId: 'alpha', turnId: 'at-1', itemId: 'a-c1', delta: 'CHECKING' })
    notify('item/agentMessage/delta', { threadId: 'beta', turnId: 'bt-1', itemId: 'b-m1', delta: 'DONE' })
    notify('item/completed', { threadId: 'alpha', turnId: 'at-1', item: { id: 'a-c1', type: 'agentMessage', phase: 'commentary', text: 'PRIVATE_ALPHA_NOTE CHECKING' } })
    notify('item/completed', { threadId: 'beta', turnId: 'bt-1', item: { id: 'b-m1', type: 'agentMessage', phase: 'final_answer', text: 'PRIVATE_BETA_ANSWER DONE' } })
    // Gamma: silent commentary, then partial and unclassified answers.
    notify('turn/started', { threadId: 'gamma', turn: { id: 'gt-1', status: 'inProgress' } })
    notify('item/started', { threadId: 'gamma', turnId: 'gt-1', item: { id: 'g-m1', type: 'agentMessage', phase: 'commentary', text: '' } })
    notify('item/completed', { threadId: 'gamma', turnId: 'gt-1', item: { id: 'g-m1', type: 'agentMessage', phase: 'commentary', text: 'PRIVATE_GAMMA_SILENT_COMMENTARY' } })
    notify('item/completed', { threadId: 'gamma', turnId: 'gt-1', item: { id: 'g-m2', type: 'agentMessage', phase: 'partial_answer', text: 'PRIVATE_GAMMA_PARTIAL' } })
    notify('item/completed', { threadId: 'gamma', turnId: 'gt-1', item: { id: 'g-m3', type: 'agentMessage', text: 'PRIVATE_GAMMA_UNPHASED' } })
    // Alpha and beta exercise all six visible tool kinds while interleaved.
    notify('item/started', { threadId: 'alpha', turnId: 'at-1', item: { type: 'commandExecution', id: 'a-cmd', command: 'npm test -- --run\nPRIVATE_ALPHA_CMD_LINE2', cwd: 'D:/repo', status: 'inProgress' } })
    notify('item/started', { threadId: 'beta', turnId: 'bt-1', item: { type: 'mcpToolCall', id: 'b-mcp', server: 'github', tool: 'search', arguments: { query: 'PRIVATE_BETA_QUERY' }, status: 'inProgress' } })
    notify('item/completed', { threadId: 'alpha', turnId: 'at-1', item: { type: 'commandExecution', id: 'a-cmd', status: 'completed', aggregatedOutput: 'PRIVATE_ALPHA_TOOL_OUTPUT\n', exitCode: 0 } })
    notify('item/completed', { threadId: 'beta', turnId: 'bt-1', item: { type: 'mcpToolCall', id: 'b-mcp', server: 'github', tool: 'search', arguments: { query: 'PRIVATE_BETA_QUERY' }, status: 'completed', result: { content: [{ type: 'text', text: 'PRIVATE_BETA_MCP_OUTPUT' }] }, durationMs: 12 } })
    notify('item/started', { threadId: 'alpha', turnId: 'at-1', item: { type: 'fileChange', id: 'a-file', status: 'inProgress', changes: [] } })
    notify('item/started', { threadId: 'beta', turnId: 'bt-1', item: { type: 'dynamicToolCall', id: 'b-dyn', tool: 'lookup', arguments: { id: 'PRIVATE_BETA_ARG' }, status: 'inProgress' } })
    notify('item/completed', { threadId: 'alpha', turnId: 'at-1', item: { type: 'fileChange', id: 'a-file', status: 'completed', changes: [{ path: 'src/alpha.ts', kind: { type: 'update' }, diff: '@@ -1 +1 @@\n-PRIVATE_OLD\n+PRIVATE_ALPHA_DIFF' }] } })
    notify('item/completed', { threadId: 'beta', turnId: 'bt-1', item: { type: 'dynamicToolCall', id: 'b-dyn', tool: 'lookup', arguments: { id: 'PRIVATE_BETA_ARG' }, status: 'completed', success: true, contentItems: [{ type: 'inputText', text: 'PRIVATE_BETA_DYNAMIC_OUTPUT' }], durationMs: 4 } })
    notify('item/started', { threadId: 'alpha', turnId: 'at-1', item: { type: 'webSearch', id: 'a-web', query: 'PRIVATE_ALPHA_QUERY', action: { type: 'search', query: 'PRIVATE_ALPHA_QUERY' } } })
    notify('item/started', { threadId: 'beta', turnId: 'bt-1', item: { type: 'imageView', id: 'b-img', path: 'C:/tmp/PRIVATE_BETA_IMAGE.png' } })
    notify('item/completed', { threadId: 'alpha', turnId: 'at-1', item: { type: 'webSearch', id: 'a-web', query: 'PRIVATE_ALPHA_QUERY', action: { type: 'search', query: 'PRIVATE_ALPHA_QUERY' } } })
    notify('item/completed', { threadId: 'beta', turnId: 'bt-1', item: { type: 'imageView', id: 'b-img', path: 'C:/tmp/PRIVATE_BETA_IMAGE.png' } })
    notify('thread/tokenUsage/updated', { threadId: 'alpha', tokenUsage: { total: { inputTokens: 100, outputTokens: 25 } } })
    notify('turn/completed', { threadId: 'alpha', turn: { id: 'at-1', status: 'completed' } })
    notify('turn/completed', { threadId: 'beta', turn: { id: 'bt-1', status: 'completed' } })
    // Gamma keeps running; alpha and beta finished a turn but have not reached a terminal outcome.
  }
  if (text === 'settle-team') {
    const notify = push
    // Follow-up input wakes alpha, whose previous turn already completed.
    notify('item/completed', { threadId, turnId: 'turn-1', item: {
      type: 'collabAgentToolCall', id: 'send-alpha', tool: 'sendInput', senderThreadId: threadId, status: 'completed',
      receiverThreadIds: ['alpha'], prompt: 'PRIVATE_ALPHA_FOLLOWUP', agentsStates: { alpha: { status: 'running' } },
    } })
    notify('thread/status/changed', { threadId: 'alpha', status: { type: 'active', activeFlags: [] } })
    notify('turn/started', { threadId: 'alpha', turn: { id: 'at-2', status: 'inProgress' } })
    notify('item/started', { threadId: 'alpha', turnId: 'at-2', item: { id: 'a-r2', type: 'reasoning', summary: [], content: [] } })
    notify('item/reasoning/summaryTextDelta', { threadId: 'alpha', turnId: 'at-2', itemId: 'a-r2', summaryIndex: 0, delta: 'PRIVATE_ALPHA_SECOND_THOUGHT' })
    notify('item/completed', { threadId: 'alpha', turnId: 'at-2', item: { id: 'a-r2', type: 'reasoning', summary: ['PRIVATE_ALPHA_SECOND_THOUGHT'], content: [] } })
    notify('item/started', { threadId: 'alpha', turnId: 'at-2', item: { id: 'a-m2', type: 'agentMessage', phase: 'final_answer', text: '' } })
    notify('item/agentMessage/delta', { threadId: 'alpha', turnId: 'at-2', itemId: 'a-m2', delta: 'PRIVATE_ALPHA_SECOND_ANSWER' })
    notify('item/completed', { threadId: 'alpha', turnId: 'at-2', item: { id: 'a-m2', type: 'agentMessage', phase: 'final_answer', text: 'PRIVATE_ALPHA_SECOND_ANSWER' } })
    notify('thread/tokenUsage/updated', { threadId: 'alpha', tokenUsage: { total: { inputTokens: 300, outputTokens: 50 } } })
    notify('turn/completed', { threadId: 'alpha', turn: { id: 'at-2', status: 'completed' } })
    // Alpha reaches its terminal, parent-reported outcome.
    notify('item/completed', { threadId, turnId: 'turn-1', item: { type: 'subAgentActivity', id: 'done-alpha', agentThreadId: 'alpha', agentPath: '/root/Ada', kind: 'completed' } })
    // Beta later fails in a new turn of its child thread.
    notify('turn/completed', { threadId: 'beta', turn: { id: 'bt-2', status: 'failed' } })
    // Gamma is closed while still running.
    notify('thread/closed', { threadId: 'gamma' })
    // Late child events after terminal outcomes: none may reach any transcript.
    notify('item/agentMessage/delta', { threadId: 'alpha', turnId: 'at-2', itemId: 'a-m2', delta: 'PRIVATE_ALPHA_LATE' })
    notify('item/completed', { threadId: 'beta', turnId: 'bt-1', item: { id: 'b-late', type: 'agentMessage', text: 'PRIVATE_BETA_LATE' } })
    notify('item/agentMessage/delta', { threadId: 'gamma', turnId: 'gt-1', itemId: 'g-late', delta: 'PRIVATE_GAMMA_LATE' })
    notify('thread/status/changed', { threadId: 'gamma', status: { type: 'idle' } })
    notify('thread/closed', { threadId: 'gamma' })
  }
  if (text === 'recycle-team') {
    const notify = push
    notify('thread/started', { thread: {
      id: 'rec', sessionId: 'session-recycle', parentThreadId: threadId, preview: 'PRIVATE_RECYCLE_PROMPT',
      source: { subAgent: { thread_spawn: { parent_thread_id: threadId, depth: 1, agent_path: '/root/Rae', agent_nickname: 'Rae', agent_role: 'worker' } } },
      agentNickname: 'Rae', agentRole: 'worker', model: 'gpt-5-codex', modelProvider: 'openai', background: true, status: { type: 'active', activeFlags: [] },
    } })
    notify('item/completed', { threadId, turnId: 'turn-1', item: {
      type: 'collabAgentToolCall', id: 'recycle-spawn', tool: 'spawnAgent', senderThreadId: threadId, status: 'completed',
      receiverThreadIds: ['rec'], prompt: 'PRIVATE_RECYCLE_PROMPT', agentsStates: { rec: { status: 'running' } },
    } })
    // First flight: a completed turn followed by the parent's completed report, which ends the reusable flight.
    notify('turn/started', { threadId: 'rec', turn: { id: 'rec-1', status: 'inProgress' } })
    notify('item/started', { threadId: 'rec', turnId: 'rec-1', item: { id: 'rec-m1', type: 'agentMessage', phase: 'final_answer', text: '' } })
    notify('item/agentMessage/delta', { threadId: 'rec', turnId: 'rec-1', itemId: 'rec-m1', delta: 'PRIVATE_RECYCLE_FIRST_ANSWER' })
    notify('item/completed', { threadId: 'rec', turnId: 'rec-1', item: { id: 'rec-m1', type: 'agentMessage', phase: 'final_answer', text: 'PRIVATE_RECYCLE_FIRST_ANSWER' } })
    notify('thread/tokenUsage/updated', { threadId: 'rec', tokenUsage: { total: { inputTokens: 30, outputTokens: 10 } } })
    notify('turn/completed', { threadId: 'rec', turn: { id: 'rec-1', status: 'completed' } })
    notify('item/completed', { threadId, turnId: 'turn-1', item: { type: 'subAgentActivity', id: 'rec-done-1', agentThreadId: 'rec', agentPath: '/root/Rae', kind: 'completed' } })
    // A real follow-up resumes the same thread after that end.
    notify('item/completed', { threadId, turnId: 'turn-1', item: {
      type: 'collabAgentToolCall', id: 'recycle-followup', tool: 'sendInput', senderThreadId: threadId, status: 'completed',
      receiverThreadIds: ['rec'], prompt: 'PRIVATE_RECYCLE_FOLLOWUP', agentsStates: { rec: { status: 'running' } },
    } })
    // A late notification from the old turn arrives after the new flight opened but before its turn/started.
    notify('item/agentMessage/delta', { threadId: 'rec', turnId: 'rec-1', itemId: 'rec-m1', delta: 'PRIVATE_RECYCLE_STALE_DELTA' })
    notify('item/completed', { threadId: 'rec', turnId: 'rec-1', item: { id: 'rec-stale-cmd', type: 'commandExecution', command: 'echo PRIVATE_RECYCLE_STALE_CMD', status: 'completed' } })
    notify('turn/started', { threadId: 'rec', turn: { id: 'rec-2', status: 'inProgress' } })
    notify('item/completed', { threadId: 'rec', turnId: 'rec-2', item: { id: 'rec-u2', type: 'userMessage', content: [{ type: 'text', text: 'PRIVATE_RECYCLE_FOLLOWUP' }] } })
    notify('item/started', { threadId: 'rec', turnId: 'rec-2', item: { id: 'rec-r2', type: 'reasoning', summary: [], content: [] } })
    notify('item/reasoning/summaryTextDelta', { threadId: 'rec', turnId: 'rec-2', itemId: 'rec-r2', summaryIndex: 0, delta: 'PRIVATE_RECYCLE_SECOND_THOUGHT' })
    notify('item/completed', { threadId: 'rec', turnId: 'rec-2', item: { id: 'rec-r2', type: 'reasoning', summary: ['PRIVATE_RECYCLE_SECOND_THOUGHT'], content: ['PRIVATE_RECYCLE_SECOND_RAW'] } })
    notify('item/started', { threadId: 'rec', turnId: 'rec-2', item: { id: 'rec-c2', type: 'agentMessage', phase: 'commentary', text: '' } })
    notify('item/agentMessage/delta', { threadId: 'rec', turnId: 'rec-2', itemId: 'rec-c2', delta: 'PRIVATE_RECYCLE_COMMENTARY' })
    notify('item/completed', { threadId: 'rec', turnId: 'rec-2', item: { id: 'rec-c2', type: 'agentMessage', phase: 'commentary', text: 'PRIVATE_RECYCLE_COMMENTARY' } })
    notify('item/started', { threadId: 'rec', turnId: 'rec-2', item: { id: 'rec-cmd', type: 'commandExecution', command: 'npm test -- --token PRIVATE_RECYCLE_CMD', cwd: 'D:/repo', status: 'inProgress' } })
    notify('item/completed', { threadId: 'rec', turnId: 'rec-2', item: { id: 'rec-cmd', type: 'commandExecution', command: 'npm test -- --token PRIVATE_RECYCLE_CMD', cwd: 'D:/repo', status: 'completed', aggregatedOutput: 'PRIVATE_RECYCLE_TOOL_OUTPUT' + String.fromCharCode(10), exitCode: 0 } })
    notify('item/started', { threadId: 'rec', turnId: 'rec-2', item: { id: 'rec-m2', type: 'agentMessage', phase: 'final_answer', text: '' } })
    notify('item/agentMessage/delta', { threadId: 'rec', turnId: 'rec-2', itemId: 'rec-m2', delta: 'PRIVATE_RECYCLE_SECOND_ANSWER' })
    notify('item/completed', { threadId: 'rec', turnId: 'rec-2', item: { id: 'rec-m2', type: 'agentMessage', phase: 'final_answer', text: 'PRIVATE_RECYCLE_SECOND_ANSWER' } })
    notify('thread/tokenUsage/updated', { threadId: 'rec', tokenUsage: { total: { inputTokens: 60, outputTokens: 20 } } })
    notify('turn/completed', { threadId: 'rec', turn: { id: 'rec-2', status: 'completed' } })
    notify('item/completed', { threadId, turnId: 'turn-1', item: { type: 'subAgentActivity', id: 'rec-done-2', agentThreadId: 'rec', agentPath: '/root/Rae', kind: 'completed' } })
    // Permanent closure: later notifications and an attempted restart are ignored.
    notify('thread/closed', { threadId: 'rec' })
    notify('item/agentMessage/delta', { threadId: 'rec', turnId: 'rec-2', itemId: 'rec-m2', delta: 'PRIVATE_RECYCLE_LATE' })
    notify('item/completed', { threadId: 'rec', turnId: 'turn-1', item: { type: 'subAgentActivity', id: 'rec-restart', agentThreadId: 'rec', agentPath: '/root/Rae', kind: 'started' } })
    notify('thread/status/changed', { threadId: 'rec', status: { type: 'active', activeFlags: [] } })
    notify('turn/started', { threadId: 'rec', turn: { id: 'rec-3', status: 'inProgress' } })
    notify('item/agentMessage/delta', { threadId: 'rec', turnId: 'rec-3', itemId: 'rec-m3', delta: 'PRIVATE_RECYCLE_THIRD' })
    notify('thread/closed', { threadId: 'rec' })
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
