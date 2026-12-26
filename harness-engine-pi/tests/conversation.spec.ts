import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { afterEach, expect, it, vi } from 'vitest'
import type { HarnessEngineEvent, HarnessEngineOpenRequest, HarnessEngineTurnRequest } from 'dsh-harness'
import {
  openPiConversation, piSkillPaths, selectPiNativeMcpServers,
  type PiCapabilities, type PiConversationSpec,
} from '../src/conversation.ts'

type Frame = Record<string, unknown>
const directories: string[] = []
afterEach(() => { for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true }) })
function directory(prefix: string): string {
  const path = mkdtempSync(join(tmpdir(), prefix))
  directories.push(path)
  return path
}
function capabilities(overrides: Partial<PiCapabilities> = {}): PiCapabilities {
  return { engine: 'pi', skills: [], nativeMcp: {}, dshMcp: {}, ...overrides }
}

/** Script both halves of the wire, including fragmented UTF-8 and LF-only framing. */
function mock(tools: string[] = [], ready = true, mcp = false, nativeMcp = false) {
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
      if ((tools.length || mcp || nativeMcp) && ready) send({ type: 'extension_ui_request', method: 'setStatus', statusKey: 'dsh-permissions', statusText: 'ready' })
      send({ ...reply, data: { sessionId: 'pi-123', model: { provider: 'test', id: 'mini', contextWindow: 200_000 } } })
    } else if (cmd.type === 'get_session_stats') {
      send({ ...reply, data: { tokens: { total: 9000 }, contextUsage: { tokens: 87, contextWindow: 128_000 } } })
    } else if (cmd.type === 'prompt') {
      if (cmd.message === 'reject') send({ ...reply, success: false, error: 'No API key found' })
      else if (cmd.message === 'handled') send({ ...reply, data: { disposition: 'handled' } })
      else send(reply)
    } else if (cmd.type === 'steer' || cmd.type === 'compact') {
      send(reply)
    }
  })
  const argv: string[] = []
  let extensionSource = ''
  let extensionPath = ''
  const spec: PiConversationSpec = {
    displayName: 'Pi', command: 'node', args: ['pi.js'], provider: 'test', tools,
    startTimeoutMs: 2000, cancelGraceMs: 10, disposeGraceMs: 100, disposeEofGraceMs: 100,
    warn: vi.fn(),
    spawn: request => {
      argv.push(...request.argv)
      const brief = argv[argv.indexOf('--append-system-prompt') + 1]!
      expect(readFileSync(brief, 'utf8')).toBe('test instructions')
      if (mcp) {
        if (tools.length === 0) expect(argv).toContain('--no-builtin-tools')
        expect(argv).toContain('builtin:mcp')
        const extension = readFileSync(argv[argv.lastIndexOf('--extension') + 1]!, 'utf8')
        expect(extension).toContain('pi.registerMcpServer(')
        expect(extension).toContain('http://127.0.0.1:1234/mcp')
      }
      const extensionIndex = argv.lastIndexOf('--extension')
      const candidate = extensionIndex >= 0 ? argv[extensionIndex + 1] : undefined
      if (candidate !== undefined && candidate !== 'builtin:mcp') {
        extensionPath = candidate
        extensionSource = readFileSync(extensionPath, 'utf8')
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
  return { open, spec, argv, frames, send, turn, events, terminate, extensionSource: () => extensionSource, extensionPath: () => extensionPath }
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

it('settles a prompt Pi handled without a run and keeps the next turn working', async () => {
  const { open, spec, turn, send } = mock()
  const session = await openPiConversation(spec, open)
  // Pi answers a handled prompt with only a disposition; agent_settled never follows it.
  expect(await session.turn({ ...turn, text: ['handled'] })).toEqual({ kind: 'completed' })
  expect(turn.delivered).toHaveBeenCalledOnce()
  expect(session.externalSessionId).toBe('pi-123')
  // Independent extension work after the settled turn must not disturb the next prompt.
  send({ type: 'agent_settled' })
  const next = session.turn(turn)
  send({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: 'ok' }], stopReason: 'stop', usage: { input: 5, output: 1, cacheRead: 0, cacheWrite: 0 } } })
  send({ type: 'agent_settled' })
  expect(await next).toEqual({ kind: 'completed' })
  expect(turn.delivered).toHaveBeenCalledTimes(2)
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

it('emits Pi tool start args, partial outputs, and final result details', async () => {
  const { open, spec, turn, send, events } = mock()
  const session = await openPiConversation(spec, open)
  const pending = session.turn(turn)
  const toolEvents = () => events.filter((event): event is Extract<HarnessEngineEvent, { kind: 'tool' }> => event.kind === 'tool')
  const args = { command: 'echo hello' }
  send({ type: 'tool_execution_start', toolCallId: 'cmd', toolName: 'bash', args })
  expect(toolEvents().at(-1)).toEqual({
    kind: 'tool', callId: 'cmd', title: 'bash', toolKind: 'execute', status: 'in_progress',
    detail: { name: 'bash', input: args },
  })
  send({ type: 'tool_execution_update', toolCallId: 'cmd', toolName: 'bash', args, partialResult: { content: [{ type: 'text', text: 'hel' }] } })
  expect(toolEvents().at(-1)).toEqual({
    kind: 'tool', callId: 'cmd', title: 'bash', toolKind: 'execute', status: 'in_progress',
    detail: { name: 'bash', input: args, output: 'hel' },
  })
  // Each update reports the snapshot Pi sent so far, text blocks only, plus its partial details.
  send({ type: 'tool_execution_update', toolCallId: 'cmd', toolName: 'bash', args, partialResult: {
    content: [{ type: 'text', text: 'hello' }, { type: 'image', data: 'AA==', mimeType: 'image/png' }],
    details: { truncation: { truncated: false } },
  } })
  expect(toolEvents().at(-1)).toEqual({
    kind: 'tool', callId: 'cmd', title: 'bash', toolKind: 'execute', status: 'in_progress',
    detail: { name: 'bash', input: args, output: 'hello', rawOutput: { truncation: { truncated: false } } },
  })
  send({ type: 'tool_execution_end', toolCallId: 'cmd', toolName: 'bash', isError: false,
    result: { content: [{ type: 'text', text: 'hello' }, { type: 'text', text: 'world' }], details: { exitCode: 0, truncated: false } } })
  expect(toolEvents().at(-1)).toEqual({
    kind: 'tool', callId: 'cmd', title: 'bash', toolKind: 'execute', status: 'completed',
    detail: { name: 'bash', input: args, output: 'hello\nworld', rawOutput: { exitCode: 0, truncated: false }, exitCode: 0 },
  })
  expect(toolEvents().findIndex(event => event.callId === 'cmd' && event.status !== 'in_progress'))
    .toBe(toolEvents().findLastIndex(event => event.callId === 'cmd'))
  // Pi's edit reports a numbered display diff beside a standard unified patch and first changed line.
  const editArgs = { path: 'src/a.ts', edits: [{ oldText: 'old', newText: 'new' }] }
  const patch = ['--- src/a.ts', '+++ src/a.ts', '@@ -1,3 +1,3 @@', ' keep', '-old', '+new', ' tail'].join('\n')
  send({ type: 'tool_execution_start', toolCallId: 'edit-1', toolName: 'edit', args: editArgs })
  send({ type: 'tool_execution_end', toolCallId: 'edit-1', toolName: 'edit', isError: false,
    result: { content: [{ type: 'text', text: 'Successfully replaced 1 block(s) in src/a.ts.' }],
      details: { diff: '+1 new', patch, firstChangedLine: 2 } } })
  expect(toolEvents().at(-1)).toEqual({
    kind: 'tool', callId: 'edit-1', title: 'edit', toolKind: 'edit', status: 'completed',
    detail: { name: 'edit', input: editArgs, output: 'Successfully replaced 1 block(s) in src/a.ts.',
      rawOutput: { diff: '+1 new', patch, firstChangedLine: 2 },
      diffs: [{ path: 'src/a.ts', oldText: 'keep\nold\ntail', newText: 'keep\nnew\ntail' }],
      locations: [{ path: 'src/a.ts', line: 2 }] },
  })
  // Failure maps to failed with an error summary; absent exit codes stay absent and cached start facts survive.
  send({ type: 'tool_execution_start', toolCallId: 'edit-2', toolName: 'edit', args: { path: 'src/b.ts', edits: [] } })
  send({ type: 'tool_execution_end', toolCallId: 'edit-2', isError: true,
    result: { content: [{ type: 'text', text: 'Could not find oldText\nSecond line' }], details: { firstChangedLine: 4 } } })
  expect(toolEvents().at(-1)).toEqual({
    kind: 'tool', callId: 'edit-2', title: 'edit', toolKind: 'edit', status: 'failed',
    detail: { name: 'edit', input: { path: 'src/b.ts', edits: [] },
      output: 'Could not find oldText\nSecond line', rawOutput: { firstChangedLine: 4 }, error: 'Could not find oldText' },
  })
  // A failed edit never applied its request, so a carried patch yields no diffs or changed-line locations.
  send({ type: 'tool_execution_start', toolCallId: 'edit-3', toolName: 'edit', args: { path: 'src/c.ts', edits: [{ oldText: 'x', newText: 'y' }] } })
  const failedPatch = ['--- src/c.ts', '+++ src/c.ts', '@@ -1,1 +1,1 @@', '-x', '+y'].join('\n')
  send({ type: 'tool_execution_end', toolCallId: 'edit-3', isError: true,
    result: { content: [{ type: 'text', text: 'oldText not found' }], details: { patch: failedPatch, firstChangedLine: 1 } } })
  expect(toolEvents().at(-1)).toEqual({
    kind: 'tool', callId: 'edit-3', title: 'edit', toolKind: 'edit', status: 'failed',
    detail: { name: 'edit', input: { path: 'src/c.ts', edits: [{ oldText: 'x', newText: 'y' }] },
      output: 'oldText not found', rawOutput: { patch: failedPatch, firstChangedLine: 1 }, error: 'oldText not found' },
  })
  // A structured result without details keeps its non-content fields, and exit_code still maps to exitCode.
  send({ type: 'tool_execution_start', toolCallId: 'cmd-2', toolName: 'bash', args: { command: 'exit 2' } })
  send({ type: 'tool_execution_end', toolCallId: 'cmd-2', toolName: 'bash', isError: true,
    result: { content: [{ type: 'text', text: 'boom' }], structuredContent: { output: 'boom', exit_code: 2 } } })
  expect(toolEvents().at(-1)).toEqual({
    kind: 'tool', callId: 'cmd-2', title: 'bash', toolKind: 'execute', status: 'failed',
    detail: { name: 'bash', input: { command: 'exit 2' }, output: 'boom',
      rawOutput: { structuredContent: { output: 'boom', exit_code: 2 } }, exitCode: 2, error: 'boom' },
  })
  // A string result is the output itself; exit_code in details is honoured as well.
  send({ type: 'tool_execution_start', toolCallId: 'raw', toolName: 'custom', args: { x: 1 } })
  send({ type: 'tool_execution_end', toolCallId: 'raw', toolName: 'custom', isError: false, result: 'plain result' })
  expect(toolEvents().at(-1)).toEqual({
    kind: 'tool', callId: 'raw', title: 'custom', toolKind: 'tool', status: 'completed',
    detail: { name: 'custom', input: { x: 1 }, output: 'plain result' },
  })
  send({ type: 'tool_execution_start', toolCallId: 'raw-2', toolName: 'bash', args: { command: 'exit 3' } })
  send({ type: 'tool_execution_end', toolCallId: 'raw-2', toolName: 'bash', isError: true,
    result: { content: [{ type: 'text', text: 'failed' }], details: { exit_code: 3 } } })
  expect(toolEvents().at(-1)?.detail).toEqual({
    name: 'bash', input: { command: 'exit 3' }, output: 'failed', rawOutput: { exit_code: 3 }, exitCode: 3, error: 'failed',
  })
  // Nested calls another tool made through ctx.executeTool carry parentToolCallId and stay ordinary tool calls.
  send({ type: 'tool_execution_start', toolCallId: 'nested-1', toolName: 'ls', args: { path: '.' }, parentToolCallId: 'outer' })
  expect(toolEvents().at(-1)).toEqual({
    kind: 'tool', callId: 'nested-1', title: 'ls', toolKind: 'read', status: 'in_progress',
    detail: { name: 'ls', input: { path: '.' } },
  })
  send({ type: 'agent_settled' })
  expect(await pending).toEqual({ kind: 'completed' })
  await session.close()
})

it('isolates concurrent Pi tool details by call id and drops stale updates', async () => {
  const { open, spec, turn, send, events } = mock()
  const session = await openPiConversation(spec, open)
  const pending = session.turn(turn)
  const toolEvents = () => events.filter((event): event is Extract<HarnessEngineEvent, { kind: 'tool' }> => event.kind === 'tool')
  send({ type: 'tool_execution_start', toolCallId: 'read-1', toolName: 'read', args: { path: 'A.md' } })
  send({ type: 'tool_execution_start', toolCallId: 'bash-1', toolName: 'bash', args: { command: 'sleep 1' } })
  expect(session.childCount).toBe(1)
  send({ type: 'tool_execution_update', toolCallId: 'read-1', toolName: 'read', partialResult: { content: [{ type: 'text', text: 'partial A' }] } })
  send({ type: 'tool_execution_update', toolCallId: 'bash-1', toolName: 'bash', args: { command: 'sleep 1' }, partialResult: { content: [{ type: 'text', text: 'partial B' }] } })
  expect(toolEvents().slice(-2).map(event => event.detail)).toEqual([
    { name: 'read', input: { path: 'A.md' }, output: 'partial A' },
    { name: 'bash', input: { command: 'sleep 1' }, output: 'partial B' },
  ])
  expect(toolEvents().slice(-2).map(event => event.toolKind)).toEqual(['read', 'execute'])
  // An update without partialResult reports nothing new and leaves the in-flight state alone.
  const before = toolEvents().length
  send({ type: 'tool_execution_update', toolCallId: 'bash-1', toolName: 'bash', args: { command: 'sleep 1' } })
  expect(toolEvents()).toHaveLength(before)
  send({ type: 'tool_execution_end', toolCallId: 'read-1', toolName: 'read', isError: false,
    result: { content: [{ type: 'text', text: 'A done' }], details: { locations: [{ path: 'A.md', line: 3 }] } } })
  expect(session.childCount).toBe(1)
  expect(toolEvents().at(-1)).toEqual({
    kind: 'tool', callId: 'read-1', title: 'read', toolKind: 'read', status: 'completed',
    detail: { name: 'read', input: { path: 'A.md' }, output: 'A done',
      rawOutput: { locations: [{ path: 'A.md', line: 3 }] }, locations: [{ path: 'A.md', line: 3 }] },
  })
  // Settling one call keeps the other call's cached name and input.
  send({ type: 'tool_execution_update', toolCallId: 'bash-1', toolName: 'bash', partialResult: { content: [{ type: 'text', text: 'partial B2' }] } })
  expect(toolEvents().at(-1)?.detail).toEqual({ name: 'bash', input: { command: 'sleep 1' }, output: 'partial B2' })
  send({ type: 'tool_execution_end', toolCallId: 'bash-1', toolName: 'bash', isError: false, result: { content: [{ type: 'text', text: 'B done' }] } })
  expect(session.childCount).toBe(0)
  expect(toolEvents().at(-1)).toEqual({
    kind: 'tool', callId: 'bash-1', title: 'bash', toolKind: 'execute', status: 'completed',
    detail: { name: 'bash', input: { command: 'sleep 1' }, output: 'B done' },
  })
  // A late update for a settled call is ignored instead of reopening the card.
  const settled = toolEvents().length
  send({ type: 'tool_execution_update', toolCallId: 'bash-1', toolName: 'bash', partialResult: { content: [{ type: 'text', text: 'late' }] } })
  expect(toolEvents()).toHaveLength(settled)
  send({ type: 'agent_settled' })
  expect(await pending).toEqual({ kind: 'completed' })
  // A new turn starts with an empty call cache; starts without args carry only the name.
  const next = session.turn(turn)
  send({ type: 'tool_execution_update', toolCallId: 'ghost', toolName: 'grep', partialResult: { content: [{ type: 'text', text: 'stale' }] } })
  expect(toolEvents()).toHaveLength(settled)
  send({ type: 'tool_execution_start', toolCallId: 'no-args', toolName: 'ls' })
  expect(toolEvents().at(-1)).toEqual({ kind: 'tool', callId: 'no-args', title: 'ls', toolKind: 'read', status: 'in_progress', detail: { name: 'ls' } })
  send({ type: 'tool_execution_end', toolCallId: 'no-args', toolName: 'ls', isError: false, result: { content: [] } })
  expect(toolEvents().at(-1)).toEqual({ kind: 'tool', callId: 'no-args', title: 'ls', toolKind: 'read', status: 'completed', detail: { name: 'ls' } })
  send({ type: 'agent_settled' })
  expect(await next).toEqual({ kind: 'completed' })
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

function mcpFixture() {
  const nativeDir = directory('dsh-pi-native-')
  const agentDir = directory('dsh-pi-agent-')
  writeFileSync(join(nativeDir, 'mcp.json'), JSON.stringify({
    mcpServers: {
      nativeHttp: {
        type: 'http', url: 'http://127.0.0.1:4101/mcp', headers: { Authorization: 'Bearer dummy-native' },
        description: 'not forwarded', enabled: true,
      },
      shared: { type: 'stdio', command: 'old-node', args: ['old.js'], env: { OLD: '1' } },
      nativeStdio: { type: 'stdio', command: 'node', args: ['server.js'], env: { PROBE: '1' }, cwd: 'C:\\probe', timeout: 30 },
      disabled: { type: 'http', url: 'http://127.0.0.1:4103/mcp' },
      skipped: { type: 'stdio', command: 'node', enabled: false },
    },
  }))
  writeFileSync(join(agentDir, 'mcp.json'), JSON.stringify({
    mcpServers: {
      shared: { url: 'http://127.0.0.1:4201/mcp', headers: { 'X-Origin': 'dsh' }, exposure: 'codemode' },
      disabled: { url: 'http://127.0.0.1:4202/mcp' },
      dshStdio: { command: 'node', args: ['dsh-server.js'], env: { FROM: 'dsh' }, cwd: 'D:\\dsh' },
      'bad name': { url: 'http://127.0.0.1:4203/mcp' },
    },
  }))
  return {
    nativeDir, agentDir,
    expected: [
      { name: 'nativeHttp', config: { url: 'http://127.0.0.1:4101/mcp', headers: { Authorization: 'Bearer dummy-native' }, exposure: 'direct' } },
      { name: 'shared', config: { url: 'http://127.0.0.1:4201/mcp', headers: { 'X-Origin': 'dsh' }, exposure: 'direct' } },
      { name: 'nativeStdio', config: { command: 'node', args: ['server.js'], env: { PROBE: '1' }, cwd: 'C:\\probe', exposure: 'direct' } },
      { name: 'dshStdio', config: { command: 'node', args: ['dsh-server.js'], env: { FROM: 'dsh' }, cwd: 'D:\\dsh', exposure: 'direct' } },
    ],
  }
}

it('keeps legacy Pi launches untouched and ignores native mcp.json without capabilities', async () => {
  const fixture = mcpFixture()
  const { open, spec, argv, extensionSource } = mock([], true, false)
  const session = await openPiConversation(
    { ...spec, agentDir: fixture.agentDir, nativeAgentDir: fixture.nativeDir },
    { ...open, env: { ...open.env, PI_CODING_AGENT_DIR: fixture.agentDir } },
  )
  expect(argv).toContain('--no-skills')
  expect(argv).toContain('--no-tools')
  expect(argv).not.toContain('--skill')
  expect(argv).not.toContain('builtin:mcp')
  expect(argv).not.toContain('--extension')
  expect(extensionSource()).toBe('')
  await session.close()
})

it('passes enabled file-backed skills explicitly while keeping discovery disabled', async () => {
  const root = directory('dsh-pi-skills-')
  const alpha = join(root, 'skills', 'alpha')
  const beta = join(root, 'skills', 'beta.md')
  mkdirSync(alpha, { recursive: true })
  writeFileSync(join(alpha, 'SKILL.md'), '---\nname: alpha\ndescription: Alpha.\n---\n')
  writeFileSync(beta, '---\nname: beta\ndescription: Beta.\n---\n')
  const selected = capabilities({
    skills: [
      { id: 'alpha', name: 'alpha', description: 'Alpha.', path: alpha, origin: 'dsh' },
      { id: 'virtual', name: 'virtual', description: 'Virtual.', path: join(root, 'skills', 'virtual'), virtual: true, origin: 'dsh' },
      { id: 'pathless', name: 'pathless', description: 'No path.', origin: 'dsh' },
      { id: 'beta', name: 'beta', description: 'Beta.', path: beta, origin: 'user' },
      { id: 'blank', name: 'blank', description: 'Blank.', path: '  ', origin: 'dsh' },
    ],
  })
  expect(piSkillPaths(selected)).toEqual([alpha, beta])
  const { open, spec, argv } = mock([], true, false)
  const session = await openPiConversation(
    { ...spec, agentDir: join(root, 'dsh-agent'), nativeAgentDir: join(root, 'native-agent') },
    { ...open, capabilities: selected } as HarnessEngineOpenRequest,
  )
  const explicit = argv.flatMap((arg, index) => arg === '--skill' ? [argv[index + 1]!] : [])
  expect(explicit).toEqual([alpha, beta])
  expect(argv).toContain('--no-skills')
  expect(argv).not.toContain('builtin:mcp')
  expect(argv).not.toContain('--extension')
  expect(argv).toContain('--no-tools')
  await session.close()
})

it('merges native Pi MCP files with DSH overrides and keeps omitted selection flags', async () => {
  const fixture = mcpFixture()
  const pick = capabilities({ nativeMcp: { disabled: false } })
  const selected = await selectPiNativeMcpServers(pick, fixture.nativeDir, fixture.agentDir)
  expect(selected).toEqual(fixture.expected)
})

it('registers selected native MCP servers beside the random-named DSH bridge and whitelists their tools', async () => {
  const fixture = mcpFixture()
  const { open, spec, argv, extensionSource, extensionPath } = mock(['read', 'bash'], true, true, true)
  const session = await openPiConversation(
    { ...spec, agentDir: fixture.agentDir, nativeAgentDir: fixture.nativeDir },
    { ...open, capabilities: capabilities({ nativeMcp: { disabled: false } }) } as HarnessEngineOpenRequest,
  )
  try {
    expect(argv).toContain('builtin:mcp')
    expect(argv.filter(arg => arg === '--extension')).toHaveLength(2)
    expect(existsSync(extensionPath())).toBe(false)
    const extension = extensionSource()
    const factory = new Function(`return (${extension.replace('export default ', '')})`) as () => (pi: unknown) => void
    const registered = new Map<string, unknown>()
    const handlers: string[] = []
    factory()({
      registerMcpServer: (name: string, config: unknown) => registered.set(name, config),
      on: (event: string) => handlers.push(event),
    })
    expect(handlers).toEqual(['tool_call', 'session_start'])
    const dshName = [...registered.keys()].find(name => name.startsWith('dsh_'))
    expect(dshName).toMatch(/^dsh_[0-9a-f]{12}$/u)
    expect(registered.get(dshName!)).toEqual({ url: 'http://127.0.0.1:1234/mcp', headers: {}, exposure: 'direct' })
    expect([...registered.entries()].filter(([name]) => name !== dshName))
      .toEqual(fixture.expected.map(entry => [entry.name, entry.config]))
    const tools = argv[argv.indexOf('--tools') + 1]!.split(',')
    expect(tools).toEqual([
      'read', 'bash', `mcp__${dshName}__*`, 'mcp__nativeHttp__*', 'mcp__shared__*', 'mcp__nativeStdio__*', 'mcp__dshStdio__*',
    ])
  } finally { await session.close() }
})

it('loads builtin:mcp for selected native MCP without tools or a DSH bridge', async () => {
  const root = directory('dsh-pi-native-only-')
  const nativeDir = join(root, 'native')
  const agentDir = join(root, 'dsh')
  mkdirSync(nativeDir)
  mkdirSync(agentDir)
  writeFileSync(join(nativeDir, 'mcp.json'), JSON.stringify({
    mcpServers: { nativeOnly: { type: 'stdio', command: 'node', args: ['native.js'] } },
  }))
  const { open, spec, argv, extensionSource } = mock([], true, false, true)
  const session = await openPiConversation(
    { ...spec, agentDir, nativeAgentDir: nativeDir },
    { ...open, capabilities: capabilities() } as HarnessEngineOpenRequest,
  )
  try {
    expect(argv).toContain('builtin:mcp')
    expect(argv).toContain('--no-builtin-tools')
    expect(argv).not.toContain('--no-tools')
    expect(argv).not.toContain('--tools')
    expect(extensionSource()).toContain('"nativeOnly"')
  } finally { await session.close() }
})

it('loads neither builtin:mcp nor an extension when capabilities select no MCP and the bridge is absent', async () => {
  const fixture = mcpFixture()
  const { open, spec, argv, extensionSource } = mock([], true, false, false)
  const session = await openPiConversation(
    { ...spec, agentDir: fixture.agentDir, nativeAgentDir: fixture.nativeDir },
    {
      ...open,
      capabilities: capabilities({ nativeMcp: {
        nativeHttp: false, shared: false, nativeStdio: false, dshStdio: false, disabled: false,
      } }),
    } as HarnessEngineOpenRequest,
  )
  expect(argv).not.toContain('builtin:mcp')
  expect(argv).not.toContain('--extension')
  expect(argv).toContain('--no-tools')
  expect(extensionSource()).toBe('')
  await session.close()
})
