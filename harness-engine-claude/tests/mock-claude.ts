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
    if (text === 'agents-rich') {
      send({ type: 'assistant', message: { content: [{
        type: 'tool_use', id: 'call-r', name: 'Agent',
        input: { name: 'worker', subagent_type: 'researcher', model: 'sonnet', run_in_background: true, prompt: 'secret-prompt', description: 'secret-desc' },
      }] } })
      send({ type: 'system', subtype: 'task_started', task_type: 'local_agent', task_id: 'task-r', tool_use_id: 'call-r',
        subagent_type: 'researcher', is_backgrounded: true, model: 'claude-haiku-x', parent_agent_id: 'parent-9',
        description: 'secret-desc', prompt: 'secret-prompt' })
      send({ type: 'system', subtype: 'task_progress', task_type: 'local_agent', task_id: 'task-r', tool_use_id: 'call-r',
        subagent_type: 'researcher', last_tool_name: 'Grep', usage: { total_tokens: 1234, tool_uses: 2, duration_ms: 2500 },
        summary: 'secret-summary', description: 'secret-desc' })
      send({ type: 'user', tool_use_result: { status: 'async_launched', agentId: 'task-r', description: 'secret-desc' },
        message: { content: [{ type: 'tool_result', tool_use_id: 'call-r', content: 'secret-result' }] } })
      finish('agents-rich')
      continue
    }
    if (text === 'finish-agent-rich') {
      send({ type: 'system', subtype: 'task_notification', task_id: 'task-r', tool_use_id: 'call-r', status: 'completed',
        summary: 'secret-summary', result: 'secret-result', usage: { total_tokens: 2345, tool_uses: 4, duration_ms: 3400 } })
      finish('agents-rich-done')
      continue
    }
    if (text === 'tools-edit') {
      send({ type: 'assistant', message: { content: [{
        type: 'tool_use', id: 'edit-1', name: 'Edit',
        input: { file_path: 'src/a.ts', old_string: 'const a = 1', new_string: 'const a = 2', replace_all: false },
      }] } })
      send({ type: 'user', tool_use_result: {
        filePath: 'src/a.ts', oldString: 'const a = 1', newString: 'const a = 2', originalFile: 'const a = 1\n',
        structuredPatch: [{ oldStart: 1, oldLines: 1, newStart: 1, newLines: 1, lines: ['-const a = 1', '+const a = 2'] }],
        userModified: false, replaceAll: false,
      }, message: { content: [{ type: 'tool_result', tool_use_id: 'edit-1', content: 'The file src/a.ts has been updated.' }] } })
      send({ type: 'assistant', message: { content: [{
        type: 'tool_use', id: 'edit-2', name: 'Edit',
        input: { file_path: 'src/b.ts', old_string: 'foo', new_string: 'bar', replace_all: true },
      }] } })
      send({ type: 'user', tool_use_result: { filePath: 'src/b.ts', userModified: false, replaceAll: true },
        message: { content: [{ type: 'tool_result', tool_use_id: 'edit-2', content: 'The file src/b.ts has been updated.' }] } })
      finish('edited')
      continue
    }
    if (text === 'tools-write') {
      send({ type: 'assistant', message: { content: [{
        type: 'tool_use', id: 'write-1', name: 'Write', input: { file_path: 'src/new.ts', content: 'export const n = 1\n' },
      }] } })
      send({ type: 'user', tool_use_result: {
        type: 'create', filePath: 'src/new.ts', content: 'export const n = 1\n', structuredPatch: [], originalFile: null,
      }, message: { content: [{ type: 'tool_result', tool_use_id: 'write-1', content: 'File created successfully at: src/new.ts' }] } })
      finish('written')
      continue
    }
    if (text === 'tools-bash') {
      send({ type: 'assistant', message: { content: [
        { type: 'tool_use', id: 'bash-1', name: 'Bash', input: { command: 'ls -la', description: 'List files' } },
        { type: 'tool_use', id: 'bash-2', name: 'Bash', input: { command: 'npm run missing', description: 'Run missing script' } },
      ] } })
      send({ type: 'user', tool_use_result: { stdout: 'a.txt\nb.txt\n', stderr: 'warning: something\n', interrupted: false, exitCode: 0 },
        message: { content: [{ type: 'tool_result', tool_use_id: 'bash-1', content: 'a.txt\nb.txt\n' }] } })
      send({ type: 'user', tool_use_result: { stdout: '', stderr: 'boom\n', interrupted: false },
        message: { content: [{ type: 'tool_result', tool_use_id: 'bash-2', content: '<tool_use_error>Exit code 1\nboom</tool_use_error>', is_error: true }] } })
      finish('bash-done')
      continue
    }
    if (text === 'tools-read-mcp') {
      send({ type: 'assistant', message: { content: [{
        type: 'tool_use', id: 'read-1', name: 'Read', input: { file_path: 'src/a.ts', offset: 1, limit: 20 },
      }] } })
      send({ type: 'user', tool_use_result: { type: 'text', file: { filePath: 'src/a.ts', content: 'const a = 2', numLines: 1, startLine: 1, totalLines: 20 } },
        message: { content: [{ type: 'tool_result', tool_use_id: 'read-1', content: '     1\tconst a = 2' }] } })
      send({ type: 'assistant', message: { content: [{
        type: 'tool_use', id: 'mcp-1', name: 'mcp__github__search_issues', input: { query: 'bug', per_page: 5 },
      }] } })
      send({ type: 'user', tool_use_result: { content: [
        { type: 'text', text: 'issue #1' },
        { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'QUFBQUFB' } },
      ] },
        message: { content: [{ type: 'tool_result', tool_use_id: 'mcp-1', content: [
          { type: 'text', text: 'issue #1' },
          { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'QUFBQUFB' } },
        ] }] } })
      finish('read-mcp-done')
      continue
    }
    if (text === 'tools-parallel') {
      send({ type: 'assistant', message: { content: [
        { type: 'tool_use', id: 'par-read', name: 'Read', input: { file_path: 'src/one.ts' } },
        { type: 'tool_use', id: 'par-bash', name: 'Bash', input: { command: 'echo two' } },
      ] } })
      // Results arrive out of call order; each user message carries only its own structured result.
      send({ type: 'user', tool_use_result: { stdout: 'two\n', stderr: '' },
        message: { content: [{ type: 'tool_result', tool_use_id: 'par-bash', content: 'two\n' }] } })
      send({ type: 'user', tool_use_result: { type: 'text', file: { filePath: 'src/one.ts', content: 'one', numLines: 1, startLine: 1, totalLines: 1 } },
        message: { content: [{ type: 'tool_result', tool_use_id: 'par-read', content: 'one' }] } })
      finish('parallel-done')
      continue
    }
    if (text === 'tools-stream') {
      send({ type: 'stream_event', event: { type: 'message_start', message: { id: 'msg-tools', model: 'm1', usage: { input_tokens: 10, output_tokens: 1 } } } })
      send({ type: 'stream_event', event: { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'stream-1', name: 'Bash', input: {} } } })
      send({ type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '{"command":"echo hi","descrip' } } })
      send({ type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: 'tion":"Say hi"}' } } })
      send({ type: 'stream_event', event: { type: 'content_block_stop', index: 0 } })
      send({ type: 'assistant', message: { id: 'msg-tools', model: 'm1', content: [{ type: 'tool_use', id: 'stream-1', name: 'Bash', input: { command: 'echo hi', description: 'Say hi' } }], usage: { input_tokens: 10, output_tokens: 5 } } })
      send({ type: 'user', tool_use_result: { stdout: 'hi\n', stderr: '' },
        message: { content: [{ type: 'tool_result', tool_use_id: 'stream-1', content: 'hi\n' }] } })
      send({ type: 'result', subtype: 'success', session_id: sessionId, is_error: false, result: 'done', usage: { input_tokens: 10, output_tokens: 5 } })
      continue
    }
    if (text === 'tools-failed-edit') {
      send({ type: 'assistant', message: { content: [
        { type: 'tool_use', id: 'edit-bad', name: 'Edit', input: { file_path: 'src/missing.ts', old_string: 'nope', new_string: 'yes' } },
        { type: 'tool_use', id: 'write-bad', name: 'Write', input: { file_path: 'src/locked.ts', content: 'blocked\n' } },
        { type: 'tool_use', id: 'multi-bad', name: 'MultiEdit', input: { file_path: 'src/multi.ts', edits: [{ old_string: 'a', new_string: 'b' }, { old_string: 'c', new_string: 'd' }] } },
      ] } })
      send({ type: 'user', tool_use_result: { filePath: 'src/missing.ts', oldString: 'nope', newString: 'yes' },
        message: { content: [{ type: 'tool_result', tool_use_id: 'edit-bad', content: 'String to replace not found in file.', is_error: true }] } })
      // Even a patch echoed by a failed Write must not become an applied diff.
      send({ type: 'user', tool_use_result: {
        type: 'update', filePath: 'src/locked.ts', content: 'blocked\n', originalFile: 'old\n',
        structuredPatch: [{ oldStart: 1, oldLines: 1, newStart: 1, newLines: 1, lines: ['-old', '+blocked'] }],
      }, message: { content: [{ type: 'tool_result', tool_use_id: 'write-bad', content: 'Permission denied', is_error: true }] } })
      send({ type: 'user', tool_use_result: { filePath: 'src/multi.ts' },
        message: { content: [{ type: 'tool_result', tool_use_id: 'multi-bad', content: 'Edit failed', is_error: true }] } })
      finish('failed-edit-done')
      continue
    }
    if (text === 'tools-kinds') {
      send({ type: 'assistant', message: { content: [
        { type: 'tool_use', id: 'kind-grep', name: 'Grep', input: { pattern: 'foo', path: 'src' } },
        { type: 'tool_use', id: 'kind-glob', name: 'Glob', input: { pattern: '**/*.ts', path: 'src' } },
        { type: 'tool_use', id: 'kind-webfetch', name: 'WebFetch', input: { url: 'https://example.com', prompt: 'summarize' } },
        { type: 'tool_use', id: 'kind-websearch', name: 'WebSearch', input: { query: 'foo' } },
        { type: 'tool_use', id: 'kind-powershell', name: 'PowerShell', input: { command: 'Get-ChildItem' } },
      ] } })
      send({ type: 'user', tool_use_result: { numFiles: 1, filenames: ['src/a.ts'], durationMs: 3 },
        message: { content: [{ type: 'tool_result', tool_use_id: 'kind-grep', content: 'src/a.ts:1:foo' }] } })
      send({ type: 'user', tool_use_result: { numFiles: 1, filenames: ['src/a.ts'] },
        message: { content: [{ type: 'tool_result', tool_use_id: 'kind-glob', content: 'src/a.ts' }] } })
      send({ type: 'user', tool_use_result: { bytes: 14, code: 200, codeText: 'OK', durationMs: 5, url: 'https://example.com', result: 'Example Domain' },
        message: { content: [{ type: 'tool_result', tool_use_id: 'kind-webfetch', content: 'Example Domain' }] } })
      send({ type: 'user', tool_use_result: { query: 'foo', results: [] },
        message: { content: [{ type: 'tool_result', tool_use_id: 'kind-websearch', content: 'results' }] } })
      send({ type: 'user', tool_use_result: { stdout: 'a.txt\n' },
        message: { content: [{ type: 'tool_result', tool_use_id: 'kind-powershell', content: 'a.txt\n' }] } })
      finish('kinds-done')
      continue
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
