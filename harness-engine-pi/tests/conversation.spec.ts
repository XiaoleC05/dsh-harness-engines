import { existsSync, readFileSync } from 'node:fs'
import { PassThrough } from 'node:stream'
import { expect, it, vi } from 'vitest'
import type { HarnessEngineEvent, HarnessEngineOpenRequest, HarnessEngineTurnRequest } from 'dsh-harness'
import { openPiConversation, type PiConversationSpec } from '../src/conversation.ts'

type Frame = Record<string, unknown>

/** Script both halves of the wire, including fragmented UTF-8 and LF-only framing. */
function mock(tools: string[] = [], ready = true, mcp = false) {
  const stdin = new PassThrough()
  const stdout = new PassThrough()
  const exit = Promise.withResolvers<{ exitCode: number; signal: null }>()
  const terminate = vi.fn(() => exit.resolve({ exitCode: 0, signal: null }))
  stdin.on('finish', terminate)
  const frames: Frame[] = []
  const send = (row: Frame) => {
    const bytes = Buffer.from(JSON.stringify(row) + '\r\n')
    const index = bytes.indexOf('你')
    if (index >= 0) stdout.write(bytes.subarray(0, index + 1))
    stdout.write(index < 0 ? bytes : bytes.subarray(index + 1))
  }
  stdin.on('data', chunk => {
    const cmd = JSON.parse(chunk.toString()) as Frame
    frames.push(cmd)
    const reply = { id: cmd.id, type: 'response', command: cmd.type, success: true }
    if (cmd.type === 'get_state') {
      if ((tools.length || mcp) && ready) send({ type: 'extension_ui_request', method: 'setStatus', statusKey: 'dsh-permissions', statusText: 'ready' })
      send({ ...reply, data: { sessionId: 'pi-123', model: { provider: 'test', id: 'mini', contextWindow: 200_000 } } })
    } else if (cmd.type === 'get_session_stats') {
      send({ ...reply, data: { tokens: { total: 9000 }, contextUsage: { tokens: 87, contextWindow: 128_000 } } })
    } else if (cmd.type === 'prompt') {
      if (cmd.message === 'reject') send({ ...reply, success: false, error: 'No API key found' })
      else send(reply)
    } else if (cmd.type === 'steer' || cmd.type === 'compact') {
      send(reply)
    }
  })
  const argv: string[] = []
  const spec: PiConversationSpec = {
    displayName: 'Pi', command: 'node', args: ['pi.js'], provider: 'test', tools,
    startTimeoutMs: 2000, cancelGraceMs: 10, disposeGraceMs: 100, disposeEofGraceMs: 100,
    warn: vi.fn(),
    spawn: request => {
      argv.push(...request.argv)
      const brief = argv[argv.indexOf('--append-system-prompt') + 1]!
      expect(readFileSync(brief, 'utf8')).toBe('test instructions')
      if (mcp) {
        expect(argv).toContain('--no-builtin-tools')
        expect(argv).toContain('builtin:mcp')
        const extension = readFileSync(argv[argv.lastIndexOf('--extension') + 1]!, 'utf8')
        expect(extension).toContain('pi.registerMcpServer(')
        expect(extension).toContain('http://127.0.0.1:1234/mcp')
      }
      return {
        stdin, stdout, stderr: undefined, control: undefined, collected: {}, terminate,
        done: exit.promise, waitForExit: () => exit.promise.then(() => true),
      }
    },
  }
  const open: HarnessEngineOpenRequest = {
    agent: {} as HarnessEngineOpenRequest['agent'], provider: 'pi-test', model: 'mini', cwd: process.cwd(),
    env: {}, reasoningEffort: 'high', signal: new AbortController().signal, instructions: 'test instructions',
    ...mcp ? { mcpServers: [{ name: 'dsh', url: 'http://127.0.0.1:1234/mcp', headers: {} }] } : {},
  }
  const events: HarnessEngineEvent[] = []
  const turn: HarnessEngineTurnRequest = {
    text: ['prompt'], images: [], signal: open.signal, delivered: vi.fn(),
    decide: vi.fn(async () => 'deny' as const), emit: event => events.push(event),
  }
  return { open, spec, argv, frames, send, turn, events, terminate }
}

