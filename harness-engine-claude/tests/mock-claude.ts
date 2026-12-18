/**
 * Mock Claude Code stream-json process. Speaks the lines the harness engine writes and
 * records its argv so tests can see `--resume`.
 */
import { appendFileSync, writeFileSync } from 'node:fs'
import { createInterface } from 'node:readline'
import { join } from 'node:path'

const state = process.env['MOCK_STATE_DIR']
if (state !== undefined) appendFileSync(join(state, 'starts.log'), `${process.argv.slice(2).join(' ')}\n`)
if (process.env['MOCK_EXIT'] === '1') process.exit(1)

const resumeAt = process.argv.indexOf('--resume')
const sessionId = resumeAt >= 0 ? process.argv[resumeAt + 1] ?? 'session-1' : 'session-1'
const resumed = resumeAt >= 0
const initAfterUser = process.env['MOCK_INIT_AFTER_USER'] === '1'
const queue: string[] = []
let waiting: ((line: string) => void) | undefined
let announced = false

function send(value: unknown): void {
  process.stdout.write(`${JSON.stringify(value)}\n`)
}

function push(line: string): void {
  const waiter = waiting
  if (waiter !== undefined) {
    waiting = undefined
    waiter(line)
    return
  }
  queue.push(line)
}

function nextLine(): Promise<string> {
  const queued = queue.shift()
  if (queued !== undefined) return Promise.resolve(queued)
  return new Promise((resolve) => { waiting = resolve })
}

function announce(): void {
  if (announced) return
  announced = true
  send({ type: 'system', subtype: 'init', session_id: sessionId, slash_commands: ['compact'] })
}

if (!initAfterUser) announce()

const lines = createInterface({ input: process.stdin })
lines.on('line', (line) => {
  if (line.trim().length > 0) push(line)
})

function finish(text: string): void {
  send({
    type: 'assistant',
    session_id: sessionId,
    message: { role: 'assistant', content: [{ type: 'text', text }] },
  })
  send({ type: 'result', subtype: 'success', session_id: sessionId, is_error: false, result: text })
}

