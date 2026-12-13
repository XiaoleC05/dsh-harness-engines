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
  send({ type: 'system', subtype: 'init', session_id: sessionId })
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
    if (text === 'hang') {
      if (state !== undefined) appendFileSync(join(state, 'busy'), text)
      continue
    }
    if (text === 'mixed') {
      send({ type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'first ' } } })
      send({ type: 'assistant', message: { content: [{ type: 'text', text: 'first ' }, { type: 'text', text: 'second ' }] } })
      finish('final')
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