it('sends Pi images and reasoning effort, awaits settlement through retries and samples context separately from billing', async () => {
  const { open, spec, turn, argv, send, frames, events } = mock()
  const session = await openPiConversation(spec, open)
  expect(argv).toContain('--no-tools')
  expect(argv).toContain('--no-extensions')
  expect(argv[argv.indexOf('--thinking') + 1]).toBe('high')
  expect(argv[argv.indexOf('--provider') + 1]).toBe('test')
  expect(existsSync(argv[argv.indexOf('--append-system-prompt') + 1]!)).toBe(false)
  expect(session.contextWindow).toBe(200_000)
  const image = { data: Uint8Array.of(1, 2, 3), mediaType: 'image/png', width: 2, height: 1 }
  const pending = session.turn({ ...turn, images: [image], content: ['before', image, 'after'] })
  expect(frames.at(-1)).toMatchObject({
    type: 'prompt', message: 'before\n[Image 1]\nafter', images: [{ type: 'image', mimeType: 'image/png', data: 'AQID' }],
  })
  expect(turn.delivered).toHaveBeenCalledOnce()
  expect(session.externalSessionId).toBe('pi-123')
  send({ type: 'message_end', message: { role: 'assistant', stopReason: 'error', errorMessage: 'temporary' } })
  send({ type: 'agent_end', willRetry: true })
  await Promise.resolve()
  expect(frames.at(-1)?.type).toBe('prompt')
  send({ type: 'message_update', assistantMessageEvent: { type: 'thinking_delta', delta: '先检查', contentIndex: 0 } })
  send({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: '你好\u2028world', contentIndex: 1 } })
  send({ type: 'message_end', message: {
    role: 'assistant', content: [{ type: 'thinking', thinking: '先检查' }, { type: 'text', text: '你好\u2028world' }, { type: 'text', text: '!' }],
    usage: { input: 40, output: 3, cacheRead: 12, cacheWrite: 10 }, stopReason: 'stop',
  } })
  send({ type: 'agent_settled' })
  expect(await pending).toEqual({ kind: 'completed' })
  expect(events.filter(event => event.kind === 'reasoning' || event.kind === 'text')).toEqual([
    { kind: 'reasoning', text: '先检查' }, { kind: 'text', text: '你好\u2028world' }, { kind: 'text', text: '!' },
  ])
  const steps = events.filter((event): event is Extract<HarnessEngineEvent, { kind: 'step' }> => event.kind === 'step')
  expect(steps).toHaveLength(2)
  expect(steps[1]).toMatchObject({
    kind: 'step', firstTokenAt: expect.any(Number), completedAt: expect.any(Number),
    usage: { inputTokens: 40, outputTokens: 3, cacheReadTokens: 12, cacheWriteTokens: 10, totalTokens: 65 },
  })
  expect(events.filter(event => event.kind === 'usage')).toEqual([{
    kind: 'usage', turnTotals: { input: 62, output: 3 },
    usage: { inputTokens: 40, outputTokens: 3, cacheReadTokens: 12, cacheWriteTokens: 10, totalTokens: 65 },
  }])
  expect(session.contextWindow).toBe(128_000)
  // The session stats estimate (87) must not replace the reported prompt-side occupancy.
  expect(session.contextUsed).toBe(62)
  await session.close()
})

it('counts tool-only and usage-less Pi requests without claiming a complete turn total', async () => {
  const { open, spec, turn, send, events } = mock()
  const session = await openPiConversation(spec, open)
  const pending = session.turn(turn)
  send({ type: 'message_start', message: { role: 'assistant' } })
  send({ type: 'message_update', assistantMessageEvent: { type: 'toolcall_start', contentIndex: 0 } })
  send({ type: 'message_end', message: {
    role: 'assistant', content: [{ type: 'toolCall', id: 'call-1', name: 'read', arguments: {} }],
    usage: { input: 10, output: 2, cacheRead: 3, cacheWrite: 4, cost: { total: 0.1 } }, stopReason: 'toolUse',
  } })
  send({ type: 'message_end', message: { role: 'assistant', stopReason: 'error', errorMessage: 'temporary' } })
  send({ type: 'agent_settled' })
  expect(await pending).toMatchObject({ kind: 'failed' })
  const steps = events.filter((event): event is Extract<HarnessEngineEvent, { kind: 'step' }> => event.kind === 'step')
  expect(steps).toHaveLength(2)
  expect(steps[0]).toMatchObject({
    startedAt: expect.any(Number), firstTokenAt: expect.any(Number), completedAt: expect.any(Number),
    usage: { inputTokens: 10, outputTokens: 2, cacheReadTokens: 3, cacheWriteTokens: 4, totalTokens: 19 },
  })
  expect(steps[1]).not.toHaveProperty('usage')
  // A later usage-less response makes the cumulative turn total unprovable.
  expect(events.some(event => event.kind === 'usage' && event.turnUsage !== undefined)).toBe(false)
  // A partial cost from before the quote-less response must not escape as the turn's cost.
  expect(events.some(event => 'costUsd' in event)).toBe(false)
  await session.close()
})

