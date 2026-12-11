/**
 * Mock Codex app-server. Answers initialize, thread/start, thread/resume, and turn/start,
 * and can ask for one command approval.
 */
import { appendFileSync } from 'node:fs'
import { createInterface } from 'node:readline'
import { join } from 'node:path'

const state = process.env['MOCK_STATE_DIR']
if (state !== undefined) appendFileSync(join(state, 'starts.log'), 'start\n')
if (process.env['MOCK_EXIT'] === '1') process.exit(1)

interface Rpc {
  id?: string | number
  method?: string
  params?: {
    threadId?: string
    input?: Array<{ text?: string }>
  }
  result?: { decision?: string }
}

const pending = new Map<string | number, (message: Rpc) => void>()
let lastOpen = 'start'

function send(value: unknown): void {
  process.stdout.write(`${JSON.stringify(value)}\n`)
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
    send({ jsonrpc: '2.0', id: message.id, result: { thread: { id: 'thread-1' } } })
    return
  }
  if (message.method === 'thread/resume' && message.id !== undefined) {
    if (process.env['MOCK_RESUME'] === 'fail') {
      send({ jsonrpc: '2.0', id: message.id, error: { code: -32000, message: 'thread not found' } })
      return
    }
    lastOpen = 'resume'
    send({ jsonrpc: '2.0', id: message.id, result: { thread: { id: message.params?.threadId ?? 'thread-1' } } })
    return
  }
  if (message.method === 'turn/start' && message.id !== undefined) {
    void finishTurn(message)
  }
})

async function finishTurn(message: Rpc): Promise<void> {
  const text = message.params?.input?.[0]?.text ?? ''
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
  const prefix = lastOpen === 'resume' ? 'resumed' : 'fresh'
  send({ jsonrpc: '2.0', id: message.id, result: { turn: { id: 'turn-1', status: 'in_progress' } } })
  send({
    jsonrpc: '2.0',
    method: 'item/completed',
    params: {
      threadId,
      turnId: 'turn-1',
      item: { id: 'item-1', type: 'agentMessage', text: `${prefix}:${text}${decision}` },
    },
  })
  send({
    jsonrpc: '2.0',
    method: 'turn/completed',
    params: { threadId, turnId: 'turn-1', turn: { id: 'turn-1', status: 'completed' } },
  })
}