async function serve(): Promise<void> {
  for (;;) {
    const line = await nextLine()
    const message = JSON.parse(line) as {
      type?: string
      request_id?: string
      message?: { content?: Array<{ type?: string, text?: string, source?: { media_type?: string, data?: string } }> }
    }
    if (message.type === 'control_request') {
      send({
        type: 'control_response',
        response: { subtype: 'success', request_id: message.request_id, response: {} },
      })
      continue
    }
    if (message.type !== 'user') continue
    const content = message.message?.content ?? []
    const text = content.filter(block => block.type === 'text').map(block => block.text ?? '').join(' ')
    if (text !== 'result-only') announce()
    if (text === 'usage') {
      send({ type: 'assistant', message: { model: 'm1', usage: { input_tokens: 9000 }, content: [] } })
      send({ type: 'assistant', message: {
        model: 'resolved', content: [{ type: 'text', text: 'done' }],
        usage: { input_tokens: 50, cache_read_input_tokens: 400, cache_creation_input_tokens: 200, output_tokens: 30 },
      } })
      send({ type: 'assistant', parent_tool_use_id: 'other', message: { model: 'small', usage: { input_tokens: 20 } } })
      send({ type: 'assistant', message: { model: 'invalid', usage: { input_tokens: -1 } } })
      send({ type: 'result', subtype: 'success', session_id: sessionId, total_cost_usd: 0.125,
        usage: { input_tokens: 9050, output_tokens: 60, cache_read_input_tokens: 400, cache_creation_input_tokens: 200 },
        modelUsage: { small: { contextWindow: 8192 }, resolved: { contextWindow: 200000 } } })
      continue
    }
    if (text === 'stream-usage') {
      send({ type: 'stream_event', event: { type: 'message_start', message: { model: 'resolved', usage: { input_tokens: 450, output_tokens: 1 } } } })
      send({ type: 'stream_event', event: { type: 'message_delta', usage: { output_tokens: 40 } } })
      send({ type: 'result', subtype: 'success', session_id: sessionId, result: 'stream done', modelUsage: { small: { contextWindow: 8192 } } })
      continue
    }
    if (text === 'multi-step') {
      send({ type: 'stream_event', event: { type: 'message_start', message: { id: 'msg-1', model: 'm1', usage: { input_tokens: 100, cache_read_input_tokens: 1000, cache_creation_input_tokens: 10, output_tokens: 1 } } } })
      await new Promise(resolve => setTimeout(resolve, 15))
      send({ type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: '先查' } } })
      await new Promise(resolve => setTimeout(resolve, 10))
      send({ type: 'assistant', message: { id: 'msg-1', model: 'm1', content: [{ type: 'tool_use', id: 'tool-1', name: 'Read', input: { file_path: 'x' } }], usage: { input_tokens: 100, cache_read_input_tokens: 1000, cache_creation_input_tokens: 10, output_tokens: 20 } } })
      send({ type: 'stream_event', event: { type: 'message_delta', usage: { output_tokens: 20 } } })
      send({ type: 'stream_event', event: { type: 'message_stop' } })
      send({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'tool-1', content: 'x' }] } })
      send({ type: 'stream_event', event: { type: 'message_start', message: { id: 'msg-2', model: 'm1', usage: { input_tokens: 200, cache_read_input_tokens: 2000, cache_creation_input_tokens: 20, output_tokens: 1 } } } })
      await new Promise(resolve => setTimeout(resolve, 15))
      send({ type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'done' } } })
      await new Promise(resolve => setTimeout(resolve, 10))
      send({ type: 'assistant', message: { id: 'msg-2', model: 'm1', content: [{ type: 'text', text: 'done' }], usage: { input_tokens: 200, cache_read_input_tokens: 2000, cache_creation_input_tokens: 20, output_tokens: 30 } } })
      send({ type: 'stream_event', event: { type: 'message_delta', usage: { output_tokens: 30 } } })
      send({ type: 'stream_event', event: { type: 'message_stop' } })
      send({ type: 'result', subtype: 'success', session_id: sessionId, is_error: false, result: 'done', usage: { input_tokens: 300, cache_read_input_tokens: 3000, cache_creation_input_tokens: 30, output_tokens: 50 }, modelUsage: { m1: { contextWindow: 200000 } } })
      continue
    }
    if (text === 'anonymous-stop') {
      send({ type: 'stream_event', event: { type: 'message_start', message: { model: 'm1', usage: { input_tokens: 10, output_tokens: 1 } } } })
      send({ type: 'stream_event', event: { type: 'message_delta', usage: { output_tokens: 5 } } })
      send({ type: 'stream_event', event: { type: 'message_stop' } })
      send({ type: 'assistant', message: { model: 'm1', content: [{ type: 'text', text: 'done' }], usage: { input_tokens: 10, output_tokens: 5 } } })
      send({ type: 'result', subtype: 'success', session_id: sessionId, is_error: false, result: 'done', usage: { input_tokens: 10, output_tokens: 5 } })
      continue
    }
    if (text === 'background') {
      send({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'shell1', name: 'Bash' }] } })
      send({ type: 'system', subtype: 'task_started', task_type: 'local_bash', task_id: 'bg', tool_use_id: 'shell1' })
      send({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'shell1' }] } })
    }
    if (text === 'stopped') send({ type: 'system', subtype: 'task_notification', task_id: 'bg' })
    if (text === 'agents') {
      send({ type: 'assistant', message: { content: [
        { type: 'tool_use', id: 'call-1', name: 'Agent', input: { name: 'review', prompt: 'private', run_in_background: true } },
        { type: 'tool_use', id: 'call-2', name: 'Task', input: { subagent_type: 'Explore', description: 'private' } },
        { type: 'tool_use', id: 'call-3', name: 'Agent', input: { name: 'invalid\nname', prompt: 'private' } },
      ] } })
      send({ type: 'system', subtype: 'task_started', task_type: 'local_agent', task_id: 'bg-review',
        tool_use_id: 'call-1', subagent_type: 'general-purpose', is_backgrounded: true, description: 'private' })
      send({ type: 'system', subtype: 'task_started', task_type: 'local_agent', task_id: 'hidden', ambient: true })
      send({ type: 'system', subtype: 'task_started', task_type: 'mcp_task', task_id: 'other' })
      send({ type: 'user', tool_use_result: { status: 'async_launched', agentId: 'bg-review' },
        message: { content: [{ type: 'tool_result', tool_use_id: 'call-1' }] } })
      send({ type: 'user', message: { content: [
        { type: 'tool_result', tool_use_id: 'call-2', content: 'private' },
        { type: 'tool_result', tool_use_id: 'call-3', is_error: true },
      ] } })
    }
    if (text === 'pause') {
      send({ type: 'system', subtype: 'task_updated', task_id: 'bg-review', patch: { status: 'paused' } })
    }
    if (text === 'finish-agent') {
      send({ type: 'system', subtype: 'task_notification', task_id: 'bg-review', status: 'completed', summary: 'private' })
      send({ type: 'system', subtype: 'task_progress', task_id: 'bg-review', subagent_type: 'general-purpose' })
    }
    if (text === 'hang') {
      if (state !== undefined) appendFileSync(join(state, 'busy'), text)
      continue
    }
    if (text === '/compact') {
      send({ type: 'assistant', message: { model: 'm1', usage: { input_tokens: 23 }, content: [] } })
      send({ type: 'result', subtype: 'success', session_id: sessionId, result: 'compacted' })
      continue
    }
    if (text === 'ask-user') {
      send({
        type: 'control_request', request_id: 'question-1',
        request: { subtype: 'can_use_tool', tool_name: 'AskUserQuestion', input: {
          questions: [{ question: '颜色？', options: [{ label: '红' }, { label: '绿' }] }],
        } },
      })
      const answer = JSON.parse(await nextLine())
      finish(answer.response.response.updatedInput?.answers?.['颜色？'] ?? 'missing')
      continue
    }
    if (text === 'mixed') {
      send({ type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'first ' } } })
      send({ type: 'assistant', message: { content: [{ type: 'text', text: 'first ' }, { type: 'text', text: 'second ' }] } })
      finish('final')
      continue
    }
    if (text === 'split-blocks') {
      // Claude Code 2.1.347: one message id, stream indexes stay global, assistant snapshots use local indexes per block.
      send({ type: 'stream_event', event: { type: 'message_start', message: { id: 'msg-split', model: 'm1', usage: { input_tokens: 20, output_tokens: 0 } } } })
      send({ type: 'stream_event', event: { type: 'content_block_start', index: 0, content_block: { type: 'thinking' } } })
      send({ type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: '先想' } } })
      send({ type: 'assistant', message: { id: 'msg-split', model: 'm1', content: [{ type: 'thinking', thinking: '先想' }], usage: { input_tokens: 20, output_tokens: 0 } } })
      send({ type: 'stream_event', event: { type: 'content_block_stop', index: 0 } })
      send({ type: 'stream_event', event: { type: 'content_block_start', index: 1, content_block: { type: 'text' } } })
      send({ type: 'stream_event', event: { type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: '最终答案' } } })
      send({ type: 'assistant', message: { id: 'msg-split', model: 'm1', content: [{ type: 'text', text: '最终答案' }], usage: { input_tokens: 20, output_tokens: 2 } } })
      send({ type: 'stream_event', event: { type: 'content_block_stop', index: 1 } })
      send({ type: 'stream_event', event: { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 4 } } })
      send({ type: 'stream_event', event: { type: 'message_stop' } })
      send({ type: 'result', subtype: 'success', session_id: sessionId, is_error: false, result: '最终答案', usage: { input_tokens: 20, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 4 } })
      continue
    }
    const images = content.filter(block => block.type === 'image')
    if (state !== undefined && images.length > 0) writeFileSync(join(state, 'input.json'), JSON.stringify(content))
    const imageNote = images.length === 0
      ? ''
      : `:images=${images.length}:${images.map(block => `${block.source?.media_type ?? '?'}/${(block.source?.data ?? '').length}`).join(',')}`
    if (process.env['MOCK_THINKING'] === '1') {
      send({
        type: 'stream_event',
        event: { type: 'content_block_delta', delta: { type: 'thinking_delta', thinking: 'pondering' } },
      })
      send({
        type: 'stream_event',
        event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'streamed' } },
      })
    }
    if (!text.includes('needs-permission')) {
      finish(`${resumed ? 'resumed' : 'fresh'}:${text}${imageNote}`)
      continue
    }
    send({
      type: 'control_request',
      request_id: 'perm-1',
      request: { subtype: 'can_use_tool', tool_name: 'Bash', input: { command: 'rg' } },
    })
    const answer = JSON.parse(await nextLine()) as { response?: { response?: { behavior?: string } } }
    finish(`${resumed ? 'resumed' : 'fresh'}:${text}:${answer.response?.response?.behavior ?? 'missing'}`)
  }
}

void serve()