it('emits cumulative turnUsage at settlement when every response carried usage', async () => {
  const { open, spec, turn, send, events } = mock()
  const session = await openPiConversation(spec, open)
  const pending = session.turn(turn)
  send({ type: 'message_start', message: { role: 'assistant' } })
  send({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'ok', contentIndex: 0 } })
  send({ type: 'message_end', message: {
    role: 'assistant', content: [{ type: 'text', text: 'ok' }],
    usage: { input: 10, output: 2, cacheRead: 3, cacheWrite: 4 }, stopReason: 'stop',
  } })
  send({ type: 'agent_settled' })
  expect(await pending).toEqual({ kind: 'completed' })
  expect(events.at(-1)).toEqual({
    kind: 'usage', turnUsage: { inputTokens: 10, outputTokens: 2, cacheReadTokens: 3, cacheWriteTokens: 4, totalTokens: 19 },
  })
  await session.close()
})

it('rejects credential failures before advancing the delivery cursor, then accepts another prompt', async () => {
  const { open, spec, turn, send } = mock()
  const session = await openPiConversation(spec, open)
  expect(await session.turn({ ...turn, text: ['reject'] })).toMatchObject({ kind: 'failed', code: 'HARNESS_ENGINE_AUTH_REQUIRED' })
  expect(turn.delivered).not.toHaveBeenCalled()
  expect(session.externalSessionId).toBe('')
  const next = session.turn(turn)
  send({ type: 'message_end', message: { role: 'assistant', stopReason: 'length' } })
  send({ type: 'agent_settled' })
  expect(await next).toEqual({ kind: 'max-tokens' })
  expect(turn.delivered).toHaveBeenCalledOnce()
  await session.close()
})

it('resumes the exact Pi session and fails closed on a mismatched id or model', async () => {
  const { open, spec, argv } = mock()
  const session = await openPiConversation(spec, { ...open, resume: { externalSessionId: 'pi-123' } })
  expect(argv[argv.indexOf('--session') + 1]).toBe('pi-123')
  expect(session.externalSessionId).toBe('pi-123')
  expect(session.contextUsed).toBeUndefined()
  await session.close()
  await expect(openPiConversation(mock().spec, { ...open, resume: { externalSessionId: 'different' } }))
    .rejects.toMatchObject({ code: 'HARNESS_ENGINE_SESSION_LOST' })
  await expect(openPiConversation(mock().spec, { ...open, model: 'other' }))
    .rejects.toMatchObject({ code: 'HARNESS_ENGINE_START_FAILED' })
})

it('requires the permission extension and delegates tool requests to the host', async () => {
  const { open, spec, turn, send, frames } = mock(['bash'])
  await expect(openPiConversation(mock(['bash'], false).spec, open)).rejects.toMatchObject({ code: 'HARNESS_ENGINE_START_FAILED' })
  const session = await openPiConversation(spec, open)
  const pending = session.turn(turn)
  send({ type: 'tool_execution_start', toolCallId: 'cmd', toolName: 'bash' })
  expect(session.childCount).toBe(1)
  send({ type: 'extension_ui_request', id: 'approval', method: 'confirm', title: 'bash', message: 'echo hello' })
  await vi.waitFor(() => expect(frames.at(-1)).toEqual({ type: 'extension_ui_response', id: 'approval', confirmed: false }))
  expect(turn.decide).toHaveBeenCalledExactlyOnceWith({ toolName: 'bash', title: 'echo hello' })
  send({ type: 'tool_execution_end', toolCallId: 'cmd', toolName: 'bash', isError: true })
  expect(session.childCount).toBe(0)
  send({ type: 'agent_settled' })
  await pending
  await session.close()
})

it('mounts DSH MCP and exposes steering and compaction over RPC', async () => {
  const { open, spec, turn, send, frames } = mock([], true, true)
  const session = await openPiConversation(spec, open)
  try {
    const pending = session.turn(turn)
    await session.steer?.('继续检查')
    expect(frames.at(-1)).toMatchObject({ type: 'steer', message: '继续检查' })
    send({ type: 'message_end', message: { role: 'assistant', content: [], stopReason: 'stop', usage: { input: 40, output: 3, cacheRead: 12, cacheWrite: 10 } } })
    send({ type: 'agent_settled' })
    expect(await pending).toEqual({ kind: 'completed' })
    expect(session.contextUsed).toBe(62)
    await session.compact?.()
    expect(frames.slice(-2).map(row => row.type)).toEqual(['compact', 'get_session_stats'])
    expect(session.contextUsed).toBeUndefined()
    expect(session.contextWindow).toBe(128_000)
  } finally { await session.close() }
})

it('interrupts the Pi run and releases an unresponsive child', async () => {
  const { open, spec, turn, frames, terminate } = mock()
  const session = await openPiConversation(spec, open)
  const controller = new AbortController()
  const pending = session.turn({ ...turn, signal: controller.signal })
  controller.abort()
  expect(frames.at(-1)?.type).toBe('abort')
  expect(await pending).toEqual({ kind: 'cancelled' })
  await session.closed
  expect(terminate).toHaveBeenCalled()
})
