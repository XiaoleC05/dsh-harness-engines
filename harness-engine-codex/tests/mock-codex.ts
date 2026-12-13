/**
 * Mock Codex app-server. Answers initialize, thread/start, thread/resume, and turn/start,
 * and can ask for one command approval.
 */
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs'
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
    input?: Array<{ type?: string, text?: string, path?: string }>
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
  if (message.method === 'turn/interrupt') {
    send({ jsonrpc: '2.0', id: message.id, result: {} })
    if (delayedStart) {
      send({ jsonrpc: '2.0', method: 'turn/completed', params: { threadId: 'thread-1', turn: { id: 'turn-1', status: 'interrupted' } } })
    }
  }
})

let delayedStart = false

async function finishTurn(message: Rpc): Promise<void> {
  const text = message.params?.input?.[0]?.text ?? ''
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
  send({ jsonrpc: '2.0', id: message.id, result: { turn: { id: 'turn-1', status: 'in_progress' } } })
  if (text === 'mixed') {
    send({ jsonrpc: '2.0', method: 'item/agentMessage/delta', params: { threadId, turnId: 'turn-1', itemId: 'early', delta: 'partial ' } })
    send({ jsonrpc: '2.0', method: 'item/completed', params: { threadId, turnId: 'turn-1', item: { id: 'early', type: 'agentMessage', text: 'partial ' } } })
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
